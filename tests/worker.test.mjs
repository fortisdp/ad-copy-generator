// Локальные тесты воркера: KV и Claude API подменены заглушками. Запуск: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import worker, { _internal } from "../worker/worker.js";

class MemoryKV {
  constructor() { this.m = new Map(); }
  async get(k, type) { const v = this.m.get(k); if (v === undefined) return null; return type === "json" ? JSON.parse(v.value) : v.value; }
  async put(k, value, opts = {}) { this.m.set(k, { value, metadata: opts.metadata }); }
  async delete(k) { this.m.delete(k); }
  async list({ prefix }) { return { keys: [...this.m.entries()].filter(([k]) => k.startsWith(prefix)).map(([name, v]) => ({ name, metadata: v.metadata })), list_complete: true }; }
}

const ORIGIN = "https://fortisdp.github.io";
const env = () => ({ ANTHROPIC_API_KEY: "test-key", APP_PASSWORD: "secret", ALLOWED_ORIGIN: ORIGIN, PROFILES: new MemoryKV() });
const req = (path, { method = "GET", body, password = "secret", origin = ORIGIN } = {}) =>
  new Request(`https://w.example${path}`, { method, headers: { origin, "x-app-password": password, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });

let lastClaudeBody = null;
let claudeReply = null;
globalThis.fetch = async (url, init) => {
  assert.equal(url, "https://api.anthropic.com/v1/messages");
  assert.equal(init.headers["x-api-key"], "test-key");
  lastClaudeBody = JSON.parse(init.body);
  const r = typeof claudeReply === "function" ? claudeReply(lastClaudeBody) : claudeReply;
  return new Response(JSON.stringify(r.body), { status: r.status || 200 });
};

const IMG = { media_type: "image/jpeg", data: "AAAA" };

test("отбивает чужой сайт и неверный пароль", async () => {
  const e = env();
  assert.equal((await worker.fetch(req("/ping", { origin: "https://evil.com" }), e)).status, 403);
  assert.equal((await worker.fetch(req("/ping", { password: "nope" }), e)).status, 401);
  const ok = await worker.fetch(req("/ping"), e);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("access-control-allow-origin"), ORIGIN);
});

test("импорт, список, правка и экспорт профилей", async () => {
  const e = env();
  const imp = await worker.fetch(req("/import", { method: "POST", body: { brand_notes: "Бренд X", profiles: [{ id: "a", name: "Продукт А", usp: ["раз", "два"], liked: [{ primary_text: "хит", lang: "ru" }] }, { name: "Продукт Б" }] } }), e);
  assert.deepEqual(await imp.json(), { ok: true, imported: 2 });
  const list = await (await worker.fetch(req("/profiles"), e)).json();
  assert.equal(list.profiles.length, 2);
  const upd = await (await worker.fetch(req("/profiles/a", { method: "PUT", body: { tone: "дерзкий" } }), e)).json();
  assert.equal(upd.tone, "дерзкий");
  assert.deepEqual(upd.usp, ["раз", "два"]);
  const exp = await (await worker.fetch(req("/export"), e)).json();
  assert.equal(exp.brand_notes, "Бренд X");
  assert.equal(exp.profiles.length, 2);
});

test("генерация: промпт содержит профиль, примеры, картинку и схему", async () => {
  const e = env();
  await worker.fetch(req("/import", { method: "POST", body: { brand_notes: "Фирменный 💚", profiles: [{ id: "cof", name: "Кофе", usp: ["20% скидка"], liked: [{ primary_text: "☕ −20%!", lang: "ky", metric: "CTR 2%" }], rejected: [{ primary_text: "скучно", reason: "нет цифры" }] }] } }), e);
  claudeReply = { body: { model: "claude-opus-5-5", stop_reason: "end_turn", content: [{ type: "thinking", thinking: "" }, { type: "text", text: JSON.stringify({ creative_read: "Баннер кофейни", variants: [{ lang: "ru", angle: "цифра", primary_text: "20% скидка", headline: "Кофе", description: "онлайн", cta: "Подробнее", why: "цифра цепляет" }] }) }], usage: { input_tokens: 10, output_tokens: 5 } } };
  const res = await worker.fetch(req("/generate", { method: "POST", body: { profileId: "cof", platform: "meta_feed", language: "both", count: 3, comment: "акция до пятницы", image: IMG } }), e);
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.variants[0].platform, "meta_feed");
  assert.equal(out.creative_read, "Баннер кофейни");
  const b = lastClaudeBody;
  assert.equal(b.model, "claude-opus-5-5");
  assert.equal(b.output_config.effort, "low");
  assert.equal(b.output_config.format.type, "json_schema");
  assert.equal(b.fallbacks, "default");
  const [profileText, image, task] = b.messages[0].content;
  assert.match(profileText.text, /Фирменный 💚/);
  assert.match(profileText.text, /20% скидка/);
  assert.match(profileText.text, /CTR 2%/);
  assert.match(profileText.text, /нет цифры/);
  assert.equal(image.type, "image");
  assert.equal(image.source.media_type, "image/jpeg");
  assert.match(task.text, /чередуй русский/);
  assert.match(task.text, /акция до пятницы/);
});

test("если fallbacks не принят — повтор без них", async () => {
  const e = env();
  let calls = 0;
  claudeReply = (body) => {
    calls++;
    if (body.fallbacks) return { status: 400, body: { error: { message: "fallbacks: not supported" } } };
    return { body: { stop_reason: "end_turn", content: [{ type: "text", text: '{"creative_read":"x","variants":[]}' }] } };
  };
  const res = await worker.fetch(req("/generate", { method: "POST", body: { platform: "google_search", image: IMG } }), e);
  assert.equal(res.status, 200);
  assert.equal(calls, 2);
});

test("отказ модели и ошибки валидации", async () => {
  const e = env();
  claudeReply = { body: { stop_reason: "refusal", content: [] } };
  assert.equal((await worker.fetch(req("/generate", { method: "POST", body: { platform: "meta_feed", image: IMG } }), e)).status, 422);
  assert.equal((await worker.fetch(req("/generate", { method: "POST", body: { platform: "tiktok", image: IMG } }), e)).status, 400);
  assert.equal((await worker.fetch(req("/generate", { method: "POST", body: { platform: "meta_feed", image: { media_type: "text/html", data: "x" } } }), e)).status, 400);
});

test("лайк и дизлайк пополняют профиль", async () => {
  const e = env();
  await worker.fetch(req("/profiles", { method: "POST", body: { id: "p", name: "П" } }), e);
  await worker.fetch(req("/feedback", { method: "POST", body: { profileId: "p", type: "like", variant: { primary_text: "мой текст", lang: "ru", why: "x" } } }), e);
  await worker.fetch(req("/feedback", { method: "POST", body: { profileId: "p", type: "dislike", variant: { primary_text: "плохой" }, reason: "агрессивно" } }), e);
  const p = await (await worker.fetch(req("/profiles/p"), e)).json();
  assert.equal(p.liked[0].primary_text, "мой текст");
  assert.equal(p.liked[0].why, undefined);
  assert.equal(p.rejected[0].reason, "агрессивно");
});

test("схемы ответа валидны для всех площадок", () => {
  for (const k of Object.keys(_internal.PLATFORMS)) {
    const s = _internal.responseSchema(k);
    const item = s.properties.variants.items;
    assert.deepEqual(new Set(item.required), new Set(Object.keys(item.properties)));
    assert.equal(item.additionalProperties, false);
  }
});

test("карусель: несколько слайдов, карточки выравниваются по числу слайдов", async () => {
  const e = env();
  const slides = Array.from({ length: 4 }, () => IMG);
  claudeReply = { body: { model: "claude-opus-5-5", stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ creative_read: "4 слайда", variants: [
    { lang: "ru", angle: "история", primary_text: "Листай →", cards: [{ headline: "1", description: "a" }, { headline: "2", description: "b" }, { headline: "3", description: "c" }, { headline: "4", description: "d" }, { headline: "лишняя", description: "x" }], cta: "Подробнее", why: "w" },
    { lang: "ru", angle: "выгода", primary_text: "Коротко", cards: [{ headline: "1", description: "a" }], cta: "Подробнее", why: "w" },
  ] }) }], usage: {} } };
  const res = await worker.fetch(req("/generate", { method: "POST", body: { platform: "meta_carousel", language: "ru", count: 2, images: slides } }), e);
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.variants[0].cards.length, 4);
  assert.equal(out.variants[1].cards.length, 4);
  const content = lastClaudeBody.messages[0].content;
  assert.equal(content.filter((b) => b.type === "image").length, 4);
  assert.ok(content.some((b) => b.type === "text" && b.text === "Слайд 3:"));
  assert.match(content.at(-1).text, /Слайдов в карусели: 4/);
  const tooMany = await worker.fetch(req("/generate", { method: "POST", body: { platform: "meta_carousel", images: Array.from({ length: 11 }, () => IMG) } }), e);
  assert.equal(tooMany.status, 400);
});
