// Mirage Vision: screen / webcam / image -> Mirage (in worker.js) -> boxes + description.

const $ = (s) => document.querySelector(s);
const PALETTE = ["#f5b301", "#60a5fa", "#f472b6", "#34d399", "#a78bfa", "#fb7185", "#22d3ee", "#f97316", "#a3e635", "#c084fc"];
const TEXT_COLOR = "#ffcd00";
const MAX_DISPLAY = 1600;

const canvas = $("#canvas");
const ctx = canvas.getContext("2d");

const state = {
  ready: false,
  kind: null,          // "screen" | "webcam" | "image"
  stream: null,
  video: null,
  image: null,         // ImageBitmap for uploads
  facing: "user",
  live: true,
  busy: false,
  result: null,
  elapsed: 0,
  token: 0,            // bumps when the source changes, so stale results are dropped
  lastSpoken: "",
  rafId: 0,
};

// ---------- helpers ----------
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const human = (s) => String(s).replace(/_/g, " ");
const pct = (n) => (typeof n === "number" && Number.isFinite(n) ? `${Math.round(n * 100)}%` : "");
const color = (i) => PALETTE[i % PALETTE.length];
const isVideo = () => state.kind === "screen" || state.kind === "webcam";

let toastTimer = 0;
function toast(msg, error = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast" + (error ? " error" : "");
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), error ? 6000 : 3000);
}

function setStatus(kind, text) {
  $("#status").className = `status ${kind}`;
  $("#status-text").textContent = text;
}

// ---------- engine ----------
const worker = new Worker("worker.js");
const pending = new Map();
let nextId = 1;

worker.onmessage = ({ data: m }) => {
  if (m.type === "progress") {
    if (m.phase === "download") {
      const p = m.total ? m.loaded / m.total : 0;
      $("#progress-fill").style.width = `${Math.round(p * 100)}%`;
      setStatus("loading", `Downloading model… ${(m.loaded / 1048576).toFixed(1)} / ${(m.total / 1048576).toFixed(1)} MB`);
    } else if (m.phase === "cache") setStatus("loading", "Loading model from cache…");
    else if (m.phase === "load") setStatus("loading", "Starting model…");
  } else if (m.type === "ready") {
    state.ready = true;
    $("#progress-fill").style.width = "0";
    setStatus("ready", `Ready (loaded in ${m.load_seconds}s)`);
    kick();
  } else if (m.type === "error") {
    setStatus("error", "Model failed to load");
    toast(m.error, true);
  } else if (m.type === "result") {
    const p = pending.get(m.id);
    pending.delete(m.id);
    if (p) m.error ? p.reject(new Error(m.error)) : p.resolve(m);
  }
};
worker.onerror = (e) => { setStatus("error", "Engine crashed"); toast(e.message || "Engine crashed", true); };

function callEngine(payload) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, payload }, [payload.rgb]);
  });
}

function sourceSize() {
  if (state.image) return [state.image.width, state.image.height];
  if (state.video) return [state.video.videoWidth, state.video.videoHeight];
  return [0, 0];
}

// Grab the current frame, scaled down for speed, as packed RGB.
function grabRgb() {
  const [sw, sh] = sourceSize();
  if (!sw || !sh) return null;
  const max = Number($("#size").value);
  const s = Math.min(1, max / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * s)), h = Math.max(1, Math.round(sh * s));
  const g = new OffscreenCanvas(w, h).getContext("2d", { willReadFrequently: true });
  g.drawImage(state.image || state.video, 0, 0, w, h);
  const rgba = g.getImageData(0, 0, w, h).data;
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) { rgb[j] = rgba[i]; rgb[j + 1] = rgba[i + 1]; rgb[j + 2] = rgba[i + 2]; }
  return { rgb: rgb.buffer, width: w, height: h };
}

function options() {
  const mode = $("#mode").value;
  const sections = mode === "objects" ? ["scene", "objects"] : mode === "text" ? ["text"] : ["scene", "objects", "text"];
  const conf = Number($("#conf").value);
  return { sections, conf, text_conf: conf, max_objects: 24, max_text_lines: 24, nms: true, mask_format: "polygons" };
}

// Run once on the current frame. In live mode, run again as soon as it finishes.
async function analyze() {
  if (!state.ready || state.busy || !state.kind) return;
  const frame = grabRgb();
  if (!frame) { if (isVideo()) setTimeout(kick, 200); return; }
  const token = state.token;
  state.busy = true;
  setStatus("busy", isVideo() && state.live ? "Live: analyzing…" : "Analyzing…");
  try {
    const res = await callEngine({ ...frame, options: options(), language: $("#language").value || null });
    if (token !== state.token) return;
    state.result = res.result || {};
    state.elapsed = res.elapsed_ms;
    state.frameSize = [frame.width, frame.height];
    renderResults();
    if (!isVideo()) draw();
    $("#btn-share").disabled = false;
  } catch (err) {
    toast(err.message, true);
  } finally {
    state.busy = false;
    if (state.ready) setStatus("ready", isVideo() && state.live ? "Live" : "Ready");
    // Keep going even if the source changed mid-run: the new source needs a first frame too.
    if (isVideo() && state.live) requestAnimationFrame(kick);
    else if ((token !== state.token || state.queued) && state.kind === "image") { state.queued = false; kick(); }
  }
}

function kick() { analyze(); }

// ---------- sources ----------
function stopSource() {
  state.token++;
  cancelAnimationFrame(state.rafId);
  state.stream?.getTracks().forEach((t) => t.stop());
  state.stream = null;
  if (state.video) { state.video.srcObject = null; state.video = null; }
  state.image?.close?.();
  state.image = null;
  state.kind = null;
  state.result = null;
  document.querySelectorAll(".src").forEach((b) => b.classList.remove("active"));
  updateControls();
}

function showStage() {
  $("#empty").hidden = !!state.kind;
  canvas.hidden = !state.kind;
}

function updateControls() {
  const video = isVideo();
  $("#btn-live").hidden = !video;
  $("#btn-live").textContent = state.live ? "Pause" : "Go live";
  $("#btn-live").classList.toggle("primary", !state.live);
  $("#btn-flip").hidden = state.kind !== "webcam";
  $("#btn-stop").hidden = !state.kind;
  $("#btn-share").disabled = !state.result;
  if (state.kind) $(`#btn-${state.kind === "image" ? "upload" : state.kind}`).classList.add("active");
  showStage();
  if (!state.kind) {
    $("#summary").textContent = "Results show up here.";
    $("#results").innerHTML = "";
    $("#meta").textContent = "";
  }
}

async function startStream(kind, getStream) {
  let stream;
  try {
    stream = await getStream();
  } catch (err) {
    if (err?.name !== "NotAllowedError" && err?.name !== "AbortError") toast(err.message || String(err), true);
    else toast(kind === "screen" ? "Screen sharing was cancelled" : "Camera permission was denied", true);
    return;
  }
  stopSource();
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  await video.play().catch(() => {});
  state.kind = kind;
  state.stream = stream;
  state.video = video;
  state.live = true;
  stream.getVideoTracks()[0]?.addEventListener("ended", () => { if (state.stream === stream) stopSource(); });
  updateControls();
  loop();
  kick();
}

function startScreen() {
  startStream("screen", () => navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 15 }, audio: false }));
}

function startWebcam() {
  startStream("webcam", () => navigator.mediaDevices.getUserMedia({ video: { facingMode: state.facing, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false }));
}

async function setImage(blob) {
  if (!blob?.type?.startsWith("image/")) return toast("That file is not an image", true);
  let bmp;
  try { bmp = await createImageBitmap(blob); } catch { return toast("Could not read that image", true); }
  stopSource();
  state.kind = "image";
  state.image = bmp;
  updateControls();
  draw();
  kick();
}

// ---------- drawing ----------
// Video sources redraw every frame with the latest boxes on top.
function loop() {
  draw();
  if (isVideo()) state.rafId = requestAnimationFrame(loop);
}

function draw() {
  const src = state.image || state.video;
  const [sw, sh] = sourceSize();
  if (!src || !sw) return;
  const s = Math.min(1, MAX_DISPLAY / Math.max(sw, sh));
  const W = Math.round(sw * s), H = Math.round(sh * s);
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  const mirror = state.kind === "webcam" && state.facing === "user";
  ctx.save();
  if (mirror) { ctx.translate(W, 0); ctx.scale(-1, 1); }
  ctx.drawImage(src, 0, 0, W, H);
  ctx.restore();
  drawOverlay(W, H, mirror);
}

function maskRings(mask) {
  if (!Array.isArray(mask) || !mask.length) return [];
  if (typeof mask[0] === "number") return [mask];
  if (Array.isArray(mask[0]) && typeof mask[0][0] === "number") return mask;
  if (Array.isArray(mask[0])) return mask.flatMap(maskRings);
  return [];
}

let shadeCanvas = null;
function getShade(W, H) {
  if (!shadeCanvas) shadeCanvas = document.createElement("canvas");
  if (shadeCanvas.width !== W || shadeCanvas.height !== H) { shadeCanvas.width = W; shadeCanvas.height = H; }
  return shadeCanvas;
}

function drawOverlay(W, H, mirror) {
  const r = state.result;
  if (!r) return;
  const sx = W / 1000, sy = H / 1000;
  const lw = Math.max(2, Math.round(Math.min(W, H) / 300));
  const font = Math.max(12, Math.round(Math.min(W, H) / 40));
  ctx.font = `600 ${font}px system-ui, sans-serif`;
  const box = (b) => {
    let [x0, y0, x1, y1] = b;
    if (mirror) [x0, x1] = [1000 - x1, 1000 - x0];
    return [x0 * sx, y0 * sy, (x1 - x0) * sx, (y1 - y0) * sy];
  };
  const view = $("#view").value;
  const objs = r.objects || [];

  // Masks: polygon rings of x,y pairs on the same 0-1000 scale as the boxes.
  const maskPath = (o) => {
    const rings = maskRings(o.mask);
    if (!rings.length) return null;
    const path = new Path2D();
    for (const ring of rings) {
      if (ring.length < 6) continue;
      const pt = (k) => [(mirror ? 1000 - ring[k] : ring[k]) * sx, ring[k + 1] * sy];
      path.moveTo(...pt(0));
      for (let k = 2; k + 1 < ring.length; k += 2) path.lineTo(...pt(k));
      path.closePath();
    }
    return path;
  };
  const paths = view === "boxes" ? [] : objs.map(maskPath);

  if (view === "cutout") {
    // Darken everything outside the objects' masks.
    const shade = getShade(W, H);
    const g = shade.getContext("2d");
    g.globalCompositeOperation = "source-over";
    g.clearRect(0, 0, W, H);
    g.fillStyle = "rgba(0,0,0,0.85)";
    g.fillRect(0, 0, W, H);
    g.globalCompositeOperation = "destination-out";
    g.fillStyle = "#000";
    paths.forEach((p) => p && g.fill(p, "nonzero"));
    ctx.drawImage(shade, 0, 0);
  }
  if (view === "masks" || view === "both" || view === "cutout") {
    paths.forEach((p, i) => {
      if (!p) return;
      if (view !== "cutout") {
        ctx.globalAlpha = 0.35;
        ctx.fillStyle = color(i);
        ctx.fill(p, "evenodd");
      }
      ctx.globalAlpha = 0.95;
      ctx.lineWidth = Math.max(1.5, lw / 1.5);
      ctx.strokeStyle = color(i);
      ctx.stroke(p);
      ctx.globalAlpha = 1;
    });
  }

  const label = (text, x, y, c) => {
    const w = ctx.measureText(text).width + 8;
    const top = Math.max(0, y - font - 6);
    ctx.fillStyle = c;
    ctx.fillRect(x, top, w, font + 6);
    ctx.fillStyle = "#000";
    ctx.fillText(text, x + 4, top + font + 1);
  };
  objs.forEach((o, i) => {
    if (!Array.isArray(o.bbox)) return;
    const [x, y, w, h] = box(o.bbox);
    if (view === "boxes" || view === "both") {
      ctx.lineWidth = lw;
      ctx.strokeStyle = color(i);
      ctx.strokeRect(x, y, w, h);
    }
    label(`${o.name} ${pct(o.score)}`, x, y, color(i));
  });
  (r.text || []).forEach((t) => {
    if (!Array.isArray(t.bbox)) return;
    const [x, y, w, h] = box(t.bbox);
    ctx.lineWidth = Math.max(1, lw - 1);
    ctx.setLineDash([6, 4]);
    ctx.strokeStyle = TEXT_COLOR;
    ctx.strokeRect(x, y, w, h);
    ctx.setLineDash([]);
  });
}

// ---------- results ----------
function attrText(o) {
  const d = o.description ?? o.attributes;
  if (!d) return "";
  if (typeof d === "string") return d;
  if (typeof d === "object") return Object.entries(d).filter(([, v]) => v != null && v !== "-" && v !== "").map(([k, v]) => `${human(k)}: ${Array.isArray(v) ? v.join(", ") : v}`).join(" · ");
  return "";
}

function sceneText(scene) {
  if (!scene) return "";
  if (typeof scene === "string") return scene;
  return Object.entries(scene).filter(([, v]) => v != null && v !== "-" && v !== "").map(([k, v]) => `${human(k)}: ${Array.isArray(v) ? v.join(", ") : v}`).join(". ");
}

function summarize(r) {
  const parts = [];
  const scene = r.scene && typeof r.scene === "object" ? r.scene : null;
  const setting = scene?.setting || scene?.place || scene?.location;
  if (setting) parts.push(`${String(setting).replace(/^./, (c) => c.toUpperCase())}.`);
  else if (typeof r.scene === "string") parts.push(r.scene);
  const names = [...new Set((r.objects || []).map((o) => o.name))];
  if (names.length) parts.push(`I see ${names.slice(0, 8).join(", ")}${names.length > 8 ? " and more" : ""}.`);
  const text = (r.text || []).map((t) => t.string ?? t.text).filter(Boolean);
  if (text.length) parts.push(`Text: "${text.slice(0, 4).join(" / ")}"${text.length > 4 ? "…" : ""}`);
  return parts.join(" ") || "Nothing confident found. Try a clearer view, the Detailed setting, or a lower minimum confidence.";
}

function renderResults() {
  const r = state.result;
  if (!r) return;
  const summary = summarize(r);
  $("#summary").textContent = summary;
  const html = [];
  if (r.scene && Object.keys(r.scene).length) {
    if (typeof r.scene === "string") html.push(`<h3>Scene</h3><p>${esc(r.scene)}</p>`);
    else html.push(`<h3>Scene</h3><div class="kv">${Object.entries(r.scene).map(([k, v]) => `<b>${esc(human(k))}</b><span>${esc(Array.isArray(v) ? v.join(", ") : v)}</span>`).join("")}</div>`);
  }
  const mode = $("#mode").value;
  if (mode !== "text") {
    const objs = r.objects || [];
    html.push(`<h3>Objects (${objs.length})</h3>`);
    html.push(objs.length ? `<ul class="list">${objs.map((o, i) => `<li><span class="sw" style="background:${color(i)}"></span><span class="name">${esc(o.name)}<span class="attr">${esc(attrText(o))}</span></span><span class="score">${pct(o.score)}</span></li>`).join("")}</ul>` : `<p class="none">None found</p>`);
  }
  if (mode !== "objects") {
    const text = r.text || [];
    html.push(`<h3>Text (${text.length})</h3>`);
    html.push(text.length ? `<ul class="list text">${text.map((t) => `<li><span class="name">${esc(t.string ?? t.text)}</span><span class="score">${pct(t.score)}</span></li>`).join("")}</ul>` : `<p class="none">None found</p>`);
  }
  $("#results").innerHTML = html.join("");
  const [w, h] = state.frameSize || [0, 0];
  $("#meta").textContent = `${(state.elapsed / 1000).toFixed(2)}s on a ${w}×${h} frame · on your device`;
  speak(summary);
}

function speak(text) {
  if (!$("#speak").checked || !("speechSynthesis" in window)) return;
  if (text === state.lastSpoken || speechSynthesis.speaking) return;
  state.lastSpoken = text;
  const u = new SpeechSynthesisUtterance(text);
  const lang = $("#language").value;
  if (lang) u.lang = lang;
  speechSynthesis.speak(u);
}

// ---------- share ----------
async function share() {
  if (!state.result) return;
  draw();
  const text = `Mirage Vision saw: ${summarize(state.result)}`;
  const url = location.href.split("#")[0];
  const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.9));
  const file = blob && new File([blob], "mirage-vision.jpg", { type: "image/jpeg" });
  try {
    if (file && navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: "Mirage Vision", text: `${text}\n${url}` });
      return;
    }
    if (navigator.share) {
      await navigator.share({ title: "Mirage Vision", text, url });
      return;
    }
  } catch (err) {
    if (err?.name === "AbortError") return;
  }
  // No share sheet (most desktop browsers): download the snapshot and copy the text.
  if (blob) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "mirage-vision.jpg";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  try { await navigator.clipboard.writeText(`${text}\n${url}`); toast("Snapshot downloaded, description and link copied"); }
  catch { toast("Snapshot downloaded"); }
}

// ---------- wiring ----------
const media = navigator.mediaDevices;
if (!media?.getDisplayMedia) {
  $("#btn-screen").disabled = true;
  $("#btn-screen").title = "This browser can't share the screen (phones usually can't). Use a desktop browser.";
}
if (!media?.getUserMedia) {
  $("#btn-webcam").disabled = true;
  $("#btn-webcam").title = "This browser can't use a camera here";
}

$("#btn-screen").addEventListener("click", startScreen);
$("#btn-webcam").addEventListener("click", startWebcam);
$("#btn-upload").addEventListener("click", () => $("#file").click());
$("#file").addEventListener("change", (e) => { const f = e.target.files[0]; if (f) setImage(f); e.target.value = ""; });
$("#btn-stop").addEventListener("click", stopSource);
$("#btn-share").addEventListener("click", share);
$("#btn-flip").addEventListener("click", () => { state.facing = state.facing === "user" ? "environment" : "user"; startWebcam(); });
$("#btn-live").addEventListener("click", () => {
  state.live = !state.live;
  updateControls();
  if (state.live) kick();
  else if (state.ready && !state.busy) setStatus("ready", "Paused");
});
$("#speak").addEventListener("change", () => { state.lastSpoken = ""; if (!$("#speak").checked) speechSynthesis?.cancel(); else if (state.result) speak(summarize(state.result)); });

// Re-run on the same image when settings change (live sources pick them up on the next frame).
const rerun = () => { if (state.kind !== "image") return; if (state.busy) state.queued = true; else kick(); };
$("#view").addEventListener("change", () => { if (state.kind === "image") draw(); try { localStorage.setItem("mirage-view", $("#view").value); } catch {} });
try { const v = localStorage.getItem("mirage-view"); if (v && $(`#view option[value="${v}"]`)) $("#view").value = v; } catch {}
["mode", "size", "language"].forEach((id) => $(`#${id}`).addEventListener("change", rerun));
$("#conf").addEventListener("input", () => ($("#conf-out").textContent = Number($("#conf").value).toFixed(2)));
$("#conf").addEventListener("change", rerun);

const stage = $("#stage");
let dragDepth = 0;
stage.addEventListener("dragenter", (e) => { e.preventDefault(); dragDepth++; $("#drop").hidden = false; });
stage.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; $("#drop").hidden = true; } });
stage.addEventListener("dragover", (e) => e.preventDefault());
stage.addEventListener("drop", (e) => { e.preventDefault(); dragDepth = 0; $("#drop").hidden = true; const f = e.dataTransfer.files[0]; if (f) setImage(f); });
window.addEventListener("paste", (e) => {
  const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith("image/"));
  if (item) setImage(item.getAsFile());
});
