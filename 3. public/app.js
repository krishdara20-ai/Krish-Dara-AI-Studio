let mode = "text-to-video";
let slides = [
  { script_text: "Welcome to Krish Dara AI Studio. Let's explore India's most sacred places.", background_color: "#142b4b" }
];

// Tab Switching
document.querySelectorAll("#mainNav button").forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll("#mainNav button").forEach(b => b.classList.remove("active"));
    document.querySelectorAll(".view").forEach(v => v.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById("view-" + btn.dataset.view).classList.add("active");
    if (btn.dataset.view === "profile") loadGallery();
  };
});

// Mode Switching
document.querySelectorAll(".mode").forEach(b => {
  b.onclick = () => {
    document.querySelectorAll(".mode").forEach(x => x.classList.remove("selected"));
    b.classList.add("selected");
    mode = b.dataset.mode;
  };
});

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

// NightCafe Generate + Save to D1
document.getElementById("generateBtn").onclick = async () => {
  const prompt = document.getElementById("prompt").value.trim();
  if (!prompt) return alert("Enter a prompt first!");
  const btn = document.getElementById("generateBtn");
  const box = document.getElementById("previewBox");
  const dl = document.getElementById("downloadBtn");
  btn.disabled = true; btn.textContent = "⏳ Generating & Saving..."; dl.style.display = "none";
  box.innerHTML = `<h3>Generating AI Scene...</h3><p>Saving to krish_dara-db...</p><div class="status">PROCESSING</div>`;

  try {
    const res = await fetch("/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt,
        negative_prompt: document.getElementById("negPrompt").value,
        seed: document.getElementById("seedInput").value,
        media_type: mode,
        is_published: document.getElementById("isPublished").value === "1"
      })
    });
    if (!res.ok) throw new Error("Server error " + res.status);
    const seedUsed = res.headers.get("X-Creation-Seed");
    const url = URL.createObjectURL(await res.blob());

    if (mode === "image") {
      box.innerHTML = `<img src="${url}"><div class="status">SAVED TO D1 · SEED: ${seedUsed}</div>`;
      dl.href = url; dl.download = "krish-dara-ai.jpg"; dl.style.display = "block";
    } else {
      box.innerHTML = `<h3>Animating 5s Motion Video...</h3><div class="status">RENDERING</div>`;
      const img = new Image(); img.src = url;
      await new Promise(r => img.onload = r);
      const vUrl = URL.createObjectURL(await makeVideo(img, document.getElementById("ratio").value));
      box.innerHTML = `<video src="${vUrl}" controls autoplay loop muted playsinline></video><div class="status">VIDEO SAVED · SEED: ${seedUsed}</div>`;
      dl.href = vUrl; dl.download = "krish-dara-video.webm"; dl.style.display = "block";
    }
  } catch (e) {
    box.innerHTML = `<h3>Error</h3><p>${e.message}</p>`;
  } finally {
    btn.disabled = false; btn.textContent = "✦ Generate & Save to Gallery";
  }
};

// Synthesia Slide Functions
function renderSlides() {
  const list = document.getElementById("sceneList");
  list.innerHTML = slides.map((s, i) => `
    <div class="scene-item">
      <span><b>Slide ${i + 1}:</b> ${s.script_text}</span>
      <button type="button" class="btn secondary" onclick="slides.splice(${i},1);renderSlides()">✕</button>
    </div>`).join("");
}
renderSlides();

document.getElementById("addSceneBtn").onclick = () => {
  const txt = document.getElementById("newSceneText").value.trim();
  if (!txt) return;
  slides.push({ script_text: txt, background_color: "#142b4b" });
  document.getElementById("newSceneText").value = "";
  renderSlides();
};

document.getElementById("translateBtn").onclick = async () => {
  const lang = document.getElementById("targetLang").value;
  document.getElementById("videoSaveStatus").textContent = "Translating slides to " + lang + "...";
  for (let s of slides) {
    const res = await fetch("/api/translate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: s.script_text, language: lang })
    });
    const data = await res.json();
    if (data.translated) s.script_text = data.translated;
  }
  renderSlides();
  document.getElementById("videoSaveStatus").textContent = "Translated to " + lang + "!";
};

document.getElementById("saveVideoBtn").onclick = async () => {
  const res = await fetch("/api/videos", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: document.getElementById("videoTitle").value, scenes: slides })
  });
  const data = await res.json();
  document.getElementById("videoSaveStatus").textContent = `Saved to D1! Share Token: ${data.shareToken}`;
};

document.getElementById("playSlidesBtn").onclick = () => {
  const preview = document.getElementById("slidePreview");
  let idx = 0;
  function next() {
    if (idx >= slides.length) return;
    preview.innerHTML = `<div style="font-size:42px">🧑‍💼</div><h3>Slide ${idx + 1} of ${slides.length}</h3><p>${slides[idx].script_text}</p>`;
    const u = new SpeechSynthesisUtterance(slides[idx].script_text);
    u.onend = () => { idx++; next(); };
    speechSynthesis.speak(u);
  }
  next();
};

// Load @KrishDara Gallery
async function loadGallery() {
  const res = await fetch("/api/gallery");
  const data = await res.json();
  if (data.user) {
    document.getElementById("profStats").textContent =
      `Creations: ${data.user.creations_count} · Followers: ${data.user.followers_count} · Total Likes: ${data.user.total_likes_received}`;
  }
  document.getElementById("galleryGrid").innerHTML = (data.items || []).map(item => `
    <div class="g-card">
      <img src="${item.asset_url}">
      <div class="g-meta"><b>${item.prompt.slice(0, 45)}...</b><br>Seed: ${item.seed} · ❤️ ${item.likes_count}</div>
      <button class="btn secondary full" onclick="likeItem('${item.id}')">❤️ Like</button>
    </div>`).join("");
}
window.likeItem = async (id) => {
  await fetch("/api/like", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ creation_id: id }) });
  loadGallery();
};
document.getElementById("refreshGalleryBtn").onclick = loadGallery;
