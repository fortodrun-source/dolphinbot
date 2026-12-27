# DolphinHelp — готовая загрузка в GitHub

## Важно: как это реально работает
BotFather только создаёт Telegram-бота и выдаёт токен. Он НЕ запускает код и не принимает ссылку на GitHub как программу.
GitHub хранит файлы. Cloudflare Workers запускает бота 24/7 и связывает его с Telegram через webhook.

## Что уже настроено в проекте
- Имя Worker: `dolphinbot`.
- D1 binding: `DB`.
- D1 database ID: `b3b9ecef-7495-4762-9e0b-619c0118b611`.
- Владелец команд модерации: Telegram ID `8183675472`.
- Cron: каждую минуту.
- В репозитории есть `src/index.js` и `migrations/0001_init.sql`.

## 1. Загрузка в GitHub
1. Создай/открой репозиторий `fortodrun-source/dolphinbot`.
2. Распакуй архив.
3. Открой папку с этим файлом `START_HERE_RU.md`.
4. Загрузи ВСЁ СОДЕРЖИМОЕ этой папки в корень репозитория, а не саму папку `DolphinHelp_READY`.
5. В корне GitHub должны сразу отображаться `src`, `migrations`, `package.json`, `wrangler.toml`, `README.md`, `START_HERE_RU.md`.
6. Нажми Commit changes.

## 2. Cloudflare — секреты
Открой Worker `dolphinbot` → Settings → Variables and Secrets и добавь два секрета:
- `BOT_TOKEN` — токен, который выдал @BotFather.
- `WEBHOOK_SECRET` — придумай случайную строку из латинских букв, цифр, `_` и `-` (не короче 32 символов).
Не добавляй токен в GitHub и не отправляй его в чат.

## 3. Инициализация D1
Cloudflare Dashboard → Storage & databases → D1 → `dolphinhelp-db` → Console.
Выполни SQL целиком из файла `migrations/0001_init.sql`.

## 4. Подключение Telegram
После успешного деплоя открой адрес Worker, обычно `https://dolphinbot.<твой-поддомен>.workers.dev/setup`.
Вставь туда значение `WEBHOOK_SECRET`, которое сохранил в Cloudflare, и нажми «Установить webhook».

## 5. Telegram
1. Открой своего бота и нажми Start.
2. Добавь его в супергруппу.
3. Выдай администраторские права: ограничение участников и блокировка участников.
4. В группе проверь `/help`.

## Команды
Модерация выполняется ответом на сообщение пользователя:
- `/warn причина`
- `/warns`
- `/unwarn`
- `/mute 15m причина`
- `/unmute`
- `/ban 2d причина` или `/ban причина`
- `/unban`
- `/kick`

Розыгрыши:
- `/giveaway 2h 3 Название приза`
- `/my_lots`
- `/end_giveaway ID`

## Что НЕ нужно делать
- Не вставляй ссылку GitHub в BotFather в качестве «кода» — такой функции нет.
- Не публикуй `BOT_TOKEN` в репозитории.
- Не запускай деплой до появления в корне `src/index.js` и `migrations/0001_init.sql`.

## Ограничения
Это первая рабочая версия (MVP), не полный клон @randomized. Перед публичным запуском протестируй команды в отдельной тестовой группе. Cloudflare Free имеет лимиты и не гарантирует абсолютную бесперебойность.
