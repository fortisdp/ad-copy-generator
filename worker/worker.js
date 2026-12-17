/**
 * CopyLab — Cloudflare Worker (прокси между PWA и Claude API).
 *
 * Что делает:
 *   1. Проверяет пароль приложения (секрет APP_PASSWORD) и источник запроса (ALLOWED_ORIGIN).
 *   2. Хранит «память» — профили продуктов — в Workers KV (привязка PROFILES).
 *   3. Собирает промпт: правила + профиль + лучшие примеры + картинка, и вызывает Claude API
 *      с секретным ключом ANTHROPIC_API_KEY. Ключ никогда не уходит в браузер.
 *
 * Почему raw fetch, а не SDK: воркер деплоится вставкой одного файла в редактор Cloudflare,
 * без сборщика и npm. Формат запроса — официальный Messages API.
 *
 * Переменные окружения:
 *   ANTHROPIC_API_KEY  (секрет)   ключ Claude API
 *   APP_PASSWORD       (секрет)   пароль входа в приложение
 *   ALLOWED_ORIGIN     (текст)    https://fortisdp.github.io (можно несколько через запятую)
 *   MODEL              (текст)    по умолчанию claude-opus-5-5
 *   EFFORT             (текст)    low | medium | high, по умолчанию low
 *   PROFILES           (KV)       хранилище профилей
 */

const API_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2026-10-21";
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const MAX_IMAGE_B64 = 7_000_000; // ~5 МБ одна картинка
const MAX_TOTAL_B64 = 24_000_000; // все картинки запроса вместе (лимит Claude API — 32 МБ на запрос)
const MAX_IMAGES = 10; // карусель Meta — до 10 карточек
const MAX_LIKED = 30;
const MAX_REJECTED = 10;
const EXAMPLES_IN_PROMPT = 8;

// ---------- Площадки: как писать и какую форму ответа просить ----------

const S = (description) => ({ type: "string", description });
const ARR = (description) => ({ type: "array", items: { type: "string" }, description });

const PLATFORMS = {
  meta_feed: {
    label: "Meta: лента и поиск (Facebook, Instagram)",
    guide:
      "Объявление в ленте Facebook/Instagram (тот же текст показывается в поиске Facebook). " +
      "primary_text — основной текст: первые ~125 символов решают всё, дальше Meta прячет текст под «Ещё». " +
      "Первая строка — крючок (выгода, вопрос, цифра). Дальше 1–3 коротких абзаца или список с эмодзи-маркерами, в конце призыв. " +
      "headline — заголовок под картинкой, до 40 символов. description — до 30 символов, необязательная деталь. " +
      "cta — одна кнопка Meta из списка: Подробнее, Подать заявку, Установить, Зарегистрироваться, Заказать, Купить, Связаться с нами.",
    variant: {
      primary_text: S("Основной текст объявления"),
      headline: S("Заголовок, до 40 символов"),
      description: S("Описание, до 30 символов"),
      cta: S("Кнопка призыва к действию"),
    },
  },
  meta_stories: {
    label: "Meta: Stories и Reels",
    guide:
      "Вертикальный формат Stories/Reels. Текст читают за 1–2 секунды. " +
      "overlay_text — надпись поверх креатива, до 40 символов, одна мысль. " +
      "primary_text — короткая подпись, до 90 символов. cta — кнопка Meta (Подробнее, Подать заявку, Установить, Заказать, Купить).",
    variant: {
      overlay_text: S("Надпись поверх креатива, до 40 символов"),
      primary_text: S("Короткая подпись, до 90 символов"),
      cta: S("Кнопка призыва к действию"),
    },
  },
  meta_carousel: {
    label: "Meta: карусель (Facebook, Instagram)",
    carousel: true,
    guide:
      "Карусель в ленте Facebook/Instagram: один основной текст на всё объявление и у каждой карточки свой заголовок и описание. " +
      "primary_text — общий текст для всей карусели, первые ~125 символов решают всё; он должен объединять карточки одной идеей и звать листать. " +
      "cards — по одной карточке на каждый слайд, строго в порядке слайдов: headline до 40 символов (главная мысль именно этого слайда), " +
      "description до 30 символов (деталь или выгода). Заголовки карточек не повторяют друг друга и вместе складываются в историю. " +
      "cta — одна кнопка Meta на всю карусель: Подробнее, Подать заявку, Установить, Зарегистрироваться, Заказать, Купить, Связаться с нами.",
    variant: {
      primary_text: S("Основной текст для всей карусели"),
      cards: {
        type: "array",
        description: "Карточки по порядку слайдов, ровно столько, сколько слайдов",
        items: {
          type: "object",
          properties: { headline: S("Заголовок карточки, до 40 символов"), description: S("Описание карточки, до 30 символов") },
          required: ["headline", "description"],
          additionalProperties: false,
        },
      },
      cta: S("Кнопка призыва к действию"),
    },
  },
  google_search: {
    label: "Google Ads: поиск (адаптивное объявление)",
    guide:
      "Адаптивное поисковое объявление Google. headlines — 10 заголовков, каждый строго до 30 символов, все разные по смыслу " +
      "(выгода, цифра, бренд, призыв, срочность), без повторов слов подряд. descriptions — 4 описания, каждое строго до 90 символов. " +
      "Пиши под поисковый интент человека. Без эмодзи, без восклицательного знака в заголовках (правила Google).",
    variant: {
      headlines: ARR("10 заголовков, каждый до 30 символов"),
      descriptions: ARR("4 описания, каждое до 90 символов"),
    },
  },
  google_display: {
    label: "Google Ads: КМС (адаптивный медийный баннер)",
    guide:
      "Адаптивное медийное объявление Google (КМС). short_headline — до 30 символов. long_headline — до 90 символов. " +
      "description — до 90 символов. Без эмодзи. Текст должен работать и без картинки рядом.",
    variant: {
      short_headline: S("Короткий заголовок, до 30 символов"),
      long_headline: S("Длинный заголовок, до 90 символов"),
      description: S("Описание, до 90 символов"),
    },
  },
};

function responseSchema(platformKey) {
  const p = PLATFORMS[platformKey];
  const variantProps = {
    lang: { type: "string", enum: ["ru", "ky"], description: "Язык варианта" },
    angle: S("Угол подачи: боль, выгода, цифра, соцдоказательство, вопрос, срочность, история и т.п."),
    ...p.variant,
    why: S("Одна фраза: почему этот вариант должен сработать"),
  };
  return {
    type: "object",
    properties: {
      creative_read: S("Что видно на креативе: продукт, надписи, оффер, настроение. 1–2 предложения"),
      variants: {
        type: "array",
        items: {
          type: "object",
          properties: variantProps,
          required: Object.keys(variantProps),
          additionalProperties: false,
        },
      },
    },
    required: ["creative_read", "variants"],
    additionalProperties: false,
  };
}

// ---------- Промпт ----------

const SYSTEM_PROMPT = `Ты — сильный перформанс-копирайтер, который пишет тексты для платной рекламы в Meta Ads и Google Ads.
Тебе дают рекламный креатив (картинку), профиль продукта и примеры текстов, которые уже хорошо сработали у этого бренда.

Как работать:
- Сначала внимательно посмотри на креатив: что на нём, какие надписи, какой оффер, какое настроение. Текст должен дополнять картинку, а не пересказывать её.
- Опирайся на профиль продукта: аудитория, УТП, тон, обязательные и запрещённые слова, CTA.
- Примеры «понравилось» — главный ориентир по стилю, длине, ритму и эмодзи. Перенимай манеру, но не копируй фразы дословно.
- Примеры «не понравилось» показывают, чего избегать.
- Варианты должны отличаться углом подачи, а не перестановкой слов.

Правила:
- Факты (ставки, суммы, сроки, призы, скидки) бери только из профиля, комментария маркетолога и того, что прямо видно на креативе. Не выдумывай цифры.
- Соблюдай правила рекламы Meta и Google: не обращайся к личным характеристикам человека («Вы страдаете от долгов?», «Вы мусульманин?»), не обещай гарантированный результат в финансах и здоровье, без кликбейта.
- Для финансовых продуктов не пиши «гарантированно одобрим», «без отказа» и подобное.
- Соблюдай лимиты символов для площадки.
- Кыргызский язык — живой, разговорный, как в примерах, без канцелярита. Русский — простой и современный.
- Если на креативе есть текст на одном языке, а просят другой язык, всё равно пиши на запрошенном.`;

function list(arr) {
  return (arr || []).filter(Boolean).map((x) => `- ${x}`).join("\n") || "- (не указано)";
}

function exampleText(e) {
  const fields = ["primary_text", "overlay_text", "headline", "description", "short_headline", "long_headline"];
  const parts = [];
  for (const f of fields) if (e[f]) parts.push(`${f}: ${e[f]}`);
  if (Array.isArray(e.headlines)) parts.push(`headlines: ${e.headlines.join(" | ")}`);
  if (Array.isArray(e.descriptions)) parts.push(`descriptions: ${e.descriptions.join(" | ")}`);
  if (Array.isArray(e.cards)) e.cards.forEach((c, i) => parts.push(`карточка ${i + 1}: ${c.headline || ""} / ${c.description || ""}`));
  return parts.join("\n");
}

function profileBlock(brandNotes, p) {
  const liked = (p.liked || []).slice(0, EXAMPLES_IN_PROMPT);
  const rejected = (p.rejected || []).slice(0, 3);
  let s = "";
  if (brandNotes) s += `<бренд>\n${brandNotes}\n</бренд>\n\n`;
  s += `<профиль_продукта>
Название: ${p.name || ""}
Направление: ${p.direction || ""}
Аудитория: ${p.audience || ""}
УТП и факты:
${list(p.usp)}
Тон: ${p.tone || ""}
Обязательно использовать: ${(p.must_use || []).join(", ") || "—"}
Нельзя использовать: ${(p.banned || []).join(", ") || "—"}
Основной CTA: ${p.cta || ""}
Заметки маркетолога: ${p.notes || "—"}
Выжимка стиля: ${p.style_notes || "—"}
</профиль_продукта>\n\n`;
  if (liked.length) {
    s += "<примеры_понравилось>\n";
    liked.forEach((e, i) => {
      s += `<пример n="${i + 1}" язык="${e.lang || "?"}"${e.metric ? ` результат="${e.metric}"` : ""}>\n${exampleText(e)}\n</пример>\n`;
    });
    s += "(Тексты из отчётов могут быть обрезаны на «…» — это начало текста, по нему видно стиль.)\n</примеры_понравилось>\n\n";
  }
  if (rejected.length) {
    s += "<примеры_не_понравилось>\n";
    rejected.forEach((e, i) => {
      s += `<пример n="${i + 1}"${e.reason ? ` причина="${e.reason}"` : ""}>\n${exampleText(e)}\n</пример>\n`;
    });
    s += "</примеры_не_понравилось>\n\n";
  }
  return s;
}

function taskText({ platform, language, count, comment, slides }) {
  const p = PLATFORMS[platform];
  const langLine =
    language === "both"
      ? `Языки: чередуй русский (ru) и кыргызский (ky), всего ${count} вариантов.`
      : `Язык всех вариантов: ${language === "ky" ? "кыргызский (ky)" : "русский (ru)"}.`;
  return `<задача>
Площадка: ${p.label}
${p.guide}
${langLine}
Количество вариантов: ${count}.
${p.carousel ? `Слайдов в карусели: ${slides}. В каждом варианте ровно ${slides} карточек в cards, карточка 1 — к слайду 1 и так далее.` : slides > 1 ? `Креативов: ${slides}. Это один набор одной кампании (например, разные размеры): пиши тексты, которые подходят ко всем.` : ""}
${comment ? `Комментарий маркетолога к креативу (это факты, им можно доверять): ${comment}` : "Комментария к креативу нет."}
Напиши варианты по ${slides > 1 ? "креативам" : "креативу"} выше.
</задача>`;
}

// ---------- Вызов Claude ----------

async function callClaude(env, body, useFallbacks) {
  const headers = {
    "content-type": "application/json",
    "x-api-key": env.ANTHROPIC_API_KEY,
    "anthropic-version": API_VERSION,
  };
  const payload = { ...body };
  if (useFallbacks) {
    headers["anthropic-beta"] = FALLBACK_BETA;
    payload.fallbacks = "default"; // если модель откажет по ошибке фильтра — API сам повторит на запасной
  }
  const res = await fetch(API_URL, { method: "POST", headers, body: JSON.stringify(payload) });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function generate(env, input) {
  const { profileId, platform, language = "ru", comment = "" } = input;
  const count = Math.min(Math.max(parseInt(input.count, 10) || 3, 1), 6);
  if (!PLATFORMS[platform]) return err(400, "Неизвестная площадка");
  const images = Array.isArray(input.images) ? input.images : input.image ? [input.image] : [];
  if (!images.length) return err(400, "Нужна хотя бы одна картинка");
  if (images.length > MAX_IMAGES) return err(400, `Не больше ${MAX_IMAGES} картинок за раз`);
  let total = 0;
  for (const image of images) {
    if (!image || !image.data || !/^image\/(jpeg|png|webp|gif)$/.test(image.media_type || ""))
      return err(400, "Нужны картинки JPEG, PNG, WEBP или GIF");
    if (image.data.length > MAX_IMAGE_B64) return err(413, "Картинка слишком большая");
    total += image.data.length;
  }
  if (total > MAX_TOTAL_B64) return err(413, "Картинки вместе слишком большие");

  const profile = profileId ? await getProfile(env, profileId) : null;
  if (profileId && !profile) return err(404, "Профиль не найден");
  const brand = (await env.PROFILES.get("brand", "json")) || {};

  const content = [
    { type: "text", text: profile ? profileBlock(brand.notes, profile) : "Профиль продукта не выбран: пиши по креативу.\n" },
  ];
  images.forEach((image, i) => {
    if (images.length > 1) content.push({ type: "text", text: `Слайд ${i + 1}:` });
    content.push({ type: "image", source: { type: "base64", media_type: image.media_type, data: image.data } });
  });
  content.push({ type: "text", text: taskText({ platform, language, count, comment: String(comment).slice(0, 1000), slides: images.length }) });

  const body = {
    model: env.MODEL || "claude-opus-5-5",
    max_tokens: 16000,
    system: SYSTEM_PROMPT,
    output_config: {
      effort: env.EFFORT || "low",
      format: { type: "json_schema", schema: responseSchema(platform) },
    },
    messages: [{ role: "user", content }],
  };

  let { status, data } = await callClaude(env, body, true);
  // Если аккаунт или модель не принимает fallbacks — повторяем без них.
  if (status === 400 && JSON.stringify(data).includes("fallback")) {
    ({ status, data } = await callClaude(env, body, false));
  }
  if (status !== 200) {
    const msg = data?.error?.message || `Claude API вернул ${status}`;
    return err(status === 429 || status === 529 ? 503 : 502, msg);
  }
  if (data.stop_reason === "refusal") return err(422, "Модель отказалась писать текст к этому креативу. Попробуйте другой креатив или комментарий.");
  if (data.stop_reason === "max_tokens") return err(502, "Ответ оборвался по лимиту длины. Уменьшите число вариантов.");

  const text = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return err(502, "Модель вернула ответ не в том формате");
  }
  return json({
    creative_read: parsed.creative_read || "",
    variants: (parsed.variants || []).map((v) => {
      if (PLATFORMS[platform].carousel) {
        // Схема не умеет требовать точное число элементов — выравниваем по числу слайдов сами.
        const cards = Array.isArray(v.cards) ? v.cards.slice(0, images.length) : [];
        while (cards.length < images.length) cards.push({ headline: "", description: "" });
        v = { ...v, cards };
      }
      return { ...v, platform };
    }),
    model: data.model,
    usage: data.usage,
  });
}

// ---------- Профили в KV ----------

const slug = (s) =>
  String(s || "").toLowerCase().replace(/[^a-z0-9а-яё]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 60) || `p-${Date.now()}`;

async function getProfile(env, id) {
  return env.PROFILES.get(`profile:${id}`, "json");
}

async function putProfile(env, p) {
  p.id = p.id || slug(p.name);
  p.updated = new Date().toISOString();
  await env.PROFILES.put(`profile:${p.id}`, JSON.stringify(p), { metadata: { name: p.name || p.id } });
  return p;
}

function cleanProfile(input, existing = {}) {
  const arr = (v) => (Array.isArray(v) ? v.map(String).map((s) => s.trim()).filter(Boolean) : []);
  return {
    ...existing,
    id: existing.id || input.id,
    name: String(input.name ?? existing.name ?? "").slice(0, 120),
    direction: String(input.direction ?? existing.direction ?? ""),
    audience: String(input.audience ?? existing.audience ?? ""),
    usp: input.usp !== undefined ? arr(input.usp) : existing.usp || [],
    tone: String(input.tone ?? existing.tone ?? ""),
    must_use: input.must_use !== undefined ? arr(input.must_use) : existing.must_use || [],
    banned: input.banned !== undefined ? arr(input.banned) : existing.banned || [],
    cta: String(input.cta ?? existing.cta ?? ""),
    languages: input.languages !== undefined ? arr(input.languages) : existing.languages || ["ru"],
    platforms: input.platforms !== undefined ? arr(input.platforms) : existing.platforms || [],
    notes: String(input.notes ?? existing.notes ?? ""),
    style_notes: String(input.style_notes ?? existing.style_notes ?? ""),
    liked: Array.isArray(input.liked) ? input.liked.slice(0, MAX_LIKED) : existing.liked || [],
    rejected: Array.isArray(input.rejected) ? input.rejected.slice(0, MAX_REJECTED) : existing.rejected || [],
  };
}

async function listProfiles(env) {
  const out = [];
  let cursor;
  do {
    const page = await env.PROFILES.list({ prefix: "profile:", cursor });
    for (const k of page.keys) out.push({ id: k.name.slice(8), name: k.metadata?.name || k.name.slice(8) });
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  out.sort((a, b) => a.name.localeCompare(b.name, "ru"));
  return out;
}

async function feedback(env, input) {
  const { profileId, type, variant, reason } = input;
  const p = await getProfile(env, profileId);
  if (!p) return err(404, "Профиль не найден");
  if (!variant || typeof variant !== "object") return err(400, "Нет текста");
  const { why, ...rest } = variant;
  const entry = { ...rest, added: new Date().toISOString().slice(0, 10), source: "лайк в CopyLab" };
  if (type === "like") {
    p.liked = [entry, ...(p.liked || [])].slice(0, MAX_LIKED);
  } else if (type === "dislike") {
    p.rejected = [{ ...entry, reason: String(reason || "").slice(0, 200) }, ...(p.rejected || [])].slice(0, MAX_REJECTED);
  } else return err(400, "type: like | dislike");
  await putProfile(env, p);
  return json({ ok: true, liked: p.liked.length, rejected: (p.rejected || []).length });
}

// ---------- HTTP ----------

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const err = (status, message) => json({ error: message }, status);

function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a));
  const y = new TextEncoder().encode(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("origin") || "";
    const allowed = String(env.ALLOWED_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean);
    const originOk = allowed.includes(origin);
    const cors = originOk
      ? {
          "access-control-allow-origin": origin,
          "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
          "access-control-allow-headers": "content-type,x-app-password",
          "access-control-max-age": "86400",
          vary: "origin",
        }
      : {};
    if (request.method === "OPTIONS") return new Response(null, { status: originOk ? 204 : 403, headers: cors });
    const res = await route(request, env, originOk);
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  },
};

async function route(request, env, originOk) {
  {
    if (!originOk) return err(403, "Запрос не с разрешённого сайта");
    if (!env.APP_PASSWORD || !safeEqual(request.headers.get("x-app-password") || "", env.APP_PASSWORD))
      return err(401, "Неверный пароль");
    if (!env.PROFILES) return err(500, "KV PROFILES не привязано к воркеру");

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const body = ["POST", "PUT"].includes(request.method) ? await request.json().catch(() => null) : null;
    if (["POST", "PUT"].includes(request.method) && !body) return err(400, "Нужен JSON");

    try {
      if (path === "/ping") return json({ ok: true, model: env.MODEL || "claude-opus-5-5" });

      if (path === "/generate" && request.method === "POST") {
        if (!env.ANTHROPIC_API_KEY) return err(500, "Не задан секрет ANTHROPIC_API_KEY");
        return await generate(env, body);
      }

      if (path === "/feedback" && request.method === "POST") return await feedback(env, body);

      if (path === "/profiles" && request.method === "GET") return json({ profiles: await listProfiles(env) });
      if (path === "/profiles" && request.method === "POST") return json(await putProfile(env, cleanProfile(body)));

      const m = path.match(/^\/profiles\/([^/]+)$/);
      if (m) {
        const id = decodeURIComponent(m[1]);
        if (request.method === "GET") {
          const p = await getProfile(env, id);
          return p ? json(p) : err(404, "Профиль не найден");
        }
        if (request.method === "PUT") {
          const existing = await getProfile(env, id);
          if (!existing) return err(404, "Профиль не найден");
          return json(await putProfile(env, cleanProfile(body, existing)));
        }
        if (request.method === "DELETE") {
          await env.PROFILES.delete(`profile:${id}`);
          return json({ ok: true });
        }
      }

      if (path === "/brand" && request.method === "GET") return json((await env.PROFILES.get("brand", "json")) || { notes: "" });
      if (path === "/brand" && request.method === "PUT") {
        await env.PROFILES.put("brand", JSON.stringify({ notes: String(body.notes || "") }));
        return json({ ok: true });
      }

      // Импорт пачки профилей из JSON-файла (данные клиента не лежат в коде репозитория)
      if (path === "/import" && request.method === "POST") {
        const items = Array.isArray(body.profiles) ? body.profiles : [];
        if (body.brand_notes !== undefined) await env.PROFILES.put("brand", JSON.stringify({ notes: String(body.brand_notes) }));
        let n = 0;
        for (const raw of items) {
          const id = raw.id || slug(raw.name);
          const existing = (await getProfile(env, id)) || { id };
          await putProfile(env, cleanProfile(raw, existing));
          n++;
        }
        return json({ ok: true, imported: n });
      }

      if (path === "/export" && request.method === "GET") {
        const ids = await listProfiles(env);
        const profiles = [];
        for (const { id } of ids) profiles.push(await getProfile(env, id));
        const brand = (await env.PROFILES.get("brand", "json")) || {};
        return json({ version: 1, brand_notes: brand.notes || "", profiles });
      }

      return err(404, "Нет такого адреса");
    } catch (e) {
      return err(500, `Ошибка воркера: ${e.message}`);
    }
  }
}

// Для локальных тестов
export const _internal = { PLATFORMS, responseSchema, profileBlock, taskText, SYSTEM_PROMPT, cleanProfile };
