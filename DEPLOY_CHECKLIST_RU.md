# Установка DolphinHelp

1. Создай приватный репозиторий GitHub `DolphinHelp`.
2. Загрузи **содержимое** архива в корень репозитория.
3. Зарегистрируйся в Cloudflare.
4. Создай D1 database `dolphinhelp-db`.
5. Создай Worker `dolphinhelp`, привяжи GitHub или загрузи Worker через Wrangler.
6. Добавь D1 binding с именем `DB`.
7. Добавь секреты `BOT_TOKEN` и `WEBHOOK_SECRET`; `OWNER_ID` необязателен (по умолчанию уже 8183675472).
8. Выполни SQL из `migrations/0001_init.sql` в D1 Console.
9. Включи Cron Trigger `* * * * *`.
10. Открой `https://<адрес-worker>/setup`, вставь `WEBHOOK_SECRET` и нажми «Установить webhook».
11. Добавь бота в тестовую супергруппу и выдай права администратора на ограничение и блокировку участников.
12. Проверь `/help`, `/warn`, `/mute 1m`, `/unmute`, `/ban 1m`, `/unban`, `/giveaway 2m 1 Тестовый приз`.

**Никогда не отправляй мне или кому-либо токен бота.** Вставляй его только в Secrets Cloudflare.
