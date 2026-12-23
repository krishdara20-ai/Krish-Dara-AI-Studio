export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/generate" && request.method === "POST") {
      try {
        const { prompt } = await request.json();
        const image = await env.AI.run("@cf/black-forest-labs/flux-1-schnell", {
          prompt: prompt || "Cinematic sci-fi scene"
        });
        return new Response(image, {
          headers: { "Content-Type": "image/png" }
        });
      } catch (err) {
        return Response.json({ error: err.message }, { status: 500 });
      }
    }

    return env.ASSETS.fetch(request);
  }
};
