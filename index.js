const ADMIN_IDS = new Set(["8183675472", "8566684320"]);
const MAX_PUNISHMENT_SECONDS = 366 * 86400;
const TIME_ZONE = "Europe/Vienna";
const API = (env) => `https://api.telegram.org/bot${env.BOT_TOKEN}`;
let extensionSchemaReady = false;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return json({ ok: true, service: "DolphinHelp", version: "0.3.0" });

    if (url.pathname === "/setup" && request.method === "GET") {
      const page = `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DolphinHelp setup</title><body style="font:16px system-ui;max-width:560px;margin:48px auto;padding:0 18px"><h2>🐬 DolphinHelp — подключение Telegram</h2><p>Вставь WEBHOOK_SECRET, который сохранён в Cloudflare Secrets. Токен бота сюда вводить не нужно.</p><input id="s" type="password" autocomplete="off" placeholder="WEBHOOK_SECRET" style="width:100%;padding:12px;box-sizing:border-box"><button id="b" style="margin-top:12px;padding:12px 18px">Установить webhook</button><pre id="r" style="white-space:pre-wrap"></pre><script>document.getElementById('b').onclick=async()=>{const r=document.getElementById('r');r.textContent='Подключаю…';try{const x=await fetch('/setup-webhook',{method:'POST',headers:{'content-type':'application/json','X-Setup-Key':document.getElementById('s').value},body:JSON.stringify({url:location.origin+'/telegram'})});r.textContent=await x.text()}catch(e){r.textContent='Ошибка подключения: '+e}}</script></body></html>`;
      return new Response(page, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
    }

    if (url.pathname === "/setup-webhook" && request.method === "POST") {
      if (!safeEqual(request.headers.get("X-Setup-Key") || "", env.WEBHOOK_SECRET || "")) return new Response("Forbidden", { status: 403 });
      const body = await request.json().catch(() => ({}));
      if (!body.url || !String(body.url).startsWith("https://")) return json({ ok: false, error: "HTTPS url required" }, 400);
      const result = await tg(env, "setWebhook", {
        url: body.url,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message", "callback_query", "my_chat_member", "chat_member"]
      });
      return json(result);
    }

    if (url.pathname !== "/telegram" || request.method !== "POST") return new Response("Not found", { status: 404 });
    if (!safeEqual(request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "", env.WEBHOOK_SECRET || "")) return new Response("Forbidden", { status: 403 });
    const update = await request.json().catch(() => null);
    if (!update || typeof update.update_id !== "number") return new Response("Bad Request", { status: 400 });

    try {
      await ensureExtendedSchema(env);
      const claim = await env.DB.prepare("INSERT OR IGNORE INTO processed_updates(update_id,processed_at) VALUES(?,?)").bind(update.update_id, now()).run();
      if (!claim.meta.changes) return new Response("OK");
      try {
        await handleUpdate(update, env);
        return new Response("OK");
      } catch (e) {
        await env.DB.prepare("DELETE FROM processed_updates WHERE update_id=?").bind(update.update_id).run();
        throw e;
      }
    } catch (e) {
      console.error("update_failed", String(e?.stack || e?.message || e).slice(0, 700));
      return new Response("Temporary failure", { status: 500 });
    }
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async () => {
      await ensureExtendedSchema(env);
      await runMaintenance(env);
    })());
  }
};

async function ensureExtendedSchema(env) {
  if (extensionSchemaReady) return;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS giveaway_meta (
    giveaway_id INTEGER PRIMARY KEY,
    button_text TEXT NOT NULL DEFAULT '🎁 Участвовать',
    button_style TEXT NOT NULL DEFAULT 'primary' CHECK(button_style IN ('primary','success','danger')),
    published INTEGER NOT NULL DEFAULT 0,
    selected_winners_json TEXT NOT NULL DEFAULT '[]',
    result_message_id INTEGER,
    FOREIGN KEY(giveaway_id) REFERENCES giveaways(id) ON DELETE CASCADE
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS wizard_sessions (
    user_id TEXT PRIMARY KEY,
    step TEXT NOT NULL,
    data_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_wizard_updated ON wizard_sessions(updated_at)").run();
  extensionSchemaReady = true;
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}
function now() { return Math.floor(Date.now() / 1000); }
function isAdmin(userId) { return ADMIN_IDS.has(String(userId)); }
function safeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let value = 0;
  for (let i = 0; i < a.length; i++) value |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return value === 0;
}
async function tg(env, method, payload = {}) {
  if (!env.BOT_TOKEN) throw new Error("BOT_TOKEN missing");
  const res = await fetch(`${API(env)}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({ ok: false, description: "Invalid Telegram response" }));
  if (!res.ok || !data.ok) throw new Error(`Telegram ${method}: ${data.description || res.status}`);
  return data.result;
}
const esc = (s) => String(s ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
async function send(env, chatId, text, extra = {}) {
  return tg(env, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true, ...extra });
}
async function answerCb(env, id, text, alert = false) {
  return tg(env, "answerCallbackQuery", { callback_query_id: id, text, show_alert: alert });
}
async function isChatAdmin(env, chatId, userId) {
  const member = await tg(env, "getChatMember", { chat_id: chatId, user_id: Number(userId) });
  return ["creator", "administrator"].includes(member.status);
}
function parseDuration(value) {
  const match = /^(\d+)(min|minutes?|h|hours?|day|days|d|m|mo|month|months|years?|y|w|s)$/i.exec(value || "");
  if (!match) return null;
  const count = Number(match[1]);
  const unit = match[2].toLowerCase();
  const seconds = {
    s: 1,
    min: 60, minute: 60, minutes: 60,
    h: 3600, hour: 3600, hours: 3600,
    day: 86400, days: 86400, d: 86400,
    m: 30 * 86400, mo: 30 * 86400, month: 30 * 86400, months: 30 * 86400,
    y: 365 * 86400, year: 365 * 86400, years: 365 * 86400,
    w: 7 * 86400
  }[unit];
  const result = count * seconds;
  return Number.isSafeInteger(result) && result >= 30 ? result : null;
}
function targetFromReply(message) {
  const target = message.reply_to_message?.from;
  return target && !target.is_bot ? target : null;
}
function displayName(user) {
  return [user.first_name, user.last_name].filter(Boolean).join(" ") || user.username || String(user.id);
}
function formatDate(timestamp) {
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone: TIME_ZONE, day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit", hour12: false
  }).format(new Date(timestamp * 1000));
}
function getPartsInZone(timestampMs) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date(timestampMs));
  const out = {};
  for (const part of parts) if (part.type !== "literal") out[part.type] = Number(part.value);
  return out;
}
function parseLocalDateTime(input) {
  const match = /^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):(\d{2})$/.exec(String(input || "").trim());
  if (!match) return null;
  const [, dd, mm, yyyy, hh, min] = match;
  const target = { day: Number(dd), month: Number(mm), year: Number(yyyy), hour: Number(hh), minute: Number(min) };
  if (target.year < 2020 || target.year > 2100 || target.month < 1 || target.month > 12 || target.day < 1 || target.day > 31 || target.hour > 23 || target.minute > 59) return null;
  const targetUtc = Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute, 0);
  const validDate = new Date(targetUtc);
  if (validDate.getUTCFullYear() !== target.year || validDate.getUTCMonth() + 1 !== target.month || validDate.getUTCDate() !== target.day) return null;
  let guess = targetUtc;
  for (let i = 0; i < 4; i++) {
    const local = getPartsInZone(guess);
    const represented = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second);
    guess += targetUtc - represented;
  }
  const check = getPartsInZone(guess);
  if (check.year !== target.year || check.month !== target.month || check.day !== target.day || check.hour !== target.hour || check.minute !== target.minute) return null;
  return Math.floor(guess / 1000);
}
async function ensureChat(env, chat) {
  if (!chat || !["group", "supergroup", "channel"].includes(chat.type)) return;
  await env.DB.prepare("INSERT OR IGNORE INTO chats(chat_id,title,created_at) VALUES(?,?,?)")
    .bind(String(chat.id), chat.title || chat.username || "", now()).run();
}
async function getWizard(env, userId) {
  return env.DB.prepare("SELECT step,data_json FROM wizard_sessions WHERE user_id=?").bind(String(userId)).first();
}
async function saveWizard(env, userId, step, data) {
  await env.DB.prepare(`INSERT INTO wizard_sessions(user_id,step,data_json,updated_at) VALUES(?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET step=excluded.step,data_json=excluded.data_json,updated_at=excluded.updated_at`)
    .bind(String(userId), step, JSON.stringify(data || {}), now()).run();
}
async function clearWizard(env, userId) {
  await env.DB.prepare("DELETE FROM wizard_sessions WHERE user_id=?").bind(String(userId)).run();
}

async function handleUpdate(update, env) {
  if (update.callback_query) return handleCallback(update.callback_query, env);
  const message = update.message;
  if (!message?.from || message.from.is_bot) return;
  const uid = String(message.from.id);
  const chatId = String(message.chat.id);
  const privateChat = message.chat.type === "private";
  if (!privateChat) await ensureChat(env, message.chat);

  const text = message.text || message.caption || "";
  if (privateChat && isAdmin(uid)) {
    const session = await getWizard(env, uid);
    if (session && !text.startsWith("/")) return processWizardMessage(message, env, session);
  }
  if (!text.startsWith("/")) return;

  const [rawCommand, ...args] = text.trim().split(/\s+/);
  const command = rawCommand.split("@")[0].toLowerCase();

  if (command === "/start") {
    const payload = args[0] || "";
    if (payload.startsWith("check_")) return verifyGiveawayResult(env, message, payload.slice(6));
    if (!isAdmin(uid)) return send(env, message.chat.id, "🐬 Привет! Этот бот выдаёт доступ к розыгрышам и модерации только организаторам. Проверить победу можно по кнопке «Проверить результаты» в публикации итогов. Удачи! 🐬");
    return send(env, message.chat.id, helpText());
  }

  // Остальным пользователям доступны только deep-link проверки результатов.
  if (!isAdmin(uid)) return send(env, message.chat.id, "🐬 Доступ к управлению ботом закрыт. Здесь можно только проверить результаты розыгрыша через кнопку в посте с итогами. 🐬");

  if (command === "/help" || command === "/guide") return send(env, message.chat.id, helpText());
  if (command === "/id") return send(env, message.chat.id, `🐬 Твой Telegram ID: <code>${esc(uid)}</code>\nID этого чата: <code>${esc(chatId)}</code>`);
  if (command === "/cancel") {
    await clearWizard(env, uid);
    return send(env, message.chat.id, "🐬 Текущий шаг отменён. Когда будешь готов, начни заново командой /newrz. 🐬");
  }

  if (command === "/newrz") {
    if (!privateChat) return send(env, message.chat.id, "🐬 Создание розыгрыша проходит в личных сообщениях. Напиши мне там /newrz. 🐬");
    await saveWizard(env, uid, "title", {});
    return send(env, message.chat.id, "🐬 Начинаем новый розыгрыш!\n\n1/7. Напиши **название розыгрыша или приз**:", { parse_mode: "Markdown" });
  }
  if (command === "/mylot" || command === "/my_lots") {
    if (!privateChat) return send(env, message.chat.id, "🐬 Список розыгрышей удобнее открыть в личных сообщениях командой /mylot. 🐬");
    return listGiveaways(env, message);
  }
  if (command === "/drun") {
    if (!privateChat) return send(env, message.chat.id, "🐬 Секретный выбор победителей доступен только в личных сообщениях. 🐬");
    return startDrawSelection(env, message, args);
  }
  if (command === "/giveaway") return createLegacyGiveaway(env, message, args);
  if (command === "/end_giveaway") return endGiveawayCommand(env, message, args);

  const moderationCommands = ["/warn", "/warns", "/unwarn", "/mute", "/unmute", "/ban", "/unban", "/kick"];
  if (!moderationCommands.includes(command)) return send(env, message.chat.id, "🐬 Не знаю такую команду. Открой /guide — там собраны команды и примеры. 🐬");
  if (privateChat) return send(env, message.chat.id, "🐬 Команды модерации нужно отправлять в группе ответом на сообщение участника. 🐬");

  const target = targetFromReply(message);
  if (!target) return send(env, message.chat.id, "🐬 Отправь команду ответом на сообщение участника — так я точно пойму, к кому применить действие.");
  if (!await isChatAdmin(env, chatId, uid)) return send(env, message.chat.id, "🐬 Ты должен быть администратором этого чата, чтобы применять наказания.");
  if (target.is_bot) return send(env, message.chat.id, "🐬 Ботов наказывать не будем 🙂");
  const targetId = String(target.id);
  const targetMember = await tg(env, "getChatMember", { chat_id: chatId, user_id: Number(targetId) });
  if (["creator", "administrator"].includes(targetMember.status)) return send(env, message.chat.id, "🐬 Нельзя наказать владельца или администратора чата.");
  const reason = args.join(" ").slice(0, 400);

  if (command === "/warn") {
    await env.DB.prepare("INSERT INTO warnings(chat_id,user_id,moderator_id,reason,created_at) VALUES(?,?,?,?,?)")
      .bind(chatId, targetId, uid, reason, now()).run();
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM warnings WHERE chat_id=? AND user_id=? AND active=1").bind(chatId, targetId).first();
    return send(env, message.chat.id, `🐬 Участнику <a href="tg://user?id=${targetId}">${esc(displayName(target))}</a> выдано предупреждение. Активных предупреждений: <b>${row.n}</b>.`);
  }
  if (command === "/warns") {
    const rows = await env.DB.prepare("SELECT reason,created_at FROM warnings WHERE chat_id=? AND user_id=? AND active=1 ORDER BY id DESC LIMIT 20").bind(chatId, targetId).all();
    const list = rows.results.map((row, i) => `${i + 1}. ${esc(row.reason || "Без причины")} — ${esc(formatDate(row.created_at))}`).join("\n");
    return send(env, message.chat.id, `🐬 Активные предупреждения: <b>${rows.results.length}</b>\n${list || "Пока чисто — предупреждений нет!"}`);
  }
  if (command === "/unwarn") {
    const row = await env.DB.prepare("SELECT id FROM warnings WHERE chat_id=? AND user_id=? AND active=1 ORDER BY id DESC LIMIT 1").bind(chatId, targetId).first();
    if (!row) return send(env, message.chat.id, "🐬 У этого участника нет активных предупреждений.");
    await env.DB.prepare("UPDATE warnings SET active=0 WHERE id=?").bind(row.id).run();
    return send(env, message.chat.id, "🐬 Последнее предупреждение снято. Ещё один шаг к спокойному чату! 🐬");
  }
  if (command === "/mute") {
    const duration = parseDuration(args[0]);
    if (!duration) return send(env, message.chat.id, "🐬 Формат: <code>/mute 15min флуд</code> или <code>/mute 2h спам</code>. Используй min, h, day, m (месяц), years.");
    if (duration > MAX_PUNISHMENT_SECONDS) return send(env, message.chat.id, "🐬 Telegram позволяет установить ограничение максимум примерно на 366 дней.");
    const until = now() + duration;
    const why = args.slice(1).join(" ").slice(0, 400);
    const chatInfo = await tg(env, "getChat", { chat_id: chatId });
    const restorePermissions = chatInfo.permissions || allPermissions();
    const permissions = {
      can_send_messages: false, can_send_audios: false, can_send_documents: false,
      can_send_photos: false, can_send_videos: false, can_send_video_notes: false,
      can_send_voice_notes: false, can_send_polls: false, can_send_other_messages: false,
      can_add_web_page_previews: false, can_react_to_messages: false
    };
    await tg(env, "restrictChatMember", { chat_id: chatId, user_id: Number(targetId), permissions, use_independent_chat_permissions: true, until_date: until });
    await env.DB.prepare("UPDATE punishments SET active=0 WHERE chat_id=? AND user_id=? AND kind='mute' AND active=1").bind(chatId, targetId).run();
    await env.DB.prepare("INSERT INTO punishments(chat_id,user_id,kind,reason,moderator_id,created_at,expires_at,active,telegram_applied,restore_permissions) VALUES(?,?,?,?,?,?,?,?,1,?)")
      .bind(chatId, targetId, "mute", why, uid, now(), until, 1, JSON.stringify(restorePermissions)).run();
    return send(env, message.chat.id, `🐬 <a href="tg://user?id=${targetId}">${esc(displayName(target))}</a> получил ограничение до <b>${esc(formatDate(until))}</b>.\nПричина: ${esc(why || "не указана")}`);
  }
  if (command === "/unmute") {
    const active = await env.DB.prepare("SELECT id,restore_permissions FROM punishments WHERE chat_id=? AND user_id=? AND kind='mute' AND active=1 ORDER BY id DESC LIMIT 1").bind(chatId, targetId).first();
    const chatInfo = await tg(env, "getChat", { chat_id: chatId });
    const restore = active?.restore_permissions ? JSON.parse(active.restore_permissions) : (chatInfo.permissions || allPermissions());
    await tg(env, "restrictChatMember", { chat_id: chatId, user_id: Number(targetId), permissions: restore, use_independent_chat_permissions: true });
    await env.DB.prepare("UPDATE punishments SET active=0 WHERE chat_id=? AND user_id=? AND kind='mute' AND active=1").bind(chatId, targetId).run();
    return send(env, message.chat.id, "🐬 Ограничение снято, права восстановлены. Добро пожаловать обратно к общению! 🐬");
  }
  if (command === "/ban") {
    let duration = null;
    let why = args.join(" ");
    if (args[0] && parseDuration(args[0])) { duration = parseDuration(args[0]); why = args.slice(1).join(" "); }
    if (duration && duration > MAX_PUNISHMENT_SECONDS) return send(env, message.chat.id, "🐬 Временная блокировка ограничена примерно 366 днями. Для постоянной блокировки используй /ban причина.");
    const until = duration ? now() + duration : 0;
    await tg(env, "banChatMember", { chat_id: chatId, user_id: Number(targetId), ...(duration ? { until_date: until } : {}), revoke_messages: false });
    await env.DB.prepare("UPDATE punishments SET active=0 WHERE chat_id=? AND user_id=? AND kind='ban' AND active=1").bind(chatId, targetId).run();
    await env.DB.prepare("INSERT INTO punishments(chat_id,user_id,kind,reason,moderator_id,created_at,expires_at,active,telegram_applied) VALUES(?,?,?,?,?,?,?,?,1)")
      .bind(chatId, targetId, "ban", why.slice(0, 400), uid, now(), duration ? until : null, 1).run();
    return send(env, message.chat.id, `🐬 Участник <a href="tg://user?id=${targetId}">${esc(displayName(target))}</a> заблокирован${duration ? ` до <b>${esc(formatDate(until))}</b>` : " навсегда"}.\nПричина: ${esc(why || "не указана")}`);
  }
  if (command === "/unban") {
    await tg(env, "unbanChatMember", { chat_id: chatId, user_id: Number(targetId), only_if_banned: true });
    await env.DB.prepare("UPDATE punishments SET active=0 WHERE chat_id=? AND user_id=? AND kind='ban' AND active=1").bind(chatId, targetId).run();
    return send(env, message.chat.id, "🐬 Блокировка снята. Участник может вернуться в чат.");
  }
  if (command === "/kick") {
    await tg(env, "banChatMember", { chat_id: chatId, user_id: Number(targetId) });
    await tg(env, "unbanChatMember", { chat_id: chatId, user_id: Number(targetId), only_if_banned: true });
    return send(env, message.chat.id, `🐬 ${esc(displayName(target))} удалён из чата. Дверь не заперта — при желании сможет вернуться.`);
  }
}

function allPermissions() {
  return {
    can_send_messages: true, can_send_audios: true, can_send_documents: true,
    can_send_photos: true, can_send_videos: true, can_send_video_notes: true,
    can_send_voice_notes: true, can_send_polls: true, can_send_other_messages: true,
    can_add_web_page_previews: true, can_react_to_messages: true,
    can_change_info: true, can_invite_users: true, can_pin_messages: true, can_manage_topics: true
  };
}
function helpText() {
  return `<b>🐬 DolphinHelp — памятка организатора</b>\n\n<b>🎁 Розыгрыши</b>\n/newrz — создать розыгрыш пошагово в личке.\n/mylot — открыть список своих розыгрышей и меню управления.\n/cancel — отменить текущий шаг создания или редактирования.\n/end_giveaway ID — завершить розыгрыш вручную (старый формат).\n/giveaway 2h 3 Приз — быстрый старый формат создания в текущем чате.\n\n<b>🛡 Модерация</b>\nВсе команды ниже отправляются ответом на сообщение нарушителя:\n/warn причина — выдать предупреждение.\n/warns — показать активные предупреждения.\n/unwarn — снять последнее предупреждение.\n/mute 15min причина — ограничить отправку сообщений.\n/unmute — снять ограничение.\n/ban 2day причина — временно заблокировать.\n/ban причина — заблокировать навсегда.\n/unban — снять блокировку.\n/kick — удалить участника без постоянного бана.\n\n<b>🧭 Служебное</b>\n/start или /guide — эта памятка.\n/id — показать Telegram ID пользователя и чата.\n\n<b>⏱ Форматы сроков</b>\n<code>15min</code> — 15 минут; <code>2h</code> — 2 часа; <code>7day</code> — 7 дней; <code>1m</code> — 1 месяц (30 дней); <code>1years</code> — 1 год.\n\n<b>📅 Даты розыгрыша</b>\nФормат: <code>дд.мм.гггг чч:мм</code>, например <code>27.12.2026 21:56</code>. Время указывается по часовому поясу <b>Europe/Vienna</b>.\n\n🐬 Управлять ботом могут только два назначенных организатора. Для модерации нужны права администратора чата, а для публикации розыгрыша бот должен быть администратором целевого чата или канала. Удачи и честных розыгрышей!`;
}

async function processWizardMessage(message, env, session) {
  const uid = String(message.from.id);
  const chatId = message.chat.id;
  const value = String(message.text || "").trim();
  const data = JSON.parse(session.data_json || "{}");
  if (!value) return send(env, chatId, "🐬 Пришли, пожалуйста, текстом — так я смогу сохранить этот шаг.");

  if (session.step === "title") {
    if (value.length < 2 || value.length > 180) return send(env, chatId, "🐬 Название должно быть от 2 до 180 символов. Попробуй ещё раз:");
    data.title = value;
    await saveWizard(env, uid, "style", data);
    return send(env, chatId, "🐬 2/7. Выбери цвет кнопки участия:", { reply_markup: { inline_keyboard: [
      [{ text: "🔵 Синий", style: "primary", callback_data: "wiz:style:primary" }],
      [{ text: "🟢 Зелёный", style: "success", callback_data: "wiz:style:success" }],
      [{ text: "🔴 Красный", style: "danger", callback_data: "wiz:style:danger" }]
    ] } });
  }
  if (session.step === "button_text") {
    if (value.length < 1 || value.length > 50) return send(env, chatId, "🐬 Текст кнопки должен быть от 1 до 50 символов. Например: 🎁 Участвовать");
    data.button_text = value;
    await saveWizard(env, uid, "winners", data);
    return send(env, chatId, "🐬 4/7. Сколько будет победителей? Напиши число от <b>1 до 100</b>:");
  }
  if (session.step === "winners") {
    const count = Number(value);
    if (!Number.isInteger(count) || count < 1 || count > 100) return send(env, chatId, "🐬 Нужно целое число от 1 до 100. Попробуй ещё раз:");
    data.winners_count = count;
    await saveWizard(env, uid, "starts_at", data);
    return send(env, chatId, "🐬 5/7. Когда опубликовать розыгрыш?\nФормат: <code>дд.мм.гггг чч:мм</code>\nНапример: <code>27.12.2026 21:56</code>. Время — Europe/Vienna.");
  }
  if (session.step === "starts_at") {
    const timestamp = parseLocalDateTime(value);
    if (!timestamp || timestamp <= now()) return send(env, chatId, "🐬 Не получилось распознать дату или время уже прошло. Пришли будущую дату в формате <code>27.12.2026 21:56</code>:");
    data.starts_at = timestamp;
    await saveWizard(env, uid, "ends_at", data);
    return send(env, chatId, "🐬 6/7. Когда завершить розыгрыш и выбрать победителей?\nПришли дату в том же формате: <code>27.12.2026 22:00</code>.");
  }
  if (session.step === "ends_at") {
    const timestamp = parseLocalDateTime(value);
    if (!timestamp || timestamp <= data.starts_at) return send(env, chatId, "🐬 Завершение должно быть позже публикации. Пришли дату и время ещё раз:");
    data.ends_at = timestamp;
    await saveWizard(env, uid, "target_chat", data);
    return send(env, chatId, "🐬 7/7. Куда публиковать розыгрыш? Пришли <b>ID группы/канала</b> или <b>@username публичного канала</b>.\n\nБот должен быть администратором с правом публиковать сообщения, а ты — администратором этого чата. ID можно посмотреть командой /id в нужной группе.");
  }
  if (session.step === "target_chat") return createGiveawayFromWizard(env, message, data, value);
  if (session.step.startsWith("lot_")) return processLotEditMessage(message, env, session, data, value);
  if (session.step === "draw_note") return send(env, chatId, "🐬 Для выбора участника используй кнопки со списком. Чтобы выйти, отправь /cancel.");
  return send(env, chatId, "🐬 Не удалось определить текущий шаг. Начни заново командой /newrz или отправь /cancel.");
}
async function createGiveawayFromWizard(env, message, data, targetInput) {
  let destination;
  try {
    destination = await tg(env, "getChat", { chat_id: targetInput });
    if (!["group", "supergroup", "channel"].includes(destination.type)) throw new Error("Нужно указать группу, супергруппу или канал.");
    const bot = await tg(env, "getMe", {});
    const botMember = await tg(env, "getChatMember", { chat_id: destination.id, user_id: bot.id });
    const ownerMember = await tg(env, "getChatMember", { chat_id: destination.id, user_id: Number(message.from.id) });
    if (!["creator", "administrator"].includes(botMember.status)) throw new Error("Сначала выдай боту права администратора в выбранном чате.");
    if (destination.type === "channel" && botMember.can_post_messages === false) throw new Error("У бота нет права публиковать сообщения в этом канале.");
    if (!["creator", "administrator"].includes(ownerMember.status)) throw new Error("Ты должен быть администратором выбранного чата или канала.");
  } catch (error) {
    return send(env, message.chat.id, `🐬 Не получилось проверить место публикации: ${esc(error.message || "ошибка Telegram")}.\nПроверь ID/@username и права администратора, затем пришли значение ещё раз.`);
  }

  const insert = await env.DB.prepare("INSERT INTO giveaways(chat_id,creator_id,prize,winners_count,starts_at,ends_at,created_at) VALUES(?,?,?,?,?,?,?)")
    .bind(String(destination.id), String(message.from.id), data.title, data.winners_count, data.starts_at, data.ends_at, now()).run();
  const giveawayId = Number(insert.meta.last_row_id);
  await env.DB.prepare("INSERT INTO giveaway_meta(giveaway_id,button_text,button_style,published,selected_winners_json) VALUES(?,?,?,?,?)")
    .bind(giveawayId, data.button_text, data.button_style || "primary", 0, "[]").run();
  await ensureChat(env, destination);
  await clearWizard(env, message.from.id);
  await send(env, message.chat.id,
    `🐬 <b>Розыгрыш #${giveawayId} готов!</b>\nНазвание: <b>${esc(data.title)}</b>\nПобедителей: <b>${data.winners_count}</b>\nПубликация: <b>${esc(formatDate(data.starts_at))}</b>\nЗавершение: <b>${esc(formatDate(data.ends_at))}</b>\nМесто: <b>${esc(destination.title || destination.username || destination.id)}</b>\n\nЯ опубликую пост автоматически в назначенное время. Заглянуть в управление можно через /mylot. 🐬`);
}

async function createLegacyGiveaway(env, message, args) {
  if (message.chat.type === "private") return send(env, message.chat.id, "🐬 Для нового розыгрыша используй пошаговую команду /newrz в личке.");
  if (!await isChatAdmin(env, String(message.chat.id), String(message.from.id))) return send(env, message.chat.id, "🐬 Для создания розыгрыша ты должен быть администратором этого чата.");
  const duration = parseDuration(args[0]);
  const winners = Number(args[1]);
  const prize = args.slice(2).join(" ").trim();
  if (!duration || duration < 60 || !Number.isInteger(winners) || winners < 1 || winners > 100 || prize.length < 2 || prize.length > 180) {
    return send(env, message.chat.id, "🐬 Старый формат: <code>/giveaway 2h 3 Приз</code>. Для гибкой настройки используй /newrz в личных сообщениях.");
  }
  const start = now();
  const end = start + duration;
  const result = await env.DB.prepare("INSERT INTO giveaways(chat_id,creator_id,prize,winners_count,starts_at,ends_at,created_at) VALUES(?,?,?,?,?,?,?)")
    .bind(String(message.chat.id), String(message.from.id), prize, winners, start, end, start).run();
  const id = Number(result.meta.last_row_id);
  await env.DB.prepare("INSERT INTO giveaway_meta(giveaway_id,button_text,button_style,published,selected_winners_json) VALUES(?,?,?,?,?)")
    .bind(id, "🎁 Участвовать", "success", 1, "[]").run();
  const post = await send(env, message.chat.id, giveawayPostText({ id, prize, winners_count: winners, ends_at: end }), { reply_markup: giveawayKeyboard(id, { button_text: "🎁 Участвовать", button_style: "success" }) });
  await env.DB.prepare("UPDATE giveaways SET message_id=? WHERE id=?").bind(post.message_id, id).run();
  return send(env, message.chat.id, `🐬 Быстрый розыгрыш #${id} создан! Итоги будут опубликованы автоматически. 🐬`);
}
function giveawayPostText(giveaway, meta = {}) {
  return `<b>🐬 РОЗЫГРЫШ #${giveaway.id}</b>\n\n🎁 <b>${esc(giveaway.prize)}</b>\n\n🏆 Победителей: <b>${giveaway.winners_count}</b>\n⏰ Завершение: <b>${esc(formatDate(giveaway.ends_at))}</b>\n\nНажми кнопку ниже, чтобы принять участие. Желаю удачи! 🐬`;
}
function giveawayKeyboard(id, meta = {}) {
  return { inline_keyboard: [[{ text: meta.button_text || "🎁 Участвовать", style: meta.button_style || "primary", callback_data: `join:${id}` }]] };
}

async function listGiveaways(env, message) {
  const rows = await env.DB.prepare("SELECT id,chat_id,prize,ends_at,starts_at,status,message_id FROM giveaways WHERE creator_id IN (?,?) ORDER BY id DESC LIMIT 30")
    .bind("8183675472", "8566684320").all();
  if (!rows.results.length) return send(env, message.chat.id, "🐬 Пока нет розыгрышей. Создать первый можно командой /newrz.");
  const keyboard = rows.results.map((lot) => [{
    text: `${lot.status === "active" ? "🟢" : "🏁"} #${lot.id} · ${String(lot.prize).slice(0, 32)}`,
    callback_data: `lot:view:${lot.id}`
  }]);
  return send(env, message.chat.id, "🐬 <b>Твои розыгрыши</b>\nВыбери один, чтобы открыть его настройки:", { reply_markup: { inline_keyboard: keyboard } });
}
async function getGiveaway(env, id) {
  return env.DB.prepare("SELECT * FROM giveaways WHERE id=?").bind(Number(id)).first();
}
async function getGiveawayMeta(env, id) {
  let row = await env.DB.prepare("SELECT * FROM giveaway_meta WHERE giveaway_id=?").bind(Number(id)).first();
  if (!row) {
    await env.DB.prepare("INSERT OR IGNORE INTO giveaway_meta(giveaway_id,button_text,button_style,published,selected_winners_json) VALUES(?,?,?,?,?)")
      .bind(Number(id), "🎁 Участвовать", "primary", 0, "[]").run();
    row = await env.DB.prepare("SELECT * FROM giveaway_meta WHERE giveaway_id=?").bind(Number(id)).first();
  }
  return row;
}
async function showGiveawayMenu(env, chatId, id) {
  const lot = await getGiveaway(env, id);
  if (!lot) return send(env, chatId, "🐬 Не нашёл такой розыгрыш. Обнови список командой /mylot.");
  const meta = await getGiveawayMeta(env, id) || {};
  const published = Boolean(lot.message_id);
  const text = `🐬 <b>Розыгрыш #${lot.id}</b>\nНазвание: <b>${esc(lot.prize)}</b>\nПобедителей: <b>${lot.winners_count}</b>\nПубликация: <b>${esc(formatDate(lot.starts_at))}</b>${published ? " (уже опубликован)" : " (запланирована)"}\nЗавершение: <b>${esc(formatDate(lot.ends_at))}</b>\nСтатус: <b>${lot.status === "active" ? "активен" : lot.status === "finished" ? "завершён" : "отменён"}</b>\nКнопка: ${esc(meta.button_text || "🎁 Участвовать")}\nЦвет: ${esc(meta.button_style || "primary")}`;
  const keyboard = [];
  if (lot.status === "active") {
    keyboard.push([{ text: "✏️ Изменить текст / название", callback_data: `lot:edittext:${id}` }]);
    keyboard.push([{ text: "🔤 Изменить текст кнопки", callback_data: `lot:editbutton:${id}` }]);
    keyboard.push([{ text: "🎨 Изменить цвет кнопки", callback_data: `lot:colors:${id}` }]);
    keyboard.push([{ text: "🏆 Изменить число победителей", callback_data: `lot:editwinners:${id}` }]);
    if (!published) keyboard.push([{ text: "📅 Изменить дату публикации", callback_data: `lot:editstart:${id}` }]);
    keyboard.push([{ text: "⏰ Изменить дату завершения", callback_data: `lot:editend:${id}` }]);
    keyboard.push([{ text: "👥 Посмотреть участников", callback_data: `lot:participants:${id}` }]);
    keyboard.push([{ text: "🏁 Завершить сейчас", callback_data: `lot:finish:${id}` }]);
  }
  keyboard.push([{ text: "↩️ К списку", callback_data: "lot:list" }]);
  return send(env, chatId, text, { reply_markup: { inline_keyboard: keyboard } });
}
async function beginLotEdit(env, query, type, id) {
  const lot = await getGiveaway(env, id);
  if (!lot || lot.status !== "active") return answerCb(env, query.id, "Этот розыгрыш уже недоступен для изменения.", true);
  if (type === "editstart" && lot.message_id) return answerCb(env, query.id, "Пост уже опубликован — время публикации изменить нельзя.", true);
  const config = {
    edittext: ["lot_text", "🐬 Напиши новый текст-название розыгрыша (до 180 символов):"],
    editbutton: ["lot_button", "🐬 Напиши новый текст кнопки участия (от 1 до 50 символов):"],
    editwinners: ["lot_winners", "🐬 Напиши новое количество победителей от 1 до 100:"],
    editstart: ["lot_start", "🐬 Пришли новую дату публикации в формате <code>дд.мм.гггг чч:мм</code> (Europe/Vienna):"],
    editend: ["lot_end", "🐬 Пришли новую дату завершения в формате <code>дд.мм.гггг чч:мм</code> (Europe/Vienna):"]
  }[type];
  await saveWizard(env, query.from.id, config[0], { lot_id: Number(id) });
  await answerCb(env, query.id, "Жду новое значение в личном чате с ботом.");
  return send(env, query.from.id, config[1]);
}
async function processLotEditMessage(message, env, session, data, value) {
  const lot = await getGiveaway(env, data.lot_id);
  if (!lot || lot.status !== "active") {
    await clearWizard(env, message.from.id);
    return send(env, message.chat.id, "🐬 Этот розыгрыш уже завершён или удалён. Вернись к списку через /mylot.");
  }
  if (session.step === "lot_text") {
    if (value.length < 2 || value.length > 180) return send(env, message.chat.id, "🐬 Текст должен быть от 2 до 180 символов. Попробуй ещё раз:");
    await env.DB.prepare("UPDATE giveaways SET prize=? WHERE id=?").bind(value, lot.id).run();
  } else if (session.step === "lot_button") {
    if (value.length < 1 || value.length > 50) return send(env, message.chat.id, "🐬 Текст кнопки должен быть от 1 до 50 символов. Попробуй ещё раз:");
    await env.DB.prepare("UPDATE giveaway_meta SET button_text=? WHERE giveaway_id=?").bind(value, lot.id).run();
  } else if (session.step === "lot_winners") {
    const count = Number(value);
    if (!Number.isInteger(count) || count < 1 || count > 100) return send(env, message.chat.id, "🐬 Нужно число от 1 до 100. Попробуй ещё раз:");
    await env.DB.prepare("UPDATE giveaways SET winners_count=? WHERE id=?").bind(count, lot.id).run();
    await env.DB.prepare("UPDATE giveaway_meta SET selected_winners_json='[]' WHERE giveaway_id=?").bind(lot.id).run();
  } else if (session.step === "lot_start") {
    const timestamp = parseLocalDateTime(value);
    if (!timestamp || timestamp <= now() || timestamp >= lot.ends_at) return send(env, message.chat.id, "🐬 Дата должна быть в будущем и раньше даты завершения. Формат: <code>27.12.2026 21:56</code>.");
    await env.DB.prepare("UPDATE giveaways SET starts_at=? WHERE id=?").bind(timestamp, lot.id).run();
  } else if (session.step === "lot_end") {
    const timestamp = parseLocalDateTime(value);
    if (!timestamp || timestamp <= Math.max(now(), lot.starts_at)) return send(env, message.chat.id, "🐬 Дата завершения должна быть в будущем и позже публикации. Попробуй ещё раз:");
    await env.DB.prepare("UPDATE giveaways SET ends_at=? WHERE id=?").bind(timestamp, lot.id).run();
  }
  await clearWizard(env, message.from.id);
  const updated = await getGiveaway(env, lot.id);
  if (updated.message_id) {
    const meta = await getGiveawayMeta(env, lot.id) || {};
    await tg(env, "editMessageText", {
      chat_id: updated.chat_id, message_id: updated.message_id,
      text: giveawayPostText(updated, meta), parse_mode: "HTML",
      reply_markup: giveawayKeyboard(updated.id, meta)
    }).catch((error) => console.error("giveaway_edit_post", lot.id, String(error.message || error).slice(0, 180)));
  }
  return send(env, message.chat.id, `🐬 Розыгрыш #${lot.id} обновлён. Новые настройки уже сохранены!`);
}
async function endGiveawayCommand(env, message, args) {
  const id = Number(args[0]);
  if (!Number.isInteger(id)) return send(env, message.chat.id, "🐬 Формат команды: <code>/end_giveaway ID</code>. Удобнее завершать через /mylot.");
  const lot = await getGiveaway(env, id);
  if (!lot) return send(env, message.chat.id, "🐬 Не нашёл такой розыгрыш.");
  if (!isAdmin(message.from.id)) return send(env, message.chat.id, "🐬 Недостаточно прав.");
  await finishGiveaway(env, lot, true);
}

async function startDrawSelection(env, message, args) {
  if (args[0]) {
    const id = Number(args[0]);
    const lot = await getGiveaway(env, id);
    if (!lot || lot.status !== "active") return send(env, message.chat.id, "🐬 Активный розыгрыш с таким ID не найден.");
    return showDrawParticipants(env, message.chat.id, id, 0);
  }
  const rows = await env.DB.prepare("SELECT id,prize,ends_at FROM giveaways WHERE status='active' ORDER BY id DESC LIMIT 30").all();
  if (!rows.results.length) return send(env, message.chat.id, "🐬 Сейчас нет активных розыгрышей для выбора победителя.");
  return send(env, message.chat.id, "🐬 <b>Скрытый выбор победителей</b>\nВыбери активный розыгрыш. Участники не увидят твой выбор до публикации результатов:", {
    reply_markup: { inline_keyboard: rows.results.map((lot) => [{ text: `🎯 #${lot.id} · ${String(lot.prize).slice(0, 35)}`, callback_data: `dr:page:${lot.id}:0` }]) }
  });
}
async function showDrawParticipants(env, chatId, id, page) {
  const lot = await getGiveaway(env, id);
  if (!lot || lot.status !== "active") return send(env, chatId, "🐬 Розыгрыш уже завершён или не найден.");
  const meta = await getGiveawayMeta(env, id) || {};
  const entries = await env.DB.prepare("SELECT user_id,username,display_name FROM giveaway_entries WHERE giveaway_id=? AND valid=1 ORDER BY joined_at ASC LIMIT 500").bind(id).all();
  if (!entries.results.length) return send(env, chatId, `🐬 В розыгрыше #${id} пока нет участников.`);
  const selected = JSON.parse(meta.selected_winners_json || "[]").map(String);
  const perPage = 15;
  const pageCount = Math.max(1, Math.ceil(entries.results.length / perPage));
  const safePage = Math.min(Math.max(0, Number(page) || 0), pageCount - 1);
  const current = entries.results.slice(safePage * perPage, (safePage + 1) * perPage);
  const keyboard = current.map((entry) => [{
    text: `${selected.includes(String(entry.user_id)) ? "✅" : "▫️"} ${String(entry.display_name).slice(0, 36)}${entry.username ? ` (@${entry.username})` : ""}`,
    callback_data: `dr:pick:${id}:${entry.user_id}:${safePage}`
  }]);
  const controls = [];
  if (safePage > 0) controls.push({ text: "⬅️", callback_data: `dr:page:${id}:${safePage - 1}` });
  controls.push({ text: `${safePage + 1}/${pageCount}`, callback_data: `dr:page:${id}:${safePage}` });
  if (safePage + 1 < pageCount) controls.push({ text: "➡️", callback_data: `dr:page:${id}:${safePage + 1}` });
  keyboard.push(controls);
  keyboard.push([{ text: "✅ Сохранить выбор", callback_data: `dr:done:${id}` }]);
  return send(env, chatId, `🐬 <b>Тихий выбор — розыгрыш #${id}</b>\nВсего участников: ${entries.results.length}\nНужно выбрать победителей: <b>${lot.winners_count}</b>\nУже выбрано: <b>${selected.length}</b>\n\nНажимай на участников, чтобы добавить или убрать отметку. Выбор увидят только организаторы.`, { reply_markup: { inline_keyboard: keyboard } });
}
async function toggleDrawWinner(env, query, id, userId, page) {
  const lot = await getGiveaway(env, id);
  if (!lot || lot.status !== "active") return answerCb(env, query.id, "Розыгрыш уже завершён.", true);
  const entry = await env.DB.prepare("SELECT user_id FROM giveaway_entries WHERE giveaway_id=? AND user_id=? AND valid=1").bind(id, String(userId)).first();
  if (!entry) return answerCb(env, query.id, "Участник не найден в списке.", true);
  const meta = await getGiveawayMeta(env, id) || {};
  const selected = JSON.parse(meta.selected_winners_json || "[]").map(String);
  const normalized = String(userId);
  if (selected.includes(normalized)) selected.splice(selected.indexOf(normalized), 1);
  else {
    if (selected.length >= Number(lot.winners_count)) return answerCb(env, query.id, `Можно выбрать максимум ${lot.winners_count}.`, true);
    selected.push(normalized);
  }
  await env.DB.prepare("UPDATE giveaway_meta SET selected_winners_json=? WHERE giveaway_id=?").bind(JSON.stringify(selected), id).run();
  await answerCb(env, query.id, selected.includes(normalized) ? "Участник отмечен." : "Отметка снята.");
  return showDrawParticipants(env, query.message.chat.id, id, page);
}
async function confirmDrawSelection(env, query, id) {
  const lot = await getGiveaway(env, id);
  if (!lot || lot.status !== "active") return answerCb(env, query.id, "Розыгрыш уже завершён.", true);
  const meta = await getGiveawayMeta(env, id) || {};
  const selected = JSON.parse(meta.selected_winners_json || "[]");
  if (selected.length !== Number(lot.winners_count)) return answerCb(env, query.id, `Нужно выбрать ровно ${lot.winners_count}. Сейчас выбрано: ${selected.length}.`, true);
  await answerCb(env, query.id, "Выбор сохранён. Участники его не увидят.");
  return send(env, query.from.id, `🐬 Выбор для розыгрыша #${id} сохранён. Победители будут объявлены только после завершения розыгрыша. 🐬`);
}

async function handleCallback(query, env) {
  const data = String(query.data || "");
  const message = query.message;
  const userId = String(query.from.id);

  if (data.startsWith("join:")) {
    const match = /^join:(\d+)$/.exec(data);
    if (!match || !message) return answerCb(env, query.id, "Неизвестное действие.", true);
    const id = Number(match[1]);
    const lot = await getGiveaway(env, id);
    if (!lot || lot.status !== "active" || lot.ends_at <= now()) return answerCb(env, query.id, "Этот розыгрыш уже завершён.", true);
    if (lot.starts_at > now() || !lot.message_id) return answerCb(env, query.id, "Розыгрыш ещё не опубликован. Загляни чуть позже!", true);
    if (String(lot.chat_id) !== String(message.chat.id)) return answerCb(env, query.id, "Это кнопка другого чата.", true);
    const required = JSON.parse(lot.required_chats || "[]");
    for (const chat of required) {
      try {
        const member = await tg(env, "getChatMember", { chat_id: chat, user_id: query.from.id });
        if (["left", "kicked"].includes(member.status)) return answerCb(env, query.id, "Сначала подпишись на все обязательные каналы.", true);
      } catch {
        return answerCb(env, query.id, "Не удалось проверить подписку. Попробуй позже.", true);
      }
    }
    await env.DB.prepare("INSERT OR IGNORE INTO giveaway_entries(giveaway_id,user_id,username,display_name,joined_at) VALUES(?,?,?,?,?)")
      .bind(id, userId, query.from.username || null, displayName(query.from), now()).run();
    return answerCb(env, query.id, "🐬 Готово! Ты участвуешь. Удачи! 🐬");
  }

  if (!isAdmin(userId)) return answerCb(env, query.id, "Управление доступно только организаторам.", true);
  if (data.startsWith("wiz:style:")) {
    const style = data.split(":")[2];
    if (!["primary", "success", "danger"].includes(style)) return answerCb(env, query.id, "Неизвестный цвет.", true);
    const session = await getWizard(env, userId);
    if (!session || session.step !== "style") return answerCb(env, query.id, "Этот шаг уже неактуален. Начни заново через /newrz.", true);
    const payload = JSON.parse(session.data_json || "{}");
    payload.button_style = style;
    await saveWizard(env, userId, "button_text", payload);
    await answerCb(env, query.id, "Цвет сохранён.");
    return send(env, userId, "🐬 3/7. Какой текст написать на кнопке участия? Например: 🎁 Участвовать или 🐬 Я в деле");
  }
  if (data === "lot:list") {
    await answerCb(env, query.id, "Открываю список.");
    return listGiveaways(env, { from: query.from, chat: { id: query.from.id } });
  }
  let match = /^lot:view:(\d+)$/.exec(data);
  if (match) {
    await answerCb(env, query.id, "Настройки розыгрыша.");
    return showGiveawayMenu(env, query.from.id, Number(match[1]));
  }
  match = /^lot:(edittext|editbutton|editwinners|editstart|editend):(\d+)$/.exec(data);
  if (match) return beginLotEdit(env, query, match[1], Number(match[2]));
  match = /^lot:colors:(\d+)$/.exec(data);
  if (match) {
    const lot = await getGiveaway(env, Number(match[1]));
    if (!lot || lot.status !== "active") return answerCb(env, query.id, "Розыгрыш уже завершён.", true);
    await answerCb(env, query.id, "Выбери новый цвет кнопки.");
    return send(env, query.from.id, `🐬 Выбери цвет кнопки для розыгрыша #${match[1]}:`, { reply_markup: { inline_keyboard: [
      [{ text: "🔵 Синий", style: "primary", callback_data: `lot:color:${match[1]}:primary` }],
      [{ text: "🟢 Зелёный", style: "success", callback_data: `lot:color:${match[1]}:success` }],
      [{ text: "🔴 Красный", style: "danger", callback_data: `lot:color:${match[1]}:danger` }]
    ] } });
  }
  match = /^lot:color:(\d+):(primary|success|danger)$/.exec(data);
  if (match) {
    const lot = await getGiveaway(env, Number(match[1]));
    if (!lot || lot.status !== "active") return answerCb(env, query.id, "Розыгрыш уже завершён.", true);
    await env.DB.prepare("UPDATE giveaway_meta SET button_style=? WHERE giveaway_id=?").bind(match[2], lot.id).run();
    const updated = await getGiveawayMeta(env, lot.id) || {};
    if (lot.message_id) await tg(env, "editMessageText", { chat_id: lot.chat_id, message_id: lot.message_id, text: giveawayPostText(lot, updated), parse_mode: "HTML", reply_markup: giveawayKeyboard(lot.id, updated) });
    await answerCb(env, query.id, "Цвет кнопки сохранён.");
    return send(env, query.from.id, `🐬 Цвет кнопки розыгрыша #${lot.id} обновлён!`);
  }
  match = /^lot:participants:(\d+)$/.exec(data);
  if (match) {
    await answerCb(env, query.id, "Собираю список участников.");
    const rows = await env.DB.prepare("SELECT display_name,username FROM giveaway_entries WHERE giveaway_id=? AND valid=1 ORDER BY joined_at ASC LIMIT 50").bind(Number(match[1])).all();
    const list = rows.results.map((row, i) => `${i + 1}. ${esc(row.display_name)}${row.username ? ` (@${esc(row.username)})` : ""}`).join("\n");
    return send(env, query.from.id, `🐬 <b>Участники розыгрыша #${match[1]}</b>\n${list || "Пока участников нет."}`);
  }
  match = /^lot:finish:(\d+)$/.exec(data);
  if (match) {
    const lot = await getGiveaway(env, Number(match[1]));
    if (!lot) return answerCb(env, query.id, "Розыгрыш не найден.", true);
    await answerCb(env, query.id, "Завершаю и публикую результаты…");
    return finishGiveaway(env, lot, true);
  }
  match = /^dr:page:(\d+):(\d+)$/.exec(data);
  if (match) {
    await answerCb(env, query.id, "Список участников.");
    return showDrawParticipants(env, query.from.id, Number(match[1]), Number(match[2]));
  }
  match = /^dr:pick:(\d+):(\d+):(\d+)$/.exec(data);
  if (match) return toggleDrawWinner(env, query, Number(match[1]), match[2], Number(match[3]));
  match = /^dr:done:(\d+)$/.exec(data);
  if (match) return confirmDrawSelection(env, query, Number(match[1]));
  return answerCb(env, query.id, "Неизвестное действие.", true);
}

async function publishGiveaway(env, lot) {
  const current = await getGiveaway(env, lot.id);
  if (!current || current.status !== "active" || current.message_id || current.starts_at > now()) return;
  const meta = await getGiveawayMeta(env, current.id) || {};
  const post = await send(env, current.chat_id, giveawayPostText(current, meta), { reply_markup: giveawayKeyboard(current.id, meta) });
  await env.DB.prepare("UPDATE giveaways SET message_id=? WHERE id=? AND message_id IS NULL").bind(post.message_id, current.id).run();
  await env.DB.prepare("UPDATE giveaway_meta SET published=1 WHERE giveaway_id=?").bind(current.id).run();
}
function randomIndex(max) {
  const range = 0x100000000;
  const limit = range - (range % max);
  const values = new Uint32Array(1);
  do { crypto.getRandomValues(values); } while (values[0] >= limit);
  return values[0] % max;
}
async function finishGiveaway(env, lot, manual = false) {
  const current = await getGiveaway(env, lot.id);
  if (!current || current.status !== "active") return;
  if (!manual && current.ends_at > now()) return;
  if (!current.message_id && current.starts_at <= now()) {
    try { await publishGiveaway(env, current); } catch (error) { console.error("giveaway_publish_before_finish", current.id, String(error.message || error).slice(0, 180)); }
  }
  const entries = await env.DB.prepare("SELECT user_id,username,display_name FROM giveaway_entries WHERE giveaway_id=? AND valid=1").bind(current.id).all();
  const pool = [...entries.results];
  const meta = await getGiveawayMeta(env, current.id) || {};
  const presetIds = JSON.parse(meta.selected_winners_json || "[]").map(String);
  let winners = [];
  if (presetIds.length === Number(current.winners_count)) {
    winners = presetIds.map((id) => pool.find((entry) => String(entry.user_id) === id)).filter(Boolean);
  }
  if (winners.length !== Number(current.winners_count)) {
    winners = [];
    while (pool.length && winners.length < current.winners_count) winners.push(pool.splice(randomIndex(pool.length), 1)[0]);
  }
  const resultJson = JSON.stringify(winners);
  const claimed = await env.DB.prepare("UPDATE giveaways SET status='finished',result_json=? WHERE id=? AND status='active'").bind(resultJson, current.id).run();
  if (!claimed.meta.changes) return;

  const resultsLines = winners.map((winner, index) => {
    const username = winner.username ? `@${winner.username}` : "—";
    return `${index + 1} | ${winner.display_name} | ${username}`;
  });
  const resultsText = winners.length
    ? `<b>🐬 Результаты розыгрыша #${current.id}</b>\n🎁 Приз: <b>${esc(current.prize)}</b>\n\n<b>Победители:</b>\n<pre>${esc(`Место | Имя | Username\n${resultsLines.join("\n")}`)}</pre>\n\nПоздравляем победителей! А всем остальным спасибо за участие — впереди ещё много розыгрышей. 🐬`
    : `<b>🐬 Розыгрыш #${current.id} завершён</b>\n🎁 Приз: <b>${esc(current.prize)}</b>\n\nУчастников не оказалось, поэтому победители не определены. Спасибо, что заглянули! 🐬`;

  try {
    if (current.message_id) {
      await tg(env, "editMessageText", {
        chat_id: current.chat_id, message_id: current.message_id,
        text: `<b>🐬 Розыгрыш #${current.id} завершён</b>\n\n🎁 ${esc(current.prize)}\n\nРезультаты опубликованы отдельным сообщением. Спасибо за участие!`,
        parse_mode: "HTML", reply_markup: { inline_keyboard: [] }
      }).catch(() => {});
    }
    let replyMarkup;
    if (winners.length) {
      const bot = await tg(env, "getMe", {});
      replyMarkup = { inline_keyboard: [[{ text: "🔎 Проверить результаты", url: `https://t.me/${bot.username}?start=check_${current.id}`, style: "primary" }]] };
    }
    const resultPost = await send(env, current.chat_id, resultsText, replyMarkup ? { reply_markup: replyMarkup } : {});
    await env.DB.prepare("UPDATE giveaway_meta SET result_message_id=?,published=1 WHERE giveaway_id=?").bind(resultPost.message_id, current.id).run();
  } catch (error) {
    await env.DB.prepare("UPDATE giveaways SET status='active',result_json=NULL WHERE id=? AND status='finished'").bind(current.id).run();
    console.error("giveaway_result_publish", current.id, String(error.message || error).slice(0, 300));
  }
}
async function verifyGiveawayResult(env, message, rawId) {
  if (message.chat.type !== "private") return send(env, message.chat.id, "🐬 Проверка результата работает в личных сообщениях. Нажми кнопку «Проверить результаты» ещё раз и открой бота в личке.");
  const id = Number(rawId);
  if (!Number.isInteger(id) || id < 1) return send(env, message.chat.id, "🐬 Не удалось распознать номер розыгрыша. Открой кнопку проверки из поста с результатами.");
  const lot = await getGiveaway(env, id);
  if (!lot || lot.status !== "finished" || !lot.result_json) return send(env, message.chat.id, "🐬 Результаты этого розыгрыша ещё не опубликованы или розыгрыш не найден. Проверь номер и попробуй позже.");
  const winners = JSON.parse(lot.result_json || "[]");
  const won = winners.some((winner) => String(winner.user_id) === String(message.from.id));
  if (won) return send(env, message.chat.id, "✅ Поздравляем, ты входишь в список победителей! 🗹\n\n🐬 Сохрани это сообщение и свяжись с организатором, чтобы получить приз. Поздравляем! 🐬");
  return send(env, message.chat.id, "❌ К сожалению, ты не входишь в список победителей. Следи за следующими розыгрышами — возможно, удача улыбнётся тебе в следующий раз! 🐬");
}

async function runMaintenance(env) {
  const timestamp = now();
  const duePunishments = await env.DB.prepare("SELECT * FROM punishments WHERE active=1 AND expires_at IS NOT NULL AND expires_at<=? LIMIT 50").bind(timestamp).all();
  for (const punishment of duePunishments.results) {
    try {
      if (punishment.kind === "mute") {
        const chatInfo = await tg(env, "getChat", { chat_id: punishment.chat_id });
        const restore = punishment.restore_permissions ? JSON.parse(punishment.restore_permissions) : (chatInfo.permissions || allPermissions());
        await tg(env, "restrictChatMember", { chat_id: punishment.chat_id, user_id: Number(punishment.user_id), permissions: restore, use_independent_chat_permissions: true });
      }
      if (punishment.kind === "ban") await tg(env, "unbanChatMember", { chat_id: punishment.chat_id, user_id: Number(punishment.user_id), only_if_banned: true });
      await env.DB.prepare("UPDATE punishments SET active=0 WHERE id=? AND active=1").bind(punishment.id).run();
    } catch (error) {
      console.error("expiry_retry", punishment.id, String(error.message || error).slice(0, 180));
    }
  }

  // Сначала публикуем запланированные розыгрыши, затем проверяем завершение.
  const toPublish = await env.DB.prepare("SELECT * FROM giveaways WHERE status='active' AND message_id IS NULL AND starts_at<=? ORDER BY starts_at LIMIT 25").bind(timestamp).all();
  for (const lot of toPublish.results) {
    try { await publishGiveaway(env, lot); }
    catch (error) { console.error("giveaway_publish", lot.id, String(error.message || error).slice(0, 200)); }
  }
  const dueLots = await env.DB.prepare("SELECT * FROM giveaways WHERE status='active' AND ends_at<=? LIMIT 25").bind(timestamp).all();
  for (const lot of dueLots.results) {
    try { await finishGiveaway(env, lot, false); }
    catch (error) { console.error("giveaway_finish", lot.id, String(error.message || error).slice(0, 220)); }
  }
  await env.DB.prepare("DELETE FROM processed_updates WHERE processed_at<?").bind(timestamp - 7 * 86400).run();
  await env.DB.prepare("DELETE FROM wizard_sessions WHERE updated_at<?").bind(timestamp - 3 * 86400).run();
}
