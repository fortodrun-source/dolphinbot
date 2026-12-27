# DolphinHelp — Cloudflare edition

Telegram moderation + giveaways bot. Runtime: Cloudflare Workers; persistent state: Cloudflare D1.
Owner Telegram ID is fixed to `8183675472`.

> Security and reliability note: no internet service can be promised "unhackable" or perfectly uninterrupted. This project uses webhook authentication, owner checks, Telegram-side permissions, parameterized SQL, durable D1 state and scheduled expiry processing. Telegram/Cloudflare outages, platform limits, compromised Telegram accounts and compromised tokens remain external risks.

## Included
- `/start`, `/help`, `/id`
- Reply-based `/warn`, `/warns`, `/unwarn`
- Reply-based `/mute 10m reason`, `/unmute`
- Reply-based `/ban 2d reason`, `/unban`, `/kick`
- `/purge 20` (delete recent messages is not possible through Bot API without message IDs; command intentionally not implemented)
- `/giveaway 2h 3 Prize text` — create a chat giveaway with a join button
- `/my_lots`, `/end_giveaway ID`
- Giveaway entry deduplication by Telegram user ID, optional required channels configured per giveaway in DB, membership verification, scheduled draw and announcement
- D1 persistence and scheduled expiry/draw checks

## Important scope
This is a security-conscious first production candidate, not a certified security product and not a clone of Randomize's private implementation. Publicly documented Randomize features include giveaway creation, managing channels/giveaways, subscription conditions and winner selection. This project implements a comparable basic workflow, not every proprietary feature or hidden anti-fraud system.

## Deploy (no card expected for Cloudflare Free, subject to current account eligibility)
1. Create a private GitHub repository named `DolphinHelp`.
2. Upload the contents of this folder to the repository root (not the enclosing folder).
3. Create a Cloudflare account and open **Workers & Pages**.
4. Create a D1 database named `dolphinhelp-db`.
5. In Cloudflare, create a Worker named `dolphinhelp`; connect the GitHub repository or deploy with Wrangler.
6. Add Worker bindings:
   - D1 binding variable: `DB` -> `dolphinhelp-db`
7. Add Worker secrets (Settings -> Variables and Secrets):
   - `BOT_TOKEN` = token from @BotFather
   - `WEBHOOK_SECRET` = random 40+ character secret containing only A-Z, a-z, 0-9, `_`, `-`
8. Apply `migrations/0001_init.sql` to the D1 database using the D1 Console or `wrangler d1 migrations apply dolphinhelp-db --remote`.
9. Set a Cron Trigger: `* * * * *` (every minute). This processes expired restrictions and finished giveaways.
10. Open `https://<YOUR_WORKER_HOST>/setup`, paste `WEBHOOK_SECRET` and press **Установить webhook**. This securely configures Telegram's webhook without putting the bot token into a browser URL.
11. In BotFather, set bot commands if desired; BotFather does not host or run the bot.
12. Add bot to a supergroup, promote it to administrator with **Restrict members**, **Ban users**, **Delete messages** (delete permission is optional for current commands). For channel giveaways, grant posting/editing rights.
13. Test in a private test group before using in real communities.

## Commands
Commands that affect a member must be sent as a reply to that member's message.
- `/warn [reason]`
- `/warns` (reply to a user)
- `/unwarn` (reply to a user; removes most recent warning)
- `/mute 15m [reason]` (reply; duration examples: `1m`, `15m`, `2h`, `7d`)
- `/unmute` (reply)
- `/ban 1d [reason]` (reply; max timed ban 365 days)
- `/unban` (reply)
- `/kick` (reply)
- `/giveaway 2h 3 Headphones` (group admins only; duration + winner count + prize)
- `/my_lots`
- `/end_giveaway <id>`

## Giveaway rules
- One Telegram account can enter once per giveaway.
- Required-channel membership checks require the bot to be an administrator in each required channel and the channel ID to be configured in the giveaway's `required_chats` JSON array. For the starter implementation, set this array manually in D1; a guided `/giveaway_channels` UI is planned but not included.
- The Bot API cannot reliably prove that multiple accounts belong to different real people. It can reduce duplicate entries per Telegram ID but cannot eliminate Sybil accounts.
- Winners are drawn from valid recorded entries with Web Crypto randomness and saved before announcement.
- No paid-entry, gambling, deceptive or unlawful prize mechanics are included.

## Security checklist
- Never commit `.env`, bot tokens, webhook secrets or exported databases.
- Rotate the BotFather token immediately if it is exposed.
- Use a long random webhook secret. Telegram sends it in `X-Telegram-Bot-Api-Secret-Token`.
- All moderation and giveaway management commands are restricted to the sole owner Telegram ID `8183675472`; that account must also be a Telegram administrator in the target chat. Other users cannot operate bot moderation commands.
- Use a private repository and enable GitHub 2FA/passkeys.
- Cloudflare Free limits can stop requests/queries when exceeded. Check usage and keep D1 queries indexed.
- Back up D1 periodically. Do not assume GitHub is a database backup.

## Limitations
- "Unbypassable" and "unhackable" are impossible guarantees. A group owner can remove the bot or change its permissions; Telegram may be unavailable; an attacker with the bot token can control it.
- Timed restrictions are stored in D1 and also applied in Telegram. Telegram enforces the restriction; the scheduled Worker handles database reconciliation/cleanup. Do not manually edit punishment rows.
- Temporary bans are capped at 365 days to avoid Telegram's special long-duration behavior.
- Telegram API errors are logged without leaking the bot token. The bot does not silently claim a punishment succeeded if Telegram rejects it.
- This is not a legal opinion. Use the bot only in groups where you have permission and comply with Telegram rules and applicable law.
