// KLM server: static files + a thin /api/ask that lets Claude answer for every lane (for now).
// Needs ANTHROPIC_API_KEY. Without it the page shows "Offline" and every ask returns an error.
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3240;
const MODEL = process.env.KLM_MODEL || "claude-opus-5-5";
const LIVE = !!process.env.ANTHROPIC_API_KEY;
const LANES = ["gemini", "chatgpt", "claude", "grok", "qwen"]; // each gets its own backend later
const SYSTEM = "You are answering one question from a member of the public. Reply as you naturally would, in plain text with no markdown, in at most 80 words.";
const FALLBACK_OK = ["claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-fable-5-1"];

let sdk, client;
async function askClaude(prompt) {
  if (!client) { sdk = (await import("@anthropic-ai/sdk")).default; client = new sdk(); }
  const req = { model: MODEL, max_tokens: 2000, system: SYSTEM, output_config: { effort: "low" }, messages: [{ role: "user", content: prompt }] };
  const res = FALLBACK_OK.includes(MODEL)
    ? await client.beta.messages.create({ ...req, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" })
    : await client.messages.create(req);
  if (res.stop_reason === "refusal") return "I can't help with that.";
  return res.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
}

// small per-IP limit so a public page can't run up the bill
const seen = new Map();
function limited(ip) {
  const now = Date.now(), list = (seen.get(ip) || []).filter((t) => now - t < 600000);
  list.push(now); seen.set(ip, list);
  return list.length > 60;
}

const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png" };
const PUBLIC = new Set(["/index.html", "/style.css", "/klm.js", "/config.js", "/logo.png", "/favicon.png", "/apple-touch-icon.png", "/og.png"]);
const json = (res, code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };

http.createServer(async (req, res) => {
  const p = decodeURIComponent(req.url.split("?")[0]);

  if (p === "/api/status") return json(res, 200, { live: LIVE });

  if (p === "/api/ask" && req.method === "POST") {
    if (!LIVE) return json(res, 503, { error: "No model connected yet." });
    const ip = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress;
    if (limited(ip)) return json(res, 429, { error: "Slow down. She's still writing the last review." });
    let body = "";
    for await (const chunk of req) { body += chunk; if (body.length > 4000) return json(res, 413, { error: "Too long." }); }
    let data; try { data = JSON.parse(body); } catch { return json(res, 400, { error: "Bad request." }); }
    const prompt = typeof data.prompt === "string" ? data.prompt.trim().slice(0, 300) : "";
    if (!prompt || !LANES.includes(data.model)) return json(res, 400, { error: "Bad request." });
    try {
      return json(res, 200, { text: await askClaude(prompt) });
    } catch (err) {
      console.error("ask failed:", err.status || "", err.message);
      if (sdk && err instanceof sdk.RateLimitError) return json(res, 429, { error: "The model is busy. Try again in a moment." });
      return json(res, 502, { error: "The model didn't answer. Try again." });
    }
  }

  const file = p === "/" ? "/index.html" : p;
  if (!PUBLIC.has(file)) { res.writeHead(404, { "Content-Type": "text/plain" }); return res.end("Not found"); }
  fs.readFile(path.join(__dirname, file), (err, buf) => {
    if (err) { res.writeHead(500); return res.end("error"); }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)], "Cache-Control": "no-cache" });
    res.end(buf);
  });
}).listen(PORT, () => console.log(`KLM on http://localhost:${PORT} (${LIVE ? "live: " + MODEL : "offline: no ANTHROPIC_API_KEY"})`));
