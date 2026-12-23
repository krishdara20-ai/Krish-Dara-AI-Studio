export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 1. Generate AI Visual + Save NightCafe Creation to D1
    if (url.pathname === "/api/generate" && request.method === "POST") {
      try {
        const { prompt, negative_prompt, seed, media_type, is_published } = await request.json();
        const usedSeed = seed ? Number(seed) : Math.floor(Math.random() * 999999999);

        const aiRes = await env.AI.run("@cf/black-forest-labs/flux-1-schnell", {
          prompt: prompt || "Cinematic scene",
          seed: usedSeed,
          steps: 4
        });

        const dataUrl = `data:image/jpeg;base64,${aiRes.image}`;
        const id = crypto.randomUUID();

        if (env.DB) {
          await env.DB.prepare(
            `INSERT INTO creations (id, user_id, media_type, model_name, prompt, negative_prompt, seed, asset_url, is_published)
             VALUES (?, 'user-krish', ?, 'flux-1-schnell', ?, ?, ?, ?, ?)`
          ).bind(id, media_type || "text-to-video", prompt, negative_prompt || "", usedSeed, dataUrl, is_published ? 1 : 0).run();

          await env.DB.prepare(
            `UPDATE users SET creations_count = creations_count + 1 WHERE id = 'user-krish'`
          ).run();
        }

        const binaryString = atob(aiRes.image);
        const bytes = Uint8Array.from(binaryString, (m) => m.codePointAt(0));
        return new Response(bytes, {
          headers: {
            "Content-Type": "image/jpeg",
            "X-Creation-Id": id,
            "X-Creation-Seed": String(usedSeed)
          }
        });
      } catch (err) {
        return Response.json({ error: err.message }, { status: 500 });
      }
    }

    // 2. Load @KrishDara Profile & Gallery Creations
    if (url.pathname === "/api/gallery" && request.method === "GET") {
      try {
        const user = await env.DB.prepare(`SELECT * FROM users WHERE id = 'user-krish'`).first();
        const { results: items } = await env.DB.prepare(
          `SELECT id, media_type, model_name, prompt, seed, asset_url, is_published, likes_count, created_at
           FROM creations ORDER BY created_at DESC LIMIT 20`
        ).all();
        return Response.json({ user, items });
      } catch (err) {
        return Response.json({ error: err.message }, { status: 500 });
      }
    }

    // 3. Like a Creation
    if (url.pathname === "/api/like" && request.method === "POST") {
      try {
        const { creation_id } = await request.json();
        await env.DB.prepare(`UPDATE creations SET likes_count = likes_count + 1 WHERE id = ?`).bind(creation_id).run();
        await env.DB.prepare(`UPDATE users SET total_likes_received = total_likes_received + 1 WHERE id = 'user-krish'`).run();
        return Response.json({ ok: true });
      } catch (err) {
        return Response.json({ error: err.message }, { status: 500 });
      }
    }

    // 4. Save Synthesia Multi-Scene Video Project
    if (url.pathname === "/api/videos" && request.method === "POST") {
      try {
        const { title, scenes } = await request.json();
        const videoId = crypto.randomUUID();
        const shareToken = crypto.randomUUID().slice(0, 10);

        await env.DB.prepare(
          `INSERT INTO videos (id, user_id, title, status, is_published, public_share_token, version_number)
           VALUES (?, 'user-krish', ?, 'completed', 1, ?, 1)`
        ).bind(videoId, title || "Untitled Studio Video", shareToken).run();

        for (let i = 0; i < (scenes || []).length; i++) {
          const s = scenes[i];
          await env.DB.prepare(
            `INSERT INTO video_scenes (id, video_id, scene_order, script_text, avatar_id, voice_id, background_color)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          ).bind(crypto.randomUUID(), videoId, i + 1, s.script_text || "", s.avatar_id || "stock-1", s.voice_id || "en-US", s.background_color || "#142b4b").run();
        }

        return Response.json({ videoId, shareToken });
      } catch (err) {
        return Response.json({ error: err.message }, { status: 500 });
      }
    }

    // 5. Translate Video Script into Any Language (Workers AI Llama 3.3)
    if (url.pathname === "/api/translate" && request.method === "POST") {
      try {
        const { text, language } = await request.json();
        const res = await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
          prompt: `Translate the following video narration script naturally into ${language}. Return ONLY the translated text:\n\n${text}`
        });
        return Response.json({ translated: res.response });
      } catch (err) {
        return Response.json({ error: err.message }, { status: 500 });
      }
    }

    return env.ASSETS.fetch(request);
  }
};
