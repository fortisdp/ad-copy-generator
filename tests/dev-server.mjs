// Локальный стенд: статика на :8080 и воркер на :8787 с KV в памяти и фейковым Claude.
// Запуск: node tests/dev-server.mjs   (настоящий ключ не нужен)
import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import worker from "../worker/worker.js";

const ROOT = new URL("..", import.meta.url).pathname;
const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".png": "image/png", ".webmanifest": "application/manifest+json", ".json": "application/json" };

class MemoryKV {
  constructor() { this.m = new Map(); }
  async get(k, t) { const v = this.m.get(k); return v === undefined ? null : t === "json" ? JSON.parse(v.value) : v.value; }
  async put(k, value, o = {}) { this.m.set(k, { value, metadata: o.metadata }); }
  async delete(k) { this.m.delete(k); }
  async list({ prefix }) { return { keys: [...this.m].filter(([k]) => k.startsWith(prefix)).map(([name, v]) => ({ name, metadata: v.metadata })), list_complete: true }; }
}
const env = { ANTHROPIC_API_KEY: "fake", APP_PASSWORD: "demo", ALLOWED_ORIGIN: "http://localhost:8080", PROFILES: new MemoryKV() };

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith("https://api.anthropic.com")) return realFetch(url, init);
  const body = JSON.parse(init.body);
  const schema = body.output_config.format.schema.properties.variants.items.properties;
  const task = body.messages[0].content.at(-1).text;
  const n = Number(task.match(/Количество вариантов: (\d+)/)[1]);
  const both = task.includes("чередуй");
  const variants = Array.from({ length: n }, (_, i) => {
    const v = { lang: both ? (i % 2 ? "ky" : "ru") : task.includes("кыргызский") ? "ky" : "ru", angle: ["цифра", "вопрос", "соцдоказательство", "выгода"][i % 4], why: "Цифра в первой строке цепляет взгляд в ленте." };
    for (const k of Object.keys(schema)) if (!(k in v)) v[k] = k === "cards" ? Array.from({ length: Number((task.match(/Слайдов в карусели: (\d+)/) || [0, 1])[1]) }, (_, j) => ({ headline: `Слайд ${j + 1}: −20% на кофе`, description: "Только в приложении" })) : schema[k].type === "array" ? Array.from({ length: k === "headlines" ? 10 : 4 }, (_, j) => `Вариант ${j + 1}: скидка 20% онлайн`) : k === "cta" ? "Подробнее" : `☕ Скидка 20% на первый заказ\n\nЗакажите кофе в приложении за минуту. Без очередей.`;
    return v;
  });
  await new Promise((r) => setTimeout(r, 900));
  return new Response(JSON.stringify({ model: "claude-opus-5-5", stop_reason: "end_turn", content: [{ type: "thinking", thinking: "" }, { type: "text", text: JSON.stringify({ creative_read: "Баннер кофейни: «−20% на первый заказ», телефон с приложением.", variants }) }], usage: { input_tokens: 5230, output_tokens: 1180 } }), { status: 200 });
};

http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const r = await worker.fetch(new Request(`http://localhost:8787${req.url}`, { method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined }), env);
  res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
}).listen(8787);

http.createServer(async (req, res) => {
  const p = normalize(join(ROOT, decodeURIComponent(new URL(req.url, "http://x").pathname)));
  if (!p.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  try { const f = p.endsWith("/") ? join(p, "index.html") : p; res.writeHead(200, { "content-type": TYPES[extname(f)] || "application/octet-stream" }); res.end(await readFile(f)); }
  catch { res.writeHead(404); res.end("not found"); }
}).listen(8080, () => console.log("static :8080, worker :8787 (пароль demo)"));
