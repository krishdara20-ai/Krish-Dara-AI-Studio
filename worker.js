const PASSWORD_ITERATIONS = 100000;
const OTP_LIFETIME = 10 * 60;
const SESSION_LIFETIME = 7 * 24 * 60 * 60;

const GOOGLE_REDIRECT_URI =
  "https://krish-dara-ai-studio.krishdara20.workers.dev/api/auth/google/callback";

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
  return Array.from(new Uint8Array(digest), b =>
    b.toString(16).padStart(2, "0")
  ).join("");
}

function getCookie(request, name) {
  const cookie = request.headers.get("Cookie") || "";
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = cookie.match(
    new RegExp("(?:^|;\\s*)" + escaped + "=([^;]*)")
  );
  return match ? match[1] : null;
}

function sessionCookie(token) {
  return `session_token=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_LIFETIME}`;
}

function clearSessionCookie() {
  return "session_token=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0";
}

function clearGoogleStateCookie() {
  return "google_oauth_state=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0";
}

function redirectWithCookies(location, cookies = []) {
  const headers = new Headers({
    Location: location,
    "Cache-Control": "no-store"
  });

  for (const cookie of cookies) {
    headers.append("Set-Cookie", cookie);
  }

  return new Response(null, { status: 302, headers });
}

function withCookie(response, cookie) {
  if (!cookie) return response;

  const headers = new Headers(response.headers);
  headers.append("Set-Cookie", cookie);

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

async function readRequestJSON(request) {
  try {
    return await request.json();
  } catch {
    throw new Error("Invalid JSON request body.");
  }
}

// --------------------------------------------------
// PASSWORD SECURITY
// --------------------------------------------------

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

  const hash = Array.from(new Uint8Array(bits), b =>
    b.toString(16).padStart(2, "0")
  ).join("");

  return `pbkdf2$${PASSWORD_ITERATIONS}$${salt}$${hash}`;
}

async function checkPassword(password, stored) {
  if (!stored || typeof password !== "string") return false;

  const [algorithm, iterationsText, salt, expected] = stored.split("$");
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

  const actual = Array.from(new Uint8Array(bits), b =>
    b.toString(16).padStart(2, "0")
  ).join("");

  return actual === expected;
}

// --------------------------------------------------
// OTP SECURITY AND EMAIL
// --------------------------------------------------

async function otpHash(userId, otp, env) {
  if (!env.OTP_SECRET) {
    throw new Error("OTP_SECRET is missing in Cloudflare.");
  }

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

  return Array.from(new Uint8Array(signature), b =>
    b.toString(16).padStart(2, "0")
  ).join("");
}

async function sendOTP(email, otp, env) {
  if (!env.RESEND_API_KEY) {
    throw new Error("RESEND_API_KEY is missing in Cloudflare.");
  }

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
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
    const detail = await response.text();
    console.error("Resend error:", detail);
    throw new Error("Email delivery failed. Check your Resend configuration.");
  }
}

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
// SESSION MANAGEMENT
// --------------------------------------------------

async function createLoginSession(userId, env) {
  const token = randomHex(32);
  const tokenHash = await sha256(token);
  const expiry = Math.floor(Date.now() / 1000) + SESSION_LIFETIME;

  await env.DB.prepare(
    `INSERT INTO sessions
     (id, user_id, token_hash, expires_at)
     VALUES (?, ?, ?, ?)`
  ).bind(
    crypto.randomUUID(),
    userId,
    tokenHash,
    expiry
  ).run();

  return token;
}

async function getAuthenticatedUser(request, env) {
  const token = getCookie(request, "session_token");

  if (!token || !/^[a-f0-9]{64}$/.test(token)) {
    return null;
  }

  const tokenHash = await sha256(token);
  const now = Math.floor(Date.now() / 1000);

  const session = await env.DB.prepare(
    `SELECT user_id FROM sessions
     WHERE token_hash = ? AND expires_at > ?`
  ).bind(tokenHash, now).first();

  if (!session) return null;

  return await env.DB.prepare(
    `SELECT id, name, email
     FROM users WHERE id = ?`
  ).bind(session.user_id).first();
}

// --------------------------------------------------
// GUEST ACCESS
// --------------------------------------------------

async function createGuestSession(env) {
  const guestId = crypto.randomUUID();
  const guestEmail = `guest-${guestId}@guest.krishdara.invalid`;

  await env.DB.prepare(
    `INSERT INTO users
     (id, name, email, password_hash, email_verified)
     VALUES (?, ?, ?, NULL, 1)`
  ).bind(
    guestId,
    "Guest Visitor",
    guestEmail
  ).run();

  const token = await createLoginSession(guestId, env);

  return {
    user: {
      id: guestId,
      name: "Guest Visitor",
      email: guestEmail
    },
    cookie: sessionCookie(token)
  };
}

async function getOrCreateVisitor(request, env) {
  const existingUser = await getAuthenticatedUser(request, env);

  if (existingUser) {
    return {
      user: existingUser,
      cookie: null
    };
  }

  return await createGuestSession(env);
}

// --------------------------------------------------
// GOOGLE OAUTH
// --------------------------------------------------

async function googleLoginStart(env) {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return json({
      error: "Google OAuth credentials are missing in Cloudflare."
    }, 500);
  }

  const state = randomHex(32);
  const googleURL = new URL(
    "https://accounts.google.com/o/oauth2/v2/auth"
  );

  googleURL.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: GOOGLE_REDIRECT_URI,
    response_type: "code",
    scope: "openid email profile",
    state,
    prompt: "select_account"
  }).toString();

  return redirectWithCookies(googleURL.toString(), [
    `google_oauth_state=${state}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`
  ]);
}

async function googleLoginCallback(request, env) {
  const url = new URL(request.url);
  const returnedState = url.searchParams.get("state");
  const savedState = getCookie(request, "google_oauth_state");
  const code = url.searchParams.get("code");

  if (!returnedState || !savedState || returnedState !== savedState) {
    return json({
      error: "Google sign-in verification failed. Please try again."
    }, 400, {
      "Set-Cookie": clearGoogleStateCookie()
    });
  }

  if (url.searchParams.get("error")) {
    return redirectWithCookies(
      `${url.origin}/?google_error=Google+sign-in+was+cancelled`,
      [clearGoogleStateCookie()]
    );
  }

  if (!code) {
    return json({
      error: "Google did not return an authorization code."
    }, 400, {
      "Set-Cookie": clearGoogleStateCookie()
    });
  }

  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return json({
      error: "Google OAuth credentials are missing in Cloudflare."
    }, 500, {
      "Set-Cookie": clearGoogleStateCookie()
    });
  }

  const tokenResponse = await fetch(
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: GOOGLE_REDIRECT_URI,
        grant_type: "authorization_code"
      })
    }
  );

  const tokenData = await tokenResponse.json();

  if (!tokenResponse.ok || !tokenData.access_token) {
    console.error("Google token exchange failed:", tokenData.error);
    return redirectWithCookies(
      `${url.origin}/?google_error=Google+authentication+failed`,
      [clearGoogleStateCookie()]
    );
  }

  const profileResponse = await fetch(
    "https://www.googleapis.com/oauth2/v2/userinfo",
    {
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`
      }
    }
  );

  const profile = await profileResponse.json();

  if (
    !profileResponse.ok ||
    !profile.email ||
    profile.verified_email !== true
  ) {
    return redirectWithCookies(
      `${url.origin}/?google_error=Google+email+could+not+be+verified`,
      [clearGoogleStateCookie()]
    );
  }

  const email = String(profile.email).trim().toLowerCase();
  const name = String(profile.name || "Google User").trim().slice(0, 100);

  let user = await env.DB.prepare(
    `SELECT id, name, email, email_verified
     FROM users WHERE email = ?`
  ).bind(email).first();

  if (!user) {
    const userId = crypto.randomUUID();

    await env.DB.prepare(
      `INSERT INTO users
       (id, name, email, password_hash, email_verified)
       VALUES (?, ?, ?, NULL, 1)`
    ).bind(userId, name, email).run();

    user = {
      id: userId,
      name,
      email,
      email_verified: 1
    };
  } else if (!user.email_verified) {
    await env.DB.prepare(
      "UPDATE users SET email_verified = 1 WHERE id = ?"
    ).bind(user.id).run();
  }

  const token = await createLoginSession(user.id, env);

  return redirectWithCookies(url.origin + "/", [
    sessionCookie(token),
    clearGoogleStateCookie()
  ]);
}

// --------------------------------------------------
// MAIN WORKER
// --------------------------------------------------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    try {
      // ----------------------------------------------
      // GUEST SESSION
      // ----------------------------------------------

      if (
        url.pathname === "/api/auth/guest" &&
        request.method === "POST"
      ) {
        const visitor = await getOrCreateVisitor(request, env);

        return json({
          ok: true,
          user: {
            name: visitor.user.name,
            guest: visitor.user.email.endsWith("@guest.krishdara.invalid")
          }
        }, 200, visitor.cookie ? {
          "Set-Cookie": visitor.cookie,
          "Cache-Control": "no-store"
        } : {
          "Cache-Control": "no-store"
        });
      }

      // ----------------------------------------------
      // REGISTER
      // ----------------------------------------------

      if (
        url.pathname === "/api/auth/register" &&
        request.method === "POST"
      ) {
        const body = await readRequestJSON(request);
        const cleanName = String(body.name || "").trim();
        const cleanEmail = String(body.email || "").trim().toLowerCase();
        const password = body.password;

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
            `UPDATE users SET name = ?, password_hash = ?
             WHERE id = ?`
          ).bind(cleanName, hash, userId).run();
        }

        await createOTP(userId, cleanEmail, env);

        return json({
          ok: true,
          message: "Verification code sent. Check your email."
        });
      }

      // ----------------------------------------------
      // VERIFY EMAIL OTP
      // ----------------------------------------------

      if (
        url.pathname === "/api/auth/verify" &&
        request.method === "POST"
      ) {
        const body = await readRequestJSON(request);
        const cleanEmail = String(body.email || "").trim().toLowerCase();
        const cleanOTP = String(body.otp || "");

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

        const submittedHash = await otpHash(user.id, cleanOTP, env);

        if (submittedHash !== record.otp_hash) {
          await env.DB.prepare(
            `UPDATE email_otps SET attempts = attempts + 1
             WHERE id = ?`
          ).bind(record.id).run();

          return json({ error: "Incorrect verification code." }, 400);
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
          message: "Email verified. You can now sign in."
        });
      }

      // ----------------------------------------------
      // RESEND OTP
      // ----------------------------------------------

      if (
        url.pathname === "/api/auth/resend-otp" &&
        request.method === "POST"
      ) {
        const body = await readRequestJSON(request);
        const email = String(body.email || "").trim().toLowerCase();

        const user = await env.DB.prepare(
          `SELECT id, email_verified FROM users WHERE email = ?`
        ).bind(email).first();

        if (!user || user.email_verified) {
          return json({
            error: "Unable to resend a code for this account."
          }, 400);
        }

        await createOTP(user.id, email, env);

        return json({
          ok: true,
          message: "A new verification code has been sent."
        });
      }

      // ----------------------------------------------
      // EMAIL LOGIN
      // ----------------------------------------------

      if (
        url.pathname === "/api/auth/login" &&
        request.method === "POST"
      ) {
        const body = await readRequestJSON(request);
        const email = String(body.email || "").trim().toLowerCase();

        const user = await env.DB.prepare(
          `SELECT id, name, email, password_hash, email_verified
           FROM users WHERE email = ?`
        ).bind(email).first();

        if (
          !user ||
          !(await checkPassword(body.password || "", user.password_hash))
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

        const token = await createLoginSession(user.id, env);

        return json({
          ok: true,
          user: {
            id: user.id,
            name: user.name,
            email: user.email
          }
        }, 200, {
          "Set-Cookie": sessionCookie(token)
        });
      }

      // ----------------------------------------------
      // LOGOUT
      // ----------------------------------------------

      if (
        url.pathname === "/api/auth/logout" &&
        request.method === "POST"
      ) {
        const token = getCookie(request, "session_token");

        if (token && /^[a-f0-9]{64}$/.test(token)) {
          const tokenHash = await sha256(token);

          await env.DB.prepare(
            "DELETE FROM sessions WHERE token_hash = ?"
          ).bind(tokenHash).run();
        }

        return json({
          ok: true,
          message: "Signed out successfully."
        }, 200, {
          "Set-Cookie": clearSessionCookie()
        });
      }

      // ----------------------------------------------
      // GOOGLE SIGN-IN
      // ----------------------------------------------

      if (
        url.pathname === "/api/auth/google" &&
        request.method === "GET"
      ) {
        return await googleLoginStart(env);
      }

      if (
        url.pathname === "/api/auth/google/callback" &&
        request.method === "GET"
      ) {
        return await googleLoginCallback(request, env);
      }

      // ----------------------------------------------
      // PASSWORD RECOVERY PLACEHOLDER
      // ----------------------------------------------

      if (
        url.pathname === "/api/auth/forgot-password" &&
        request.method === "POST"
      ) {
        return json({
          error: "Password recovery is not configured yet."
        }, 501);
      }

      // ----------------------------------------------
      // GUEST OR AUTHENTICATED API ROUTES
      // ----------------------------------------------

      const visitorRoutes = [
        "/api/generate",
        "/api/gallery",
        "/api/like",
        "/api/videos",
        "/api/translate"
      ];

      if (visitorRoutes.includes(url.pathname)) {
        const visitor = await getOrCreateVisitor(request, env);
        const user = visitor.user;
        let response;

        // --------------------------------------------
        // GENERATE AI IMAGE
        // --------------------------------------------

        if (
          url.pathname === "/api/generate" &&
          request.method === "POST"
        ) {
          const body = await readRequestJSON(request);
          const prompt = String(body.prompt || "").trim();
          const negativePrompt = String(body.negative_prompt || "").trim();

          if (!prompt || prompt.length > 2000) {
            response = json({
              error: "Enter a prompt of up to 2000 characters."
            }, 400);
          } else if (negativePrompt.length > 1000) {
            response = json({
              error: "Negative prompt must be under 1000 characters."
            }, 400);
          } else if (!env.AI) {
            response = json({
              error: "Cloudflare AI binding is not configured."
            }, 500);
          } else {
            const usedSeed = body.seed
              ? Number(body.seed)
              : Math.floor(Math.random() * 999999999);

            const aiRes = await env.AI.run(
              "@cf/black-forest-labs/flux-1-schnell",
              {
                prompt,
                steps: 4
              }
            );

            if (!aiRes?.image) {
              throw new Error("AI image generation returned no image.");
            }

            const id = crypto.randomUUID();
            const dataUrl = `data:image/jpeg;base64,${aiRes.image}`;

            await env.DB.prepare(
              `INSERT INTO creations
               (id, user_id, media_type, model_name, prompt,
                negative_prompt, seed, asset_url, is_published)
               VALUES (?, ?, ?, 'flux-1-schnell', ?, ?, ?, ?, ?)`
            ).bind(
              id,
              user.id,
              "image",
              prompt,
              negativePrompt,
              usedSeed,
              dataUrl,
              body.is_published ? 1 : 0
            ).run();

            await env.DB.prepare(
              `UPDATE users
               SET creations_count = creations_count + 1
               WHERE id = ?`
            ).bind(user.id).run();

            const binaryString = atob(aiRes.image);
            const bytes = Uint8Array.from(
              binaryString,
              char => char.charCodeAt(0)
            );

            response = new Response(bytes, {
              headers: {
                "Content-Type": "image/jpeg",
                "X-Creation-Id": id,
                "X-Creation-Seed": String(usedSeed),
                "Cache-Control": "no-store"
              }
            });
          }
        }

        // --------------------------------------------
        // LOAD GALLERY
        // --------------------------------------------

        else if (
          url.pathname === "/api/gallery" &&
          request.method === "GET"
        ) {
          const profile = await env.DB.prepare(
            `SELECT id, name, creations_count, total_likes_received
             FROM users WHERE id = ?`
          ).bind(user.id).first();

          const { results: items } = await env.DB.prepare(
            `SELECT id, media_type, model_name, prompt, seed,
                    asset_url, is_published, likes_count, created_at
             FROM creations
             WHERE user_id = ?
             ORDER BY created_at DESC LIMIT 20`
          ).bind(user.id).all();

          response = json({
            user: profile,
            items: items || []
          });
        }

        // --------------------------------------------
        // LIKE PUBLISHED CREATION
        // --------------------------------------------

        else if (
          url.pathname === "/api/like" &&
          request.method === "POST"
        ) {
          const body = await readRequestJSON(request);
          const creationId = String(body.creation_id || "");

          if (!creationId) {
            response = json({
              error: "Creation ID is required."
            }, 400);
          } else {
            const result = await env.DB.prepare(
              `UPDATE creations
               SET likes_count = likes_count + 1
               WHERE id = ? AND is_published = 1`
            ).bind(creationId).run();

            response = result.meta?.changes
              ? json({ ok: true })
              : json({ error: "Published creation not found." }, 404);
          }
        }

        // --------------------------------------------
        // SAVE VIDEO CONCEPT AND SCENES
        // --------------------------------------------

        else if (
          url.pathname === "/api/videos" &&
          request.method === "POST"
        ) {
          const body = await readRequestJSON(request);
          const scenes = body.scenes;

          if (
            !Array.isArray(scenes) ||
            scenes.length < 1 ||
            scenes.length > 50
          ) {
            response = json({
              error: "Provide between 1 and 50 video scenes."
            }, 400);
          } else {
            const videoId = crypto.randomUUID();
            const shareToken = randomHex(16);
            const title = String(body.title || "Untitled Studio Video").slice(0, 150);

            await env.DB.prepare(
              `INSERT INTO videos
               (id, user_id, title, status, is_published,
                public_share_token, version_number)
               VALUES (?, ?, ?, 'saved', 0, ?, 1)`
            ).bind(
              videoId,
              user.id,
              title,
              shareToken
            ).run();

            for (let i = 0; i < scenes.length; i++) {
              const scene = scenes[i] || {};

              await env.DB.prepare(
                `INSERT INTO video_scenes
                 (id, video_id, scene_order, script_text,
                  avatar_id, voice_id, background_color)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`
              ).bind(
                crypto.randomUUID(),
                videoId,
                i + 1,
                String(scene.script_text || "").slice(0, 10000),
                String(scene.avatar_id || "stock-1").slice(0, 100),
                String(scene.voice_id || "en-US").slice(0, 100),
                String(scene.background_color || "#142b4b").slice(0, 30)
              ).run();
            }

            response = json({
              ok: true,
              videoId,
              message: "Video concept saved. Rendering is not configured."
            });
          }
        }

        // --------------------------------------------
        // TRANSLATE VIDEO SCRIPT
        // --------------------------------------------

        else if (
          url.pathname === "/api/translate" &&
          request.method === "POST"
        ) {
          const body = await readRequestJSON(request);
          const scriptText = String(body.text || "").trim();
          const language = String(body.language || "").trim();

          if (
            !scriptText ||
            !language ||
            scriptText.length > 10000 ||
            language.length > 60
          ) {
            response = json({
              error: "Enter valid script text and language."
            }, 400);
          } else if (!env.AI) {
            response = json({
              error: "Cloudflare AI binding is not configured."
            }, 500);
          } else {
            const result = await env.AI.run(
              "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
              {
                prompt:
                  `Translate the following video narration script naturally into ${language}. Return ONLY the translated text:\n\n${scriptText}`
              }
            );

            response = json({
              translated: result.response || ""
            });
          }
        }

        else {
          response = json({
            error: "Method not allowed."
          }, 405);
        }

        return withCookie(response, visitor.cookie);
      }

      // ----------------------------------------------
      // WEBSITE ASSETS AND HOMEPAGE
      // ----------------------------------------------

      if (!env.ASSETS) {
        return json({
          error: "Cloudflare Assets binding is not configured."
        }, 500);
      }

      return env.ASSETS.fetch(request);

    } catch (error) {
      console.error(
        "Worker error:",
        error?.stack || error?.message || String(error)
      );

      return json({
        error: "Request failed. Please try again.",
        detail: error?.message || "Unknown server error."
      }, 500);
    }
  }
};
