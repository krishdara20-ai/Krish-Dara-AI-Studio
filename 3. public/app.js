let mode = "video";
const modes = document.querySelectorAll(".mode");
modes.forEach(b => {
  b.onclick = () => {
    modes.forEach(x => x.classList.remove("selected"));
    b.classList.add("selected");
    mode = b.dataset.mode;
  };
});

function setStatus(sym, title, desc, st) {
  const box = document.getElementById("previewBox");
  box.innerHTML = `<div class="symbol">${sym}</div><h3>${title}</h3><p>${desc}</p><div class="status">${st}</div>`;
}

function makeVideo(img, ratio) {
  return new Promise(resolve => {
    const c = document.createElement("canvas");
    c.width = ratio === "9:16" ? 720 : ratio === "1:1" ? 720 : 1280;
    c.height = ratio === "9:16" ? 1280 : 720;
    const ctx = c.getContext("2d");
    const rec = new MediaRecorder(c.captureStream(30), { mimeType: "video/webm" });
    const chunks = [];
    rec.ondataavailable = e => e.data.size && chunks.push(e.data);
    rec.onstop = () => resolve(new Blob(chunks, { type: "video/webm" }));
    rec.start();
    let f = 0;
    const t = setInterval(() => {
      const s = 1 + (f / 150) * 0.16;
      const ir = img.width / img.height, cr = c.width / c.height;
      const w = ir > cr ? c.height * s * ir : c.width * s;
      const h = ir > cr ? c.height * s : (c.width * s) / ir;
      ctx.drawImage(img, (c.width - w) / 2, (c.height - h) / 2, w, h);
      if (++f >= 150) { clearInterval(t); rec.stop(); }
    }, 33);
  });
}

document.getElementById("generateBtn").onclick = async () => {
  const prompt = document.getElementById("prompt").value.trim();
  const style = document.getElementById("style").value;
  const ratio = document.getElementById("ratio").value;
  if (!prompt) return alert("Enter a prompt first!");

  const btn = document.getElementById("generateBtn");
  const box = document.getElementById("previewBox");
  const dl = document.getElementById("downloadBtn");
  btn.disabled = true;
  btn.textContent = "⏳ Generating...";
  dl.style.display = "none";
  setStatus("✦", "Generating AI Scene...", "Takes 5-10 seconds...", "PROCESSING");

  try {
    const res = await fetch("/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: prompt + ", " + style })
    });
    if (!res.ok) throw new Error("Server error " + res.status);
    const url = URL.createObjectURL(await res.blob());

    if (mode === "image") {
      box.innerHTML = `<img src="${url}"><div class="status">IMAGE READY</div>`;
      dl.href = url; dl.download = "krish-dara-ai.jpg"; dl.style.display = "block";
    } else {
      setStatus("🎬", "Animating Video...", "Rendering 5-second motion clip...", "RENDERING");
      const img = new Image(); img.src = url;
      await new Promise(r => img.onload = r);
      const vUrl = URL.createObjectURL(await makeVideo(img, ratio));
      box.innerHTML = `<video src="${vUrl}" controls autoplay loop muted playsinline></video><div class="status">VIDEO READY</div>`;
      dl.href = vUrl; dl.download = "krish-dara-video.webm"; dl.style.display = "block";
    }
  } catch (e) {
    setStatus("⚠", "Error", e.message, "FAILED");
  } finally {
    btn.disabled = false;
    btn.textContent = "✦ Generate Now";
  }
};
