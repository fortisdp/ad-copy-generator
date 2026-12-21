# Деплой CopyLab (один раз)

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
6. **GitHub → Settings → Pages**: Deploy from branch — основная ветка репозитория, папка `/ (root)`.
7. Открыть `https://fortisdp.github.io/ad-copy-generator/` → **Настройки**: URL воркера (`https://copylab.<аккаунт>.workers.dev`) и пароль → «Проверить».
8. **Продукты → Импорт JSON** → выбрать файл профилей.
