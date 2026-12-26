
const PASSWORD_ITERATIONS = 100000;
const OTP_LIFETIME = 10 * 60;
const SESSION_LIFETIME = 7 * 24 * 60 * 60;

// --------------------------------------------------
// GENERAL HELPERS
// --------------------------------------------------

function json(data, status = 200, headers = {}) {
  return Response.json(data, { status, headers });
}

function randomHex(bytes = 32) {
  const data = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(data, b => b.toString(16).padStart(2, "0")).join("");
}

async function sha256(value) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );

  return Array.from(new Uint8Array(digest),
    b => b.toString(16).padStart(2, "0")).join("");
}

async function otpHash(userId, otp, env) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.OTP_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${userId}:${otp}`)
  );

  return Array.from(new Uint8Array(signature),
    b => b.toString(16).padStart(2, "0")).join("");
}

async function passwordHash(password) {
  const salt = randomHex(16);

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    salt: new TextEncoder().encode(salt),
    iterations: PASSWORD_ITERATIONS,
    hash: "SHA-256"
  }, key, 256);

  const hash = Array.from(new Uint8Array(bits),
    b => b.toString(16).padStart(2, "0")).join("");

  return `pbkdf2$${PASSWORD_ITERATIONS}$${salt}$${hash}`;
}

async function checkPassword(password, stored) {
  if (!stored) return false;

  const [algorithm, iterationsText, salt, expected] =
    stored.split("$");

  const iterations = Number(iterationsText);

  if (
    algorithm !== "pbkdf2" ||
    !Number.isInteger(iterations) ||
    iterations < 100000 ||
    iterations > 500000 ||
    !salt ||
    !expected
  ) {
    return false;
  }

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    salt: new TextEncoder().encode(salt),
    iterations,
    hash: "SHA-256"
  }, key, 256);

  const actual = Array.from(new Uint8Array(bits),
    b => b.toString(16).padStart(2, "0")).join("");

  return actual === expected;
}

// --------------------------------------------------
// RESEND EMAIL
// --------------------------------------------------

async function sendOTP(email, otp, env) {
  if (!env.RESEND_API_KEY || !env.OTP_SECRET) {
    throw new Error("Email configuration is missing.");
  }

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      from: "AI Studio <onboarding@resend.dev>",
      to: [email],
      subject: "Your AI Studio verification code",
      html: `
        <div style="font-family:Arial,sans-serif;padding:24px">
          <h2>KRISH DARA AI STUDIO</h2>
          <p>Your email verification code is:</p>
          <h1 style="letter-spacing:8px">${otp}</h1>
          <p>This code expires in 10 minutes.</p>
          <p>Do not share this code with anyone.</p>
        </div>
      `
    })
  });

  if (!response.ok) {
    throw new Error("Email delivery failed. Check your Resend configuration.");
  }
}

// --------------------------------------------------
// CREATE AND SEND OTP
// --------------------------------------------------

async function createOTP(userId, email, env) {
  const recent = await env.DB.prepare(
    `SELECT COUNT(*) AS total
     FROM email_otps
     WHERE user_id = ?
     AND created_at >= datetime('now', '-15 minutes')`
  ).bind(userId).first();

  if (Number(recent?.total || 0) >= 5) {
    throw new Error("Too many codes requested. Try again later.");
  }

  const otp = String(
    crypto.getRandomValues(new Uint32Array(1))[0] % 1000000
  ).padStart(6, "0");

  const id = crypto.randomUUID();
  const hash = await otpHash(userId, otp, env);
  const expiry = Math.floor(Date.now() / 1000) + OTP_LIFETIME;

  await env.DB.prepare(
    `DELETE FROM email_otps
     WHERE user_id = ? AND purpose = 'registration'`
  ).bind(userId).run();

  await env.DB.prepare(
    `INSERT INTO email_otps
     (id, user_id, otp_hash, purpose, expires_at, attempts)
     VALUES (?, ?, ?, 'registration', ?, 0)`
  ).bind(id, userId, hash, expiry).run();

  try {
    await sendOTP(email, otp, env);
  } catch (error) {
    await env.DB.prepare(
      "DELETE FROM email_otps WHERE id = ?"
    ).bind(id).run();

    throw error;
  }
}

// --------------------------------------------------
// SESSION AUTHENTICATION
// --------------------------------------------------

async function getAuthenticatedUser(request, env) {
  const cookie = request.headers.get("Cookie") || "";

  const match = cookie.match(
    /(?:^|;\s*)session_token=([a-f0-9]+)/
  );

  if (!match) return null;

  const tokenHash = await sha256(match[1]);
  const now = Math.floor(Date.now() / 1000);

  const session = await env.DB.prepare(
    `SELECT user_id FROM sessions
     WHERE token_hash = ? AND expires_at > ?`
  ).bind(tokenHash, now).first();

  if (!session) return null;

  const user = await env.DB.prepare(
    `SELECT id, name, email FROM users WHERE id = ?`
  ).bind(session.user_id).first();

  return user || null;
}

// --------------------------------------------------
// MAIN CLOUDFLARE WORKER
// --------------------------------------------------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    try {

      // ==============================================
      // 1. REGISTER ACCOUNT
      // ==============================================

      if (
        url.pathname === "/api/auth/register" &&
        request.method === "POST"
      ) {
        const { name, email, password } = await request.json();

        const cleanName = String(name || "").trim();
        const cleanEmail = String(email || "").trim().toLowerCase();

        if (!cleanName || cleanName.length > 100) {
          return json({ error: "Enter a valid name." }, 400);
        }

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
          return json({ error: "Enter a valid email address." }, 400);
        }

        if (
          typeof password !== "string" ||
          password.length < 10 ||
          password.length > 128
        ) {
          return json({
            error: "Password must contain 10 to 128 characters."
          }, 400);
        }

        const existing = await env.DB.prepare(
          `SELECT id, email_verified
           FROM users WHERE email = ?`
        ).bind(cleanEmail).first();

        if (existing?.email_verified) {
          return json({
            error: "An account with this email already exists."
          }, 409);
        }

        const hash = await passwordHash(password);
        let userId = existing?.id;

        if (!userId) {
          userId = crypto.randomUUID();

          await env.DB.prepare(
            `INSERT INTO users
             (id, name, email, password_hash, email_verified)
             VALUES (?, ?, ?, ?, 0)`
          ).bind(userId, cleanName, cleanEmail, hash).run();
        } else {
          await env.DB.prepare(
            `UPDATE users
             SET name = ?, password_hash = ?
             WHERE id = ?`
          ).bind(cleanName, hash, userId).run();
        }

        await createOTP(userId, cleanEmail, env);

        return json({
          ok: true,
          message: "Verification code sent. Check your email."
        });
      }

      // ==============================================
      // 2. VERIFY EMAIL OTP
      // ==============================================

      if (
        url.pathname === "/api/auth/verify" &&
        request.method === "POST"
      ) {
        const { email, otp } = await request.json();

        const cleanEmail = String(email || "").trim().toLowerCase();
        const cleanOTP = String(otp || "");

        if (!/^\d{6}$/.test(cleanOTP)) {
          return json({
            error: "Enter the six-digit verification code."
          }, 400);
        }

        const user = await env.DB.prepare(
          "SELECT id FROM users WHERE email = ?"
        ).bind(cleanEmail).first();

        if (!user) {
          return json({ error: "Account not found." }, 404);
        }

        const record = await env.DB.prepare(
          `SELECT * FROM email_otps
           WHERE user_id = ? AND purpose = 'registration'
           ORDER BY created_at DESC LIMIT 1`
        ).bind(user.id).first();

        if (
          !record ||
          record.expires_at < Math.floor(Date.now() / 1000)
        ) {
          return json({
            error: "Code expired. Request a new code."
          }, 400);
        }

        if (record.attempts >= 5) {
          return json({
            error: "Too many attempts. Request a new code."
          }, 429);
        }

        const submittedHash = await otpHash(
          user.id,
          cleanOTP,
          env
        );

        if (submittedHash !== record.otp_hash) {
          await env.DB.prepare(
            `UPDATE email_otps
             SET attempts = attempts + 1
             WHERE id = ?`
          ).bind(record.id).run();

          return json({
            error: "Incorrect verification code."
          }, 400);
        }

        await env.DB.prepare(
          "UPDATE users SET email_verified = 1 WHERE id = ?"
        ).bind(user.id).run();

        await env.DB.prepare(
          `DELETE FROM email_otps
           WHERE user_id = ? AND purpose = 'registration'`
        ).bind(user.id).run();

        return json({
          ok: true,
          message: "Email verified. Please sign in."
        });
      }

      // ==============================================
      // 3. RESEND OTP
      // ==============================================

      if (
        url.pathname === "/api/auth/resend-otp" &&
        request.method === "POST"
      ) {
        const { email } = await request.json();

        const cleanEmail = String(email || "").trim().toLowerCase();

        const user = await env.DB.prepare(
          `SELECT id, email_verified
           FROM users WHERE email = ?`
        ).bind(cleanEmail).first();

        if (!user || user.email_verified) {
          return json({
            error: "Unable to resend a code for this account."
          }, 400);
        }

        await createOTP(user.id, cleanEmail, env);

        return json({
          ok: true,
          message: "A new verification code has been sent."
        });
      }

      // ==============================================
      // 4. LOGIN
      // ==============================================

      if (
        url.pathname === "/api/auth/login" &&
        request.method === "POST"
      ) {
        const { email, password } = await request.json();

        const cleanEmail = String(email || "").trim().toLowerCase();

        const user = await env.DB.prepare(
          `SELECT id, name, email, password_hash, email_verified
           FROM users WHERE email = ?`
        ).bind(cleanEmail).first();

        if (
          !user ||
          !(await checkPassword(password || "", user.password_hash))
        ) {
          return json({
            error: "Incorrect email or password."
          }, 401);
        }

        if (!user.email_verified) {
          return json({
            error: "Please verify your email before signing in."
          }, 403);
        }

        const token = randomHex(32);
        const tokenHash = await sha256(token);
        const expiry =
          Math.floor(Date.now() / 1000) + SESSION_LIFETIME;

        await env.DB.prepare(
          `INSERT INTO sessions
           (id, user_id, token_hash, expires_at)
           VALUES (?, ?, ?, ?)`
        ).bind(
          crypto.randomUUID(),
          user.id,
          tokenHash,
          expiry
        ).run();

        return json({
          ok: true,
          user: {
            id: user.id,
            name: user.name,
            email: user.email
          }
        }, 200, {
          "Set-Cookie":
            `session_token=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_LIFETIME}`
        });
      }

      // ==============================================
      // 5. LOGOUT
      // ==============================================

      if (
        url.pathname === "/api/auth/logout" &&
        request.method === "POST"
      ) {
        const cookie = request.headers.get("Cookie") || "";
        const match = cookie.match(
          /(?:^|;\s*)session_token=([a-f0-9]+)/
        );

        if (match) {
          const tokenHash = await sha256(match[1]);

          await env.DB.prepare(
            "DELETE FROM sessions WHERE token_hash = ?"
          ).bind(tokenHash).run();
        }

        return json({
          ok: true,
          message: "Signed out successfully."
        }, 200, {
          "Set-Cookie":
            "session_token=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0"
        });
      }

      // ==============================================
      // 6. GOOGLE LOGIN PLACEHOLDER
      // ==============================================

      if (url.pathname === "/api/auth/google") {
        return json({
          error: "Google Sign-In needs OAuth configuration."
        }, 501);
      }

      // ==============================================
      // 7. PASSWORD RECOVERY PLACEHOLDER
      // ==============================================

      if (
        url.pathname === "/api/auth/forgot-password" &&
        request.method === "POST"
      ) {
        return json({
          error: "Password recovery is not configured yet."
        }, 501);
      }

      // ==============================================
      // PROTECT PERSONAL API ROUTES
      // ==============================================

      const protectedRoutes = [
        "/api/generate",
        "/api/gallery",
        "/api/like",
        "/api/videos",
        "/api/translate"
      ];

      if (protectedRoutes.includes(url.pathname)) {
        const user = await getAuthenticatedUser(request, env);

        if (!user) {
          return json({
            error: "Please sign in to continue."
          }, 401);
        }

        // ============================================
        // 8. GENERATE AI IMAGE
        // ============================================

        if (
          url.pathname === "/api/generate" &&
          request.method === "POST"
        ) {
          const {
            prompt,
            negative_prompt,
            seed,
            media_type,
            is_published
          } = await request.json();

          if (!prompt || String(prompt).length > 2000) {
            return json({
              error: "Enter a prompt of up to 2000 characters."
            }, 400);
          }

          const usedSeed = seed
            ? Number(seed)
            : Math.floor(Math.random() * 999999999);

          const aiRes = await env.AI.run(
            "@cf/black-forest-labs/flux-1-schnell",
            {
              prompt: String(prompt),
              steps: 4
            }
          );

          const dataUrl = `data:image/jpeg;base64,${aiRes.image}`;
          const id = crypto.randomUUID();

          await env.DB.prepare(
            `INSERT INTO creations
             (id, user_id, media_type, model_name, prompt,
              negative_prompt, seed, asset_url, is_published)
             VALUES (?, ?, ?, 'flux-1-schnell', ?, ?, ?, ?, ?)`
          ).bind(
            id,
            user.id,
            media_type || "image",
            prompt,
            negative_prompt || "",
            usedSeed,
            dataUrl,
            is_published ? 1 : 0
          ).run();

          await env.DB.prepare(
            `UPDATE users
             SET creations_count = creations_count + 1
             WHERE id = ?`
          ).bind(user.id).run();

          const binaryString = atob(aiRes.image);
          const bytes = Uint8Array.from(
            binaryString,
            m => m.codePointAt(0)
          );

          return new Response(bytes, {
            headers: {
              "Content-Type": "image/jpeg",
              "X-Creation-Id": id,
              "X-Creation-Seed": String(usedSeed)
            }
          });
        }

        // ============================================
        // 9. LOAD USER GALLERY
        // ============================================

        if (
          url.pathname === "/api/gallery" &&
          request.method === "GET"
        ) {
          const profile = await env.DB.prepare(
            `SELECT id, name, email, creations_count,
                    total_likes_received
             FROM users WHERE id = ?`
          ).bind(user.id).first();

          const { results: items } = await env.DB.prepare(
            `SELECT id, media_type, model_name, prompt, seed,
                    asset_url, is_published, likes_count, created_at
             FROM creations
             WHERE user_id = ?
             ORDER BY created_at DESC LIMIT 20`
          ).bind(user.id).all();

          return json({
            user: profile,
            items
          });
        }

        // ============================================
        // 10. LIKE A CREATION
        // ============================================

        if (
          url.pathname === "/api/like" &&
          request.method === "POST"
        ) {
          const { creation_id } = await request.json();

          const result = await env.DB.prepare(
            `UPDATE creations
             SET likes_count = likes_count + 1
             WHERE id = ? AND is_published = 1`
          ).bind(creation_id).run();

          if (!result.meta?.changes) {
            return json({
              error: "Published creation not found."
            }, 404);
          }

          return json({ ok: true });
        }

        // ============================================
        // 11. SAVE VIDEO PROJECT
        // ============================================

        if (
          url.pathname === "/api/videos" &&
          request.method === "POST"
        ) {
          const { title, scenes } = await request.json();

          if (!Array.isArray(scenes) || scenes.length > 50) {
            return json({
              error: "Invalid video scenes."
            }, 400);
          }

          const videoId = crypto.randomUUID();
          const shareToken = randomHex(16);

          await env.DB.prepare(
            `INSERT INTO videos
             (id, user_id, title, status, is_published,
              public_share_token, version_number)
             VALUES (?, ?, ?, 'saved', 0, ?, 1)`
          ).bind(
            videoId,
            user.id,
            title || "Untitled Studio Video",
            shareToken
          ).run();

          for (let i = 0; i < scenes.length; i++) {
            const scene = scenes[i];

            await env.DB.prepare(
              `INSERT INTO video_scenes
               (id, video_id, scene_order, script_text,
                avatar_id, voice_id, background_color)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            ).bind(
              crypto.randomUUID(),
              videoId,
              i + 1,
              scene.script_text || "",
              scene.avatar_id || "stock-1",
              scene.voice_id || "en-US",
              scene.background_color || "#142b4b"
            ).run();
          }

          return json({
            ok: true,
            videoId
          });
        }

        // ============================================
        // 12. TRANSLATE VIDEO SCRIPT
        // ============================================

        if (
          url.pathname === "/api/translate" &&
          request.method === "POST"
        ) {
          const { text, language } = await request.json();

          if (
            !text ||
            !language ||
            String(text).length > 10000
          ) {
            return json({
              error: "Enter valid script text and language."
            }, 400);
          }

          const result = await env.AI.run(
            "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
            {
              prompt:
                `Translate the following video narration script naturally into ${language}. Return ONLY the translated text:\n\n${text}`
            }
          );

          return json({
            translated: result.response
          });
        }
      }

      // ==============================================
      // 13. WEBSITE ASSETS AND HOMEPAGE
      // ==============================================

      return env.ASSETS.fetch(request);

    } catch (error) {
      console.error("Worker error:", error.message);

      return json({
        error: "Request failed. Please try again.",
        detail: error.message
      }, 500);
    }
  }
};
