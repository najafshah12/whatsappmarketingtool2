// Live QR viewer for the WhatsApp bridge (local only).
//
//   node scripts\qr-live.mjs
//   then open http://127.0.0.1:4340
//
// It polls the bridge every 2 seconds and shows the current QR, so the code on
// screen is always the one WhatsApp is expecting. The API key stays on this
// machine; the page only receives the image data URL.
import { createServer } from "node:http";

const BRIDGE = (process.env.WA_BRIDGE_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
const KEY = (process.env.WA_BRIDGE_API_KEY || "CHANGE_THIS_TO_YOUR_SECRET_KEY_786").trim();
const PORT = Number(process.env.QR_PORT || 4340);

async function bridge(path) {
  const res = await fetch(`${BRIDGE}${path}`, { headers: { "x-api-key": KEY } });
  if (!res.ok) throw new Error(`bridge ${res.status}`);
  return res.json();
}

const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>WhatsApp QR — live</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; font-family:"Segoe UI",Arial,sans-serif; background:#0b2f3a; color:#e8f6f7;
         display:flex; min-height:100vh; align-items:center; justify-content:center; }
  .card { background:#0f3b47; border:1px solid #1d5b68; border-radius:18px; padding:26px;
          width:min(92vw,520px); text-align:center; box-shadow:0 24px 60px rgba(0,0,0,.35); }
  h1 { font-size:19px; margin:0 0 4px; letter-spacing:.2px; }
  p { margin:0 0 16px; color:#9fc9ce; font-size:13px; }
  .sessions { display:flex; gap:8px; justify-content:center; flex-wrap:wrap; margin-bottom:16px; }
  button { background:#123f4a; color:#cfeef1; border:1px solid #236472; border-radius:999px;
           padding:7px 14px; font-size:12.5px; cursor:pointer; }
  button.active { background:#15919b; border-color:#15919b; color:#04212a; font-weight:700; }
  .qrbox { background:#fff; border-radius:12px; padding:12px; display:inline-block; min-width:280px; min-height:280px;
           display:flex; align-items:center; justify-content:center; }
  .qrbox img { width:280px; height:280px; display:block; }
  .msg { margin-top:14px; font-size:13px; color:#9fc9ce; min-height:20px; }
  .ok { color:#5fe0a8; }
  .warn { color:#ffcf87; }
  .bar { height:4px; background:#123f4a; border-radius:4px; overflow:hidden; margin-top:14px; }
  .bar > i { display:block; height:100%; width:0; background:#35c1c4; transition:width .2s linear; }
  small { color:#6f9aa1; }
</style></head>
<body><div class="card">
  <h1>WhatsApp QR — live</h1>
  <p>Phone: WhatsApp → Linked devices → Link a device</p>
  <div class="sessions" id="sessions"></div>
  <div class="qrbox" id="qrbox"><span style="color:#123f4a">QR load ho raha hai…</span></div>
  <div class="msg" id="msg"></div>
  <div class="bar"><i id="progress"></i></div>
  <small>Sessions: <span id="summary">—</span></small>
</div>
<script>
  const sessionsEl = document.getElementById("sessions");
  const qrbox = document.getElementById("qrbox");
  const msg = document.getElementById("msg");
  const progress = document.getElementById("progress");
  const summary = document.getElementById("summary");
  let current = "";
  let issuedAt = 0;

  async function loadSessions() {
    try {
      const r = await fetch("/api/sessions").then(r => r.json());
      summary.textContent = (r.accounts || []).map(a => a.sessionId + "=" + a.status).join("  ·  ") || "none";
      const accounts = (r.accounts || []).map(a => a.sessionId);
      if (!current) current = accounts.includes("account3") ? "account3" : (accounts[0] || "");
      sessionsEl.innerHTML = accounts.map(id =>
        '<button data-id="' + id + '" class="' + (id === current ? "active" : "") + '">' + id + "</button>"
      ).join("");
      sessionsEl.querySelectorAll("button").forEach(b => b.onclick = () => { current = b.dataset.id; refresh(); loadSessions(); });
    } catch (e) { msg.textContent = "Bridge se connect nahi ho raha: " + e.message; }
  }

  async function refresh() {
    if (!current) return;
    try {
      const q = await fetch("/api/qr?session=" + encodeURIComponent(current)).then(r => r.json());
      if (q.status === "connected") {
        msg.innerHTML = '<span class="ok">✅ Connected!</span>';
        qrbox.innerHTML = '<span style="color:#0b2f3a;font-weight:700;font-size:16px">Number linked</span>';
        progress.style.width = "100%";
      } else if (q.qr) {
        let img = qrbox.querySelector("img");
        if (!img) { qrbox.innerHTML = ""; img = document.createElement("img"); qrbox.appendChild(img); }
        if (img.src !== q.qr) { img.src = q.qr; issuedAt = Date.now(); }
        const age = q.qrAgeMs == null ? 0 : q.qrAgeMs;
        const left = Math.max(0, Math.round((20000 - age) / 1000));
        msg.innerHTML = left > 0
          ? 'Scan karein — <span class="ok">code fresh hai</span>'
          : '<span class="warn">Naya code aa raha hai…</span>';
        progress.style.width = Math.min(100, (age / 20000) * 100) + "%";
      } else {
        msg.textContent = "Status: " + q.status + " — QR ban raha hai…";
        progress.style.width = "0%";
      }
    } catch (e) { msg.textContent = "Error: " + e.message; }
  }

  loadSessions();
  refresh();
  setInterval(refresh, 2000);
  setInterval(loadSessions, 15000);
</script>
</body></html>`;

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  try {
    if (url.pathname === "/api/sessions") {
      const data = await bridge("/sessions/status");
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
      return;
    }
    if (url.pathname === "/api/qr") {
      const session = (url.searchParams.get("session") || "").replace(/[^a-zA-Z0-9_-]/g, "");
      if (!session) {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "session required" }));
        return;
      }
      const data = await bridge(`/session/qr/${session}`);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
  } catch (error) {
    res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: error.message }));
  }
});

server.listen(PORT, "127.0.0.1", () => console.log(`QR viewer: http://127.0.0.1:${PORT}`));

// Do not leave a stray server behind if nobody uses it.
setTimeout(() => process.exit(0), 60 * 60 * 1000);
