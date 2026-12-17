# CopyLab — генератор продающих текстов к креативам

Загружаешь креатив → получаешь варианты текста под Meta (лента, stories) и Google (поиск, КМС) на русском и/или кыргызском. Лайки и правки сохраняются в «память» продукта и подмешиваются в следующие генерации.

**В репозитории только код.** Профили продуктов, примеры текстов и правила бренда хранятся в Cloudflare Workers KV и загружаются через «Продукты → Импорт JSON». Не коммить файлы с данными клиента.

## Как устроено

- `index.html`, `js/`, `css/`, `sw.js`, `manifest.webmanifest` — PWA, хостится на GitHub Pages, ставится на рабочий стол.
- `worker/worker.js` — Cloudflare Worker: хранит ключ Claude API, проверяет пароль, собирает промпт из профиля, вызывает `claude-opus-5-5` со структурированным ответом (JSON-схема).
- KV `PROFILES` — профили продуктов (`profile:<id>`) и правила бренда (`brand`).

## Деплой (один раз)

1. **Cloudflare → Workers & Pages → Create → Worker** (Hello World), имя например `copylab`. Deploy.
2. **Edit code** → заменить всё содержимым `worker/worker.js` → Deploy.
3. **Storage & Databases → KV → Create namespace** `copylab-profiles`.
4. В воркере **Settings → Bindings → Add → KV namespace**: имя переменной `PROFILES`, namespace `copylab-profiles`.
5. **Settings → Variables and Secrets**:
   - `ANTHROPIC_API_KEY` — тип Secret, ключ из console.anthropic.com (никому не пересылать);
   - `APP_PASSWORD` — тип Secret, любой пароль для входа в приложение;
   - `ALLOWED_ORIGIN` — Text, `https://fortisdp.github.io`;
   - `MODEL` — Text, `claude-opus-5-5` (необязательно);
   - `EFFORT` — Text, `low` (необязательно; `medium` — дольше и дороже, но вдумчивее).
6. **GitHub → Settings → Pages**: Deploy from branch — основная ветка репозитория (сейчас `claude/project-thread-vbfpcg`, можно переименовать в `main` в Settings → Branches), папка `/ (root)`.
7. Открыть `https://fortisdp.github.io/ad-copy-generator/` → **Настройки**: URL воркера (`https://copylab.<аккаунт>.workers.dev`) и пароль → «Проверить».
8. **Продукты → Импорт JSON** → выбрать файл профилей.

## Разработка

```bash
npm test                      # юнит-тесты воркера (без сети, Claude замокан)
node tests/dev-server.mjs     # локальный стенд: сайт :8080, воркер :8787, пароль demo
```
