export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/generate" && request.method === "POST") {
      try {
        const { prompt } = await request.json();
        const response = await env.AI.run("@cf/black-forest-labs/flux-1-schnell", {
          prompt: prompt || "Cinematic sci-fi scene",
          steps: 4
        });

        const binaryString = atob(response.image);
        const bytes = Uint8Array.from(binaryString, (m) => m.codePointAt(0));

        return new Response(bytes, {
          headers: { "Content-Type": "image/jpeg" }
        });
      } catch (err) {
        return Response.json({ error: err.message }, { status: 500 });
      }
    }

    return env.ASSETS.fetch(request);
  }
};
