# DolphinHelp — короткая сборка

В архиве всего **5 файлов**. Распакуй их прямо в корень GitHub-репозитория `fortodrun-source/dolphinbot` — без вложенной папки.

## Что внутри

- `index.js` — весь код бота в одном файле.
- `schema.sql` — структура базы данных D1.
- `wrangler.toml` — настройки Cloudflare Worker и подключение D1.
- `package.json` — команды запуска и публикации.
- `README.md` — эта инструкция.

## Первичная настройка Cloudflare

1. В настройках Worker `dolphinbot` добавь **Secrets**:
   - `BOT_TOKEN` — токен от BotFather.
   - `WEBHOOK_SECRET` — придумай длинную случайную строку (не менее 32 символов).
   Не отправляй эти значения в GitHub и в переписку.
2. Убедись, что D1-база `dolphinhelp-db` создана и её ID совпадает с `wrangler.toml`.
3. Один раз выполни SQL из `schema.sql` в D1 → Console. Либо из терминала проекта выполни:
   `npm install`
   `npm run db:init`
4. В Cloudflare Workers Builds оставь Root directory `/`, Build command пустой, Deploy command `npx wrangler deploy`, ветка `main`.
5. После публикации открой `https://АДРЕС-ТВОЕГО-WORKER/setup`, введи `WEBHOOK_SECRET` и нажми «Установить webhook».
6. Добавь бота в группу и выдай права администратора, необходимые для ограничений и блокировок участников.

Проверка Worker: `https://АДРЕС-ТВОЕГО-WORKER/health`.

## Команды

- `/start`, `/help`, `/id`
- Ответом на сообщение: `/warn`, `/warns`, `/unwarn`, `/mute 15m причина`, `/unmute`, `/ban [2d] причина`, `/unban`, `/kick`
- Розыгрыши: `/giveaway 2h 3 Приз`, `/my_lots`, `/end_giveaway ID`

Владелец, заданный в коде: Telegram ID `8183675472`.

## Важно

Это компактная MVP-сборка. Она не становится работающим ботом от одной распаковки: необходимы первичная настройка Cloudflare, секреты, применение SQL и установка webhook. Реальное подключение к Telegram после публикации нужно проверить в своей группе.
