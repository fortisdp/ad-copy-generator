// CopyLab — фронтенд. Вся работа с Claude идёт через Cloudflare Worker (адрес и пароль — в настройках).

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

// ---------- Настройки и API ----------
const cfg = {
  get url() { return (localStorage.getItem("cl.url") || "").replace(/\/+$/, ""); },
  get pass() { return localStorage.getItem("cl.pass") || ""; },
  save(url, pass) { localStorage.setItem("cl.url", url.trim()); localStorage.setItem("cl.pass", pass); },
  get ok() { return Boolean(this.url && this.pass); },
};

async function api(path, { method = "GET", body } = {}) {
  if (!cfg.ok) throw new Error("Сначала укажи адрес Worker и пароль в настройках");
  let res;
  try {
    res = await fetch(cfg.url + path, {
      method,
      headers: { "content-type": "application/json", "x-app-password": cfg.pass },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error("Не удалось достучаться до Worker. Проверь адрес и интернет.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Ошибка ${res.status}`);
  return data;
}

// ---------- UI-утилиты ----------
let toastTimer;
function toast(msg, bad = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.toggle("bad", bad);
  t.classList.add("is-on");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("is-on"), bad ? 5000 : 2200);
}
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") n.className = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v);
  }
  for (const k of kids) if (k != null) n.append(k);
  return n;
};
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast("Скопировано"); }
  catch { toast("Не получилось скопировать", true); }
}
function seg(id) {
  const box = $(id);
  box.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    $$("button", box).forEach((x) => x.classList.toggle("is-on", x === b));
  });
  return () => $("button.is-on", box).dataset.v;
}

// ---------- Вкладки ----------
function show(view) {
  $$(".tab").forEach((t) => t.classList.toggle("is-active", t.dataset.view === view));
  $$(".view").forEach((v) => v.classList.toggle("is-active", v.id === `view-${view}`));
  if (view === "profiles") loadProfilesView();
}
$$(".tab").forEach((t) => t.addEventListener("click", () => show(t.dataset.view)));

// ---------- Площадки: поля и лимиты символов ----------
const PLATFORM_FIELDS = {
  meta_feed: [["primary_text", "Основной текст", 125, "видно до «Ещё»"], ["headline", "Заголовок", 40], ["description", "Описание", 30], ["cta", "Кнопка"]],
  meta_stories: [["overlay_text", "Надпись на креативе", 40], ["primary_text", "Подпись", 90], ["cta", "Кнопка"]],
  google_search: [["headlines", "Заголовки", 30], ["descriptions", "Описания", 90]],
  google_display: [["short_headline", "Короткий заголовок", 30], ["long_headline", "Длинный заголовок", 90], ["description", "Описание", 90]],
};
const LANG = { ru: "RU", ky: "KY" };

// ---------- Генерация ----------
const getPlatform = seg("#g-platform");
const getLang = seg("#g-lang");
let currentImage = null; // { media_type, data }
let currentProfileId = "";

async function prepareImage(file) {
  if (!file || !file.type.startsWith("image/")) throw new Error("Это не картинка");
  const bmp = await createImageBitmap(file);
  const max = 1500; // больше пикселей модели не нужно: дороже и медленнее, а понимание то же
  const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * k);
  c.height = Math.round(bmp.height * k);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  const dataUrl = c.toDataURL("image/jpeg", 0.86);
  return { media_type: "image/jpeg", data: dataUrl.split(",")[1], preview: dataUrl, w: c.width, h: c.height };
}

async function setImage(file) {
  try {
    const img = await prepareImage(file);
    currentImage = { media_type: img.media_type, data: img.data };
    $("#g-preview").src = img.preview;
    $("#g-preview").hidden = false;
    $("#drop-hint").hidden = true;
    $("#g-go").disabled = false;
    const tokens = Math.round((img.w * img.h) / 750);
    $("#g-status").textContent = `Картинка ${img.w}×${img.h}, ≈${tokens} токенов`;
  } catch (e) { toast(e.message, true); }
}

const drop = $("#drop");
drop.addEventListener("click", () => $("#g-file").click());
drop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("#g-file").click(); } });
$("#g-file").addEventListener("change", (e) => setImage(e.target.files[0]));
["dragenter", "dragover"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add("is-over"); }));
["dragleave", "drop"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove("is-over"); }));
drop.addEventListener("drop", (e) => setImage(e.dataTransfer.files[0]));
window.addEventListener("paste", (e) => {
  if (!$("#view-gen").classList.contains("is-active")) return;
  const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith("image/"));
  if (item) setImage(item.getAsFile());
});

$("#g-profile").addEventListener("change", (e) => { localStorage.setItem("cl.lastProfile", e.target.value); });

$("#gen-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!currentImage) return;
  const btn = $("#g-go");
  btn.classList.add("is-busy"); btn.disabled = true;
  const count = Math.min(6, Math.max(1, parseInt($("#g-count").value, 10) || 3));
  currentProfileId = $("#g-profile").value;
  const results = $("#results");
  results.replaceChildren(...Array.from({ length: Math.min(count, 3) }, () => el("div", { class: "skeleton" })));
  $("#g-status").textContent = "Claude смотрит на креатив и пишет…";
  const t0 = performance.now();
  try {
    const out = await api("/generate", {
      method: "POST",
      body: { profileId: currentProfileId, platform: getPlatform(), language: getLang(), count, comment: $("#g-comment").value.trim(), image: currentImage },
    });
    renderResults(out);
    const sec = ((performance.now() - t0) / 1000).toFixed(1);
    const u = out.usage || {};
    $("#g-status").textContent = `Готово за ${sec} с · ${out.model || ""} · вход ${u.input_tokens ?? "?"} / выход ${u.output_tokens ?? "?"} токенов`;
  } catch (err) {
    results.replaceChildren(el("div", { class: "read" }, err.message));
    $("#g-status").textContent = "";
    toast(err.message, true);
  } finally {
    btn.classList.remove("is-busy"); btn.disabled = false;
  }
});

function fieldBlock(variant, key, label, limit, hint) {
  const val = variant[key];
  if (val == null || val === "") return null;
  const wrap = el("div", { class: "f", "data-key": key });
  if (Array.isArray(val)) {
    const list = el("div", { class: "f-list" });
    val.forEach((s) => {
      const t = el("div", { class: "f-text" }, s);
      const lim = el("span", { class: "lim" });
      const upd = () => { const n = t.textContent.length; lim.textContent = `${n}/${limit}`; lim.classList.toggle("over", n > limit); };
      t.addEventListener("input", upd); upd();
      list.append(el("div", { class: "f" }, el("div", { class: "f-top" }, lim), t));
    });
    wrap.append(el("div", { class: "f-top" }, el("span", {}, `${label} · ${val.length}`), el("button", { type: "button", onclick: () => copy(readField(wrap).join("\n")) }, "копировать")), list);
  } else {
    const t = el("div", { class: "f-text" }, String(val));
    const top = el("div", { class: "f-top" }, el("span", {}, label));
    if (limit) {
      const lim = el("span", { class: "lim", title: hint || "" });
      const upd = () => { const n = t.textContent.length; lim.textContent = `${n}/${limit}${hint ? " " + hint : ""}`; lim.classList.toggle("over", n > limit && !hint); };
      t.addEventListener("input", upd); upd();
      top.append(lim);
    }
    top.append(el("button", { type: "button", onclick: () => copy(t.textContent) }, "копировать"));
    wrap.append(top, t);
  }
  return wrap;
}
function readField(wrap) {
  const list = $(".f-list", wrap);
  return list ? $$(".f-text", list).map((x) => x.textContent.trim()).filter(Boolean) : $(".f-text", wrap).textContent.trim();
}
function readVariant(card, base) {
  const v = { ...base };
  $$(".fields > .f", card).forEach((w) => { v[w.dataset.key] = readField(w); });
  return v;
}

function renderResults(out) {
  const results = $("#results");
  const nodes = [];
  if (out.creative_read) nodes.push(el("div", { class: "read" }, el("b", {}, "Что увидел Claude: "), out.creative_read));
  if (!out.variants?.length) nodes.push(el("div", { class: "read" }, "Модель не вернула вариантов. Попробуй ещё раз."));
  out.variants.forEach((v) => nodes.push(renderCard(v)));
  results.replaceChildren(...nodes);
}

function renderCard(v) {
  const card = $("#tpl-card").content.firstElementChild.cloneNode(true);
  $(".lang", card).textContent = LANG[v.lang] || v.lang || "";
  $(".angle", card).textContent = v.angle || "";
  $(".why", card).textContent = v.why ? `Почему: ${v.why}` : "";
  const fields = $(".fields", card);
  for (const [key, label, limit, hint] of PLATFORM_FIELDS[v.platform] || []) {
    const b = fieldBlock(v, key, label, limit, hint);
    if (b) fields.append(b);
  }
  $(".copy-all", card).addEventListener("click", () => {
    const cur = readVariant(card, v);
    const parts = (PLATFORM_FIELDS[v.platform] || []).map(([k, label]) => cur[k] ? `${label}:\n${Array.isArray(cur[k]) ? cur[k].join("\n") : cur[k]}` : null).filter(Boolean);
    copy(parts.join("\n\n"));
  });
  const editBtn = $(".edit", card);
  editBtn.addEventListener("click", () => {
    const on = editBtn.dataset.on !== "1";
    editBtn.dataset.on = on ? "1" : "";
    $$(".f-text", card).forEach((t) => t.setAttribute("contenteditable", on ? "true" : "false"));
    editBtn.textContent = on ? "✓ Готово" : "✎ Править";
    if (on) $(".f-text", card)?.focus();
  });
  $(".like", card).addEventListener("click", async (e) => {
    if (!currentProfileId) return toast("Выбери продукт, чтобы сохранять в память", true);
    const b = e.currentTarget;
    b.disabled = true;
    try {
      await api("/feedback", { method: "POST", body: { profileId: currentProfileId, type: "like", variant: readVariant(card, v) } });
      card.classList.add("is-liked"); b.textContent = "✓ В памяти";
      toast("Сохранено в память продукта");
    } catch (err) { b.disabled = false; toast(err.message, true); }
  });
  $(".dislike", card).addEventListener("click", (e) => {
    if (!currentProfileId) return toast("Выбери продукт, чтобы сохранять в память", true);
    const actions = e.currentTarget.parentElement;
    if ($(".reason", actions)) return;
    const input = el("input", { placeholder: "Что не так? (например: слишком агрессивно)" });
    const send = el("button", { class: "btn small", type: "button" }, "Запомнить");
    send.addEventListener("click", async () => {
      send.disabled = true;
      try {
        await api("/feedback", { method: "POST", body: { profileId: currentProfileId, type: "dislike", variant: readVariant(card, v), reason: input.value.trim() } });
        card.classList.add("is-disliked"); $(".reason", actions)?.remove();
        toast("Учтём: так не писать");
      } catch (err) { send.disabled = false; toast(err.message, true); }
    });
    actions.append(el("div", { class: "reason" }, input, send));
    input.focus();
  });
  return card;
}

// ---------- Продукты ----------
let profiles = [];
let editing = null;

async function refreshProfileSelect() {
  const sel = $("#g-profile");
  const keep = sel.value || localStorage.getItem("cl.lastProfile") || "";
  sel.replaceChildren(el("option", { value: "" }, "— без профиля —"), ...profiles.map((p) => el("option", { value: p.id }, p.name)));
  if (profiles.some((p) => p.id === keep)) sel.value = keep;
}

async function loadProfiles() {
  if (!cfg.ok) return;
  try {
    profiles = (await api("/profiles")).profiles;
    await refreshProfileSelect();
  } catch (e) { toast(e.message, true); }
}

function renderProfileList() {
  $("#p-list").replaceChildren(...profiles.map((p) => el("li", {}, el("button", {
    type: "button", class: editing?.id === p.id ? "is-on" : "", onclick: () => openProfile(p.id),
  }, p.name))));
}

async function loadProfilesView() {
  await loadProfiles();
  renderProfileList();
  if (cfg.ok) api("/brand").then((b) => { $("#b-notes").value = b.notes || ""; }).catch(() => {});
}

const lines = (s) => s.split("\n").map((x) => x.trim()).filter(Boolean);
const PF = { name: "#p-name", direction: "#p-direction", cta: "#p-cta", audience: "#p-audience", tone: "#p-tone", notes: "#p-notes", style_notes: "#p-style" };
const PL = { usp: "#p-usp", must_use: "#p-must", banned: "#p-banned" };

function fillForm(p) {
  editing = p;
  for (const [k, s] of Object.entries(PF)) $(s).value = p[k] || "";
  for (const [k, s] of Object.entries(PL)) $(s).value = (p[k] || []).join("\n");
  renderExamples();
  $("#p-form").hidden = false;
  $("#p-empty").hidden = true;
  renderProfileList();
}

function renderExamples() {
  const mk = (arr, key) => arr.map((e, i) => el("li", { class: "ex" },
    el("pre", {}, e.primary_text || e.overlay_text || e.short_headline || (e.headlines || []).join(" | ") || e.headline || ""),
    el("span", { class: "meta" }, [e.lang && LANG[e.lang], e.metric, e.reason && `причина: ${e.reason}`, e.added].filter(Boolean).join(" · ")),
    el("button", { class: "x", type: "button", title: "Удалить пример", onclick: () => { editing[key].splice(i, 1); renderExamples(); } }, "×")));
  editing.liked ||= []; editing.rejected ||= [];
  $("#p-liked").replaceChildren(...mk(editing.liked, "liked"));
  $("#p-rejected").replaceChildren(...mk(editing.rejected, "rejected"));
  $("#p-liked-n").textContent = editing.liked.length;
  $("#p-rej-n").textContent = editing.rejected.length;
}

async function openProfile(id) {
  try { fillForm(await api(`/profiles/${encodeURIComponent(id)}`)); }
  catch (e) { toast(e.message, true); }
}

$("#p-new").addEventListener("click", () => fillForm({ name: "", languages: ["ru", "ky"], liked: [], rejected: [] }));

$("#p-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const body = { ...editing };
  for (const [k, s] of Object.entries(PF)) body[k] = $(s).value.trim();
  for (const [k, s] of Object.entries(PL)) body[k] = lines($(s).value);
  try {
    const saved = editing.id
      ? await api(`/profiles/${encodeURIComponent(editing.id)}`, { method: "PUT", body })
      : await api("/profiles", { method: "POST", body });
    toast("Профиль сохранён");
    await loadProfiles();
    fillForm(saved);
  } catch (err) { toast(err.message, true); }
});

$("#p-del").addEventListener("click", async () => {
  if (!editing?.id) { $("#p-form").hidden = true; $("#p-empty").hidden = false; return; }
  if (!confirm(`Удалить профиль «${editing.name}» вместе с памятью?`)) return;
  try {
    await api(`/profiles/${encodeURIComponent(editing.id)}`, { method: "DELETE" });
    editing = null; $("#p-form").hidden = true; $("#p-empty").hidden = false;
    await loadProfilesView();
    toast("Удалено");
  } catch (err) { toast(err.message, true); }
});

$("#p-import").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const r = await api("/import", { method: "POST", body: data });
    toast(`Импортировано профилей: ${r.imported}`);
    await loadProfilesView();
  } catch (err) { toast(err.message.includes("JSON") ? "Файл не похож на JSON" : err.message, true); }
});

$("#p-export").addEventListener("click", async () => {
  try {
    const data = await api("/export");
    const a = el("a", { href: URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: "application/json" })), download: `copylab-profiles-${new Date().toISOString().slice(0, 10)}.json` });
    a.click();
  } catch (err) { toast(err.message, true); }
});

$("#b-save").addEventListener("click", async () => {
  try { await api("/brand", { method: "PUT", body: { notes: $("#b-notes").value } }); toast("Правила бренда сохранены"); }
  catch (err) { toast(err.message, true); }
});

// ---------- Настройки ----------
$("#s-url").value = cfg.url;
$("#s-pass").value = cfg.pass;
$("#s-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  cfg.save($("#s-url").value, $("#s-pass").value);
  const st = $("#s-status");
  st.textContent = "Проверяю…";
  try {
    const r = await api("/ping");
    st.textContent = `✓ Подключено · модель ${r.model}`;
    await loadProfiles();
  } catch (err) { st.textContent = `✗ ${err.message}`; }
});

// ---------- Старт ----------
if (!cfg.ok) show("settings"); else loadProfiles();
if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js");
