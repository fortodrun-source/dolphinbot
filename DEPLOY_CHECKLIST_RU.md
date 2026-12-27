# DolphinHelp — краткий чек-лист

Следуй `START_HERE_RU.md` по порядку. Архив нужно распаковать и загрузить содержимое папки в корень GitHub.

Проверка корня репозитория:
- `src/index.js`
- `migrations/0001_init.sql`
- `package.json`
- `wrangler.toml`

Cloudflare:
- Worker `dolphinbot` подключён к репозиторию и ветке `main`.
- Secrets: `BOT_TOKEN`, `WEBHOOK_SECRET`.
- D1 `dolphinhelp-db`, binding `DB`, ID уже прописан в `wrangler.toml`.
- SQL из `migrations/0001_init.sql` выполнен в D1 Console.
- Cron `* * * * *` включён конфигурацией Wrangler.
- После успешного деплоя открыт `/setup` и webhook установлен.

Telegram:
- Бот запущен командой `/start`.
- Бот добавлен в супергруппу и получил права ограничения и блокировки участников.
