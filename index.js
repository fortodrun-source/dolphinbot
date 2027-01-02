const ADMIN_IDS = new Set(["8183675472", "8566684320"]);
const MAX_PUNISHMENT_SECONDS = 366 * 86400;
const DEFAULT_TIME_ZONE = "Europe/Moscow";
const FAR_FUTURE_TIMESTAMP = 4102444800; // 2100-01-01 UTC
const API = (env) => `https://api.telegram.org/bot${env.BOT_TOKEN}`;
let extensionSchemaReady = false;
let extensionSchemaPromise = null;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return json({ ok: true, service: "DolphinHelp", version: "0.8.0" });
    if (url.pathname === "/app") return Response.redirect(url.origin + "/app/", 302);
    if (url.pathname.startsWith("/app/")) {
      if (!env.ASSETS) return new Response("Mini App assets are not configured", { status: 503 });
      return env.ASSETS.fetch(request);
    }
    if (url.pathname === "/api/miniapp/state" || url.pathname === "/api/miniapp/join") return handleMiniAppApi(request, env, url.pathname);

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
        allowed_updates: ["message", "callback_query", "pre_checkout_query", "my_chat_member", "chat_member"]
      });
      return json(result);
    }

    if (url.pathname !== "/telegram" || request.method !== "POST") return new Response("Not found", { status: 404 });
    if (!safeEqual(request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "", env.WEBHOOK_SECRET || "")) return new Response("Forbidden", { status: 403 });
    const update = await request.json().catch(() => null);
    if (!update || typeof update.update_id !== "number") return new Response("Bad Request", { status: 400 });

    // Telegram requires pre_checkout_query to be answered within 10 seconds.
    // Handle it before schema checks and update de-duplication to minimize latency.
    if (update.pre_checkout_query) {
      const query = update.pre_checkout_query;
      try {
        const payload = String(query.invoice_payload || "");
        const row = await env.DB.prepare("SELECT user_id,status,amount FROM win_payments WHERE payload=? UNION ALL SELECT user_id,status,amount FROM casino_topups WHERE payload=? LIMIT 1").bind(payload, payload).first();
        const valid = row && String(row.user_id) === String(query.from.id) && row.status === "pending" && Number(row.amount) === Number(query.total_amount) && query.currency === "XTR";
        await tg(env, "answerPreCheckoutQuery", { pre_checkout_query_id: query.id, ok: !!valid, ...(!valid ? { error_message: "Счёт устарел или не найден. Отправь /win ещё раз." } : {}) });
      } catch (error) {
        console.error("pre_checkout_failed", String(error?.stack || error?.message || error).slice(0, 500));
        try {
          await tg(env, "answerPreCheckoutQuery", { pre_checkout_query_id: query.id, ok: false, error_message: "Временная ошибка проверки. Отправь /win ещё раз." });
        } catch (answerError) {
          console.error("pre_checkout_reject_failed", String(answerError?.message || answerError).slice(0, 250));
        }
      }
      return new Response("OK");
    }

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
      try {
        await ensureExtendedSchema(env);
        await runMaintenance(env);
        console.log("maintenance_complete", { cron: controller.cron, scheduledTime: controller.scheduledTime });
      } catch (error) {
        console.error("maintenance_failed", String(error?.stack || error?.message || error).slice(0, 700));
        throw error;
      }
    })());
  }
};

async function ensureExtendedSchema(env) {
  if (extensionSchemaReady) return;
  if (extensionSchemaPromise) return extensionSchemaPromise;
  extensionSchemaPromise = (async () => {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS win_settings (setting TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at INTEGER NOT NULL)`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS win_payments (
    payload TEXT PRIMARY KEY,user_id TEXT NOT NULL,chat_id TEXT NOT NULL,username TEXT,display_name TEXT NOT NULL,
    amount INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'pending',created_at INTEGER NOT NULL,paid_at INTEGER,won INTEGER
  )`).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_win_payments_user ON win_payments(user_id,created_at)").run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS casino_settings (
    setting TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS casino_wallets (
    user_id TEXT PRIMARY KEY,balance INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS casino_topups (
    payload TEXT PRIMARY KEY,user_id TEXT NOT NULL,amount INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,paid_at INTEGER,charge_id TEXT
  )`).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_casino_topups_user ON casino_topups(user_id,created_at)").run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS casino_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,user_id TEXT NOT NULL,delta INTEGER NOT NULL,kind TEXT NOT NULL,
    reference TEXT NOT NULL,details TEXT NOT NULL DEFAULT '',created_at INTEGER NOT NULL,UNIQUE(kind,reference)
  )`).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_casino_ledger_user ON casino_ledger(user_id,created_at)").run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS casino_rounds (
    id TEXT PRIMARY KEY,user_id TEXT NOT NULL,chat_id TEXT NOT NULL,game TEXT NOT NULL,bet INTEGER NOT NULL,
    payout INTEGER NOT NULL,outcome TEXT NOT NULL,created_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_casino_rounds_user ON casino_rounds(user_id,created_at)").run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS casino_chat_settings (
    chat_id TEXT PRIMARY KEY,enabled INTEGER NOT NULL DEFAULT 0,updated_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS casino_players (
    user_id TEXT PRIMARY KEY,accepted_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS bot_feature_flags (
    flag TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS giveaway_meta (
    giveaway_id INTEGER PRIMARY KEY,
    button_text TEXT NOT NULL DEFAULT '🎁 Участвовать',
    button_style TEXT NOT NULL DEFAULT 'primary' CHECK(button_style IN ('primary','success','danger')),
    published INTEGER NOT NULL DEFAULT 0,
    selected_winners_json TEXT NOT NULL DEFAULT '[]',
    result_message_id INTEGER,
    post_type TEXT NOT NULL DEFAULT 'text',
    FOREIGN KEY(giveaway_id) REFERENCES giveaways(id) ON DELETE CASCADE
  )`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS wizard_sessions (
    user_id TEXT PRIMARY KEY,
    step TEXT NOT NULL,
    data_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL
  )`).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_wizard_updated ON wizard_sessions(updated_at)").run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS member_stats (
    chat_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    username TEXT,
    message_count INTEGER NOT NULL DEFAULT 0,
    joined_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    join_date_known INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(chat_id,user_id)
  )`).run();
  const memberStatColumns = await env.DB.prepare("PRAGMA table_info(member_stats)").all();
  const existingMemberStatColumns = new Set((memberStatColumns.results || []).map((column) => column.name));
  if (!existingMemberStatColumns.has("join_date_known")) {
    await env.DB.prepare("ALTER TABLE member_stats ADD COLUMN join_date_known INTEGER NOT NULL DEFAULT 0").run();
  }
  const giveawayColumns = await env.DB.prepare("PRAGMA table_info(giveaways)").all();
  const existingGiveawayColumns = new Set((giveawayColumns.results || []).map((column) => column.name));
  if (!existingGiveawayColumns.has("finish_mode")) await env.DB.prepare("ALTER TABLE giveaways ADD COLUMN finish_mode TEXT NOT NULL DEFAULT 'time'").run();
  if (!existingGiveawayColumns.has("target_participants")) await env.DB.prepare("ALTER TABLE giveaways ADD COLUMN target_participants INTEGER").run();
  const metaColumns = await env.DB.prepare("PRAGMA table_info(giveaway_meta)").all();
  const existingMetaColumns = new Set((metaColumns.results || []).map((column) => column.name));
  if (!existingMetaColumns.has("post_type")) await env.DB.prepare("ALTER TABLE giveaway_meta ADD COLUMN post_type TEXT NOT NULL DEFAULT 'text'").run();
  if (!existingMetaColumns.has("description")) await env.DB.prepare("ALTER TABLE giveaway_meta ADD COLUMN description TEXT NOT NULL DEFAULT ''").run();
  if (!existingMetaColumns.has("media_type")) await env.DB.prepare("ALTER TABLE giveaway_meta ADD COLUMN media_type TEXT").run();
  if (!existingMetaColumns.has("media_file_id")) await env.DB.prepare("ALTER TABLE giveaway_meta ADD COLUMN media_file_id TEXT").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_giveaways_participant_due ON giveaways(status,finish_mode,target_participants)").run();
  extensionSchemaReady = true;
  })();
  try { await extensionSchemaPromise; }
  finally { extensionSchemaPromise = null; }
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}
function now() { return Math.floor(Date.now() / 1000); }

function miniAppJson(data, status = 200) {
  return new Response(JSON.stringify(data), { status: status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}
async function verifyMiniAppInitData(raw, env) {
  if (!raw || !env.BOT_TOKEN) throw new Error("Telegram session is missing.");
  const params = new URLSearchParams(raw);
  const receivedHash = String(params.get("hash") || "").toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(receivedHash)) throw new Error("Invalid Telegram signature.");
  const checkString = Array.from(params.entries()).filter(([key]) => key !== "hash").sort(([a],[b]) => a.localeCompare(b)).map(([key,value]) => key + "=" + value).join("\n");
  const encoder = new TextEncoder();
  const webAppKey = await crypto.subtle.importKey("raw", encoder.encode("WebAppData"), { name:"HMAC", hash:"SHA-256" }, false, ["sign"]);
  const secretKeyBytes = await crypto.subtle.sign("HMAC", webAppKey, encoder.encode(env.BOT_TOKEN));
  const signingKey = await crypto.subtle.importKey("raw", secretKeyBytes, { name:"HMAC", hash:"SHA-256" }, false, ["sign"]);
  const calculated = await crypto.subtle.sign("HMAC", signingKey, encoder.encode(checkString));
  const calculatedHash = Array.from(new Uint8Array(calculated), byte => byte.toString(16).padStart(2,"0")).join("");
  if (!safeEqual(receivedHash, calculatedHash)) throw new Error("Telegram signature check failed.");
  const authDate = Number(params.get("auth_date"));
  if (!Number.isInteger(authDate) || authDate > now()+60 || now()-authDate > 86400) throw new Error("Telegram session expired. Reopen the Mini App.");
  let user;
  try { user = JSON.parse(params.get("user") || "null"); } catch { user = null; }
  if (!user || !Number.isSafeInteger(Number(user.id)) || Number(user.id)<=0) throw new Error("Telegram user is missing.");
  return { user:user, startParam:String(params.get("start_param") || "") };
}
async function resolveRequiredChannels(env, raw) {
  const value=String(raw || "").trim();
  if (!value || /^(нет|нету|пропустить|skip|none|-)$/i.test(value)) return [];
  const inputs=value.split(/[\s,;]+/).filter(Boolean);
  if (!inputs.length) return [];
  if (inputs.length>10) throw new Error("Можно добавить не более 10 обязательных каналов.");
  const bot=await tg(env,"getMe",{});
  const ids=[];
  for (const input of inputs) {
    if (!/^@[A-Za-z0-9_]{5,32}$/.test(input) && !/^-100[0-9]{5,}$/.test(input)) throw new Error("Укажи @username публичного канала или ID приватного канала вида -1001234567890.");
    const chat=await tg(env,"getChat",{chat_id:input});
    if (!["channel","supergroup"].includes(chat.type)) throw new Error(input+" — это не канал или супергруппа.");
    const botMember=await tg(env,"getChatMember",{chat_id:chat.id,user_id:bot.id});
    if (!["creator","administrator"].includes(botMember.status)) throw new Error("Сначала добавь бота администратором в "+(chat.title || input)+".");
    if (!chat.username && !chat.invite_link) throw new Error("У приватного канала "+(chat.title || input)+" нет ссылки-приглашения, которую бот может показать участнику.");
    ids.push(String(chat.id));
  }
  return [...new Set(ids)];
}
async function getMiniAppChannelStatus(env, requiredIds, userId) {
  const channels=[];
  for (const rawId of requiredIds) {
    const chat=await tg(env,"getChat",{chat_id:rawId});
    const member=await tg(env,"getChatMember",{chat_id:rawId,user_id:Number(userId)});
    const subscribed=["creator","administrator","member"].includes(member.status) || (member.status==="restricted" && member.is_member===true);
    const channelUrl=chat.username ? "https://t.me/"+chat.username : (chat.invite_link || null);
    channels.push({id:String(chat.id),title:chat.title || chat.username || "Канал",url:channelUrl,subscribed:subscribed});
  }
  return channels;
}
async function miniAppGiveawayState(env, giveawayId, user, register) {
  let lot=await getGiveaway(env,giveawayId);
  if (!lot) return {status:"not_found",message:"Розыгрыш не найден."};
  if (lot.status==="active" && (Number(lot.starts_at)>now() || !lot.message_id)) {
    return {status:"scheduled",prize:lot.prize,startsAt:Number(lot.starts_at),message:"Розыгрыш ещё не опубликован. Загляни чуть позже! 🐬"};
  }
  if (lot.status==="active") {
    let shouldFinish=lot.finish_mode==="time" && Number(lot.ends_at)<=now();
    if (lot.finish_mode==="participants") {
      const count=await env.DB.prepare("SELECT COUNT(*) AS n FROM giveaway_entries WHERE giveaway_id=? AND valid=1").bind(lot.id).first();
      shouldFinish=Number(count && count.n || 0)>=Number(lot.target_participants || 0);
    }
    if (shouldFinish) { await finishGiveaway(env,lot,false); lot=await getGiveaway(env,giveawayId); }
  }
  if (lot && lot.status==="finished") {
    const bot=await tg(env,"getMe",{});
    return {status:"finished",giveawayId:Number(lot.id),prize:lot.prize,botUsername:bot.username};
  }
  if (!lot || lot.status!=="active") return {status:"cancelled",prize:lot && lot.prize || ""};
  const existing=await env.DB.prepare("SELECT user_id FROM giveaway_entries WHERE giveaway_id=? AND user_id=? AND valid=1").bind(lot.id,String(user.id)).first();
  if (existing) return {status:"joined",giveawayId:Number(lot.id),prize:lot.prize};
  let requiredIds=[];
  try { requiredIds=JSON.parse(lot.required_chats || "[]").map(String); } catch { requiredIds=[]; }
  let channels=[];
  try { channels=await getMiniAppChannelStatus(env,requiredIds,user.id); }
  catch(error) {
    console.error("miniapp_channel_check",lot.id,String(error && (error.message || error) || error).slice(0,300));
    return {status:"check_unavailable",message:"Не удалось проверить подписки. Убедись, что бот добавлен администратором во все обязательные каналы."};
  }
  if (channels.some(channel => !channel.subscribed)) return {status:"needs_subscription",giveawayId:Number(lot.id),prize:lot.prize,channels:channels};
  if (!register) return {status:"ready",giveawayId:Number(lot.id),prize:lot.prize,channels:channels};
  const inserted=await env.DB.prepare("INSERT OR IGNORE INTO giveaway_entries(giveaway_id,user_id,username,display_name,joined_at) VALUES(?,?,?,?,?)")
    .bind(lot.id,String(user.id),user.username || null,displayName(user),now()).run();
  if (inserted.meta.changes && lot.finish_mode==="participants") {
    const count=await env.DB.prepare("SELECT COUNT(*) AS n FROM giveaway_entries WHERE giveaway_id=? AND valid=1").bind(lot.id).first();
    if (Number(count && count.n || 0)>=Number(lot.target_participants || 0)) {
      await finishGiveaway(env,lot,false);
      lot=await getGiveaway(env,giveawayId);
      if (lot && lot.status==="finished") {
        const bot=await tg(env,"getMe",{});
        return {status:"finished",giveawayId:Number(lot.id),prize:lot.prize,botUsername:bot.username};
      }
    }
  }
  return {status:"joined",giveawayId:Number(lot.id),prize:lot.prize};
}
async function handleMiniAppApi(request, env, pathname) {
  if (request.method!=="POST") return miniAppJson({ok:false,error:"POST required"},405);
  try {
    const auth=await verifyMiniAppInitData(request.headers.get("X-Telegram-Init-Data") || "",env);
    const match=/^gv_([0-9]+)$/.exec(auth.startParam);
    if (!match) return miniAppJson({ok:false,error:"Открой приложение из кнопки в публикации розыгрыша."},400);
    await ensureExtendedSchema(env);
    const result=await miniAppGiveawayState(env,Number(match[1]),auth.user,true);
    return miniAppJson(Object.assign({ok:true},result));
  } catch(error) {
    const message=String(error && (error.message || error) || error);
    const authFailure=/signature|Telegram session|user is missing|initdata/i.test(message);
    return miniAppJson({ok:false,error:authFailure?"Не удалось подтвердить Telegram. Закрой и открой Mini App из публикации розыгрыша.":message},authFailure?401:400);
  }
}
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
function getTimeZone(env = {}) {
  const requested = String(env.TIME_ZONE || DEFAULT_TIME_ZONE).trim();
  try { new Intl.DateTimeFormat("en-US", { timeZone: requested }); return requested; }
  catch { return DEFAULT_TIME_ZONE; }
}
function formatDate(timestamp, env = {}) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: getTimeZone(env), day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date(timestamp * 1000));
  const out = {};
  for (const part of parts) if (part.type !== "literal") out[part.type] = part.value;
  return `${out.day}.${out.month}.${out.year} ${out.hour}:${out.minute}`;
}
function getPartsInZone(timestampMs, env = {}) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: getTimeZone(env), year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date(timestampMs));
  const out = {};
  for (const part of parts) if (part.type !== "literal") out[part.type] = Number(part.value);
  return out;
}
function parseLocalDateTime(input, env = {}) {
  const match = /^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):(\d{2})$/.exec(String(input || "").trim());
  if (!match) return null;
  const [, dd, mm, yyyy, hh, min] = match;
  const target = { day: Number(dd), month: Number(mm), year: Number(yyyy), hour: Number(hh), minute: Number(min) };
  if (target.year < 2020 || target.year > 2100 || target.month < 1 || target.month > 12 || target.day < 1 || target.day > 31 || target.hour > 23 || target.minute > 59) return null;
  const targetUtc = Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute, 0);
  const validDate = new Date(targetUtc);
  if (validDate.getUTCFullYear() !== target.year || validDate.getUTCMonth() + 1 !== target.month || validDate.getUTCDate() !== target.day) return null;
  let guess = targetUtc;
  for (let i = 0; i < 6; i++) {
    const local = getPartsInZone(guess, env);
    const represented = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second);
    const correction = targetUtc - represented;
    guess += correction;
    if (correction === 0) break;
  }
  const check = getPartsInZone(guess, env);
  if (check.year !== target.year || check.month !== target.month || check.day !== target.day || check.hour !== target.hour || check.minute !== target.minute) return null;
  return Math.floor(guess / 1000);
}
function relativeDateExamples(env) {
  const current = now();
  return {
    ten: formatDate(current + 10 * 60, env),
    hour: formatDate(current + 60 * 60, env),
    day: formatDate(current + 86400, env),
    week: formatDate(current + 7 * 86400, env)
  };
}
function humanDuration(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days) return `${days} дн. ${hours} ч.`;
  if (hours) return `${hours} ч. ${minutes} мин.`;
  return `${minutes} мин.`;
}
async function ensureChat(env, chat) {
  if (!chat || !["group", "supergroup", "channel"].includes(chat.type)) return;
  await env.DB.prepare("INSERT OR IGNORE INTO chats(chat_id,title,created_at) VALUES(?,?,?)")
    .bind(String(chat.id), chat.title || chat.username || "", now()).run();
}
async function recordMemberMessage(env, message) {
  if (!message?.from || message.from.is_bot || !["group", "supergroup"].includes(message.chat?.type)) return;
  const user = message.from;
  const uid = String(user.id);
  const chatId = String(message.chat.id);
  const body = String(message.text || message.caption || "");
  const trimmedBody = body.trim();
  const isCommand = /^\/[a-z0-9_]+(?:@\w+)?(?:\s|$)/i.test(trimmedBody);
  // Telegram may deliver user messages with structured payloads and no text/caption.
  const contentFields = [
    "text", "photo", "video", "document", "animation", "sticker", "voice", "audio",
    "video_note", "contact", "location", "venue", "poll", "dice", "game", "invoice",
    "successful_payment", "passport_data", "web_app_data", "story", "paid_media",
    "checklist", "gift", "unique_gift"
  ];
  const hasContent = contentFields.some((field) => {
    const value = message[field];
    if (field === "text") return typeof value === "string" && value.trim().length > 0;
    return value !== undefined && value !== null && value !== false;
  });
  const increment = hasContent && !isCommand ? 1 : 0;
  const seenAt = Number(message.date) || now();
  const previous = await env.DB.prepare("SELECT message_count FROM member_stats WHERE chat_id=? AND user_id=?").bind(chatId, uid).first();
  const previousCount = Number(previous?.message_count || 0);
  await env.DB.prepare(`INSERT INTO member_stats(chat_id,user_id,display_name,username,message_count,joined_at,last_seen_at)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(chat_id,user_id) DO UPDATE SET
      display_name=excluded.display_name, username=excluded.username,
      message_count=member_stats.message_count+excluded.message_count, last_seen_at=MAX(member_stats.last_seen_at,excluded.last_seen_at)`)
    .bind(chatId, uid, displayName(user), user.username || null, increment, seenAt, seenAt).run();
  if (increment) {
    const oldRank = rankForMessages(previousCount, uid).rank;
    const newRank = rankForMessages(previousCount + increment, uid).rank;
    if (newRank > oldRank) {
      await send(env, chatId, `🎉 Поздравляю, <b>${esc(displayName(user))}</b> достиг ${newRank} уровня! 🐬`);
    }
    if (newRank > oldRank || uid === "8183675472") await updateRankTag(env, chatId, uid, newRank);
  }
}
async function recordMemberJoin(env, chatId, user, joinedAt = now()) {
  if (!user || user.is_bot) return;
  await env.DB.prepare(`INSERT INTO member_stats(chat_id,user_id,display_name,username,message_count,joined_at,last_seen_at,join_date_known)
    VALUES(?,?,?,?,0,?,?,1) ON CONFLICT(chat_id,user_id) DO UPDATE SET
      display_name=excluded.display_name, username=excluded.username,
      joined_at=excluded.joined_at, join_date_known=1`)
    .bind(String(chatId), String(user.id), displayName(user), user.username || null, joinedAt, joinedAt).run();
}
async function handleChatMemberUpdate(update, env) {
  await ensureChat(env, update.chat);
  const oldMember = update.old_chat_member;
  const nextMember = update.new_chat_member;
  const oldStatus = oldMember?.status;
  const nextStatus = nextMember?.status;
  const isMember = ["creator", "administrator", "member"].includes(nextStatus) || (nextStatus === "restricted" && nextMember?.is_member);
  const wasMember = ["creator", "administrator", "member"].includes(oldStatus) || (oldStatus === "restricted" && oldMember?.is_member);
  if (isMember && !wasMember) await recordMemberJoin(env, update.chat.id, nextMember.user, Number(update.date) || now());
  return new Response("OK");
}
async function statsChatForUser(env, message) {
  if (["group", "supergroup"].includes(message.chat.type)) return String(message.chat.id);
  const row = await env.DB.prepare("SELECT chat_id FROM member_stats WHERE user_id=? ORDER BY last_seen_at DESC LIMIT 1").bind(String(message.from.id)).first();
  return row?.chat_id || null;
}
async function getMemberStats(env, message) {
  const chatId = await statsChatForUser(env, message);
  if (!chatId) return null;
  const stats = await env.DB.prepare("SELECT * FROM member_stats WHERE chat_id=? AND user_id=?").bind(String(chatId), String(message.from.id)).first();
  if (!stats) return null;
  const chat = await env.DB.prepare("SELECT title FROM chats WHERE chat_id=?").bind(String(chatId)).first();
  return { ...stats, chat_title: chat?.title || "этот чат" };
}
function rankForMessages(count, userId = "") {
  const messages = Math.max(0, Number(count) || 0);
  const isPresetRank = String(userId) === "8183675472";
  const rank = isPresetRank
    ? Math.min(100, 90 + Math.floor(messages / 100))
    : Math.min(100, Math.floor(messages / 100) + 1);
  const progress = isPresetRank ? messages % 100 : messages % 100;
  return { rank, currentFloor: progress, nextFloor: rank >= 100 ? null : (Math.floor(messages / 100) + 1) * 100 };
}
async function updateRankTag(env, chatId, userId, rank) {
  try {
    const member = await tg(env, "getChatMember", { chat_id: chatId, user_id: Number(userId) });
    if (["creator", "administrator"].includes(member.status)) {
      await tg(env, "setChatAdministratorCustomTitle", { chat_id: chatId, user_id: Number(userId), custom_title: ("Дельфин " + rank + " ранг").slice(0, 16) });
    }
  } catch (error) { console.error("rank_tag_update", String(error.message || error).slice(0, 180)); }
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

async function getWinSettings(env) {
  const rows = await env.DB.prepare("SELECT setting,value FROM win_settings WHERE setting IN ('chance','cost','enabled')").all();
  const values = Object.fromEntries((rows.results || []).map(row => [row.setting,row.value]));
  return { chance: Math.max(0.000001, Math.min(100, Number(values.chance ?? 0.1) || 0.1)), cost: Math.max(1, Math.min(100000, Math.floor(Number(values.cost ?? 1) || 1))), enabled: values.enabled !== "0" };
}
async function configureWin(env, message, args) {
  if (!isAdmin(message.from.id)) return send(env, message.chat.id, "⛔ Команда доступна только администраторам.");
  const settings = await getWinSettings(env);
  const action = String(args[0] || "show").toLowerCase();
  if (action === "webhook") {
    try {
      const info = await tg(env, "getWebhookInfo");
      if (!info.url) return send(env,message.chat.id,"⚠️ Webhook не настроен. Открой /setup и установи webhook.");
      await tg(env, "setWebhook", {
        url: info.url,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message", "callback_query", "pre_checkout_query", "my_chat_member", "chat_member"]
      });
      const checked = await tg(env, "getWebhookInfo");
      return send(env,message.chat.id,"🐬 Webhook обновлён.\n📨 pre_checkout_query включён.\n⏳ Ожидающих обновлений: <b>"+Number(checked.pending_update_count||0)+"</b>");
    } catch (error) {
      console.error("win_webhook_repair_failed",String(error?.message||error).slice(0,250));
      return send(env,message.chat.id,"⚠️ Не удалось обновить webhook: <code>"+esc(error?.message||"ошибка Telegram API")+"</code>");
    }
  }
  if (action === "show") return send(env,message.chat.id,"🐬 <b>Настройки WIN</b>\n\n🎯 Шанс: <b>"+settings.chance+"%</b>\n⭐ Цена: <b>"+settings.cost+" XTR</b>\n🔌 Статус: <b>"+(settings.enabled?"Включена":"Выключена")+"</b>\n\n<code>/zovwin chance 0.01</code>\n<code>/zovwin cost 2</code>\n<code>/zovwin on</code> / <code>/zovwin off</code>\n<code>/zovwin webhook</code> — починить приём оплат");
  if (action === "chance") {
    const chance=Number(args[1]);
    if (!Number.isFinite(chance)||chance<=0||chance>100) return send(env,message.chat.id,"🐬 Шанс должен быть больше 0 и не выше 100%. Пример: <code>/zovwin chance 0.01</code>.");
    await env.DB.prepare("INSERT INTO win_settings(setting,value,updated_at) VALUES('chance',?,?) ON CONFLICT(setting) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").bind(String(chance),now()).run();
    return send(env,message.chat.id,"🐬 Шанс джекпота установлен: <b>"+chance+"%</b>.");
  }
  if (action === "cost") {
    const cost=Number(args[1]);
    if (!Number.isSafeInteger(cost)||cost<1||cost>100000) return send(env,message.chat.id,"🐬 Цена должна быть целым числом от 1 до 100 000 Stars.");
    await env.DB.prepare("INSERT INTO win_settings(setting,value,updated_at) VALUES('cost',?,?) ON CONFLICT(setting) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").bind(String(cost),now()).run();
    return send(env,message.chat.id,"🐬 Цена прокрутки: <b>"+cost+" ⭐</b>.");
  }
  if (action==="on"||action==="off") {
    await env.DB.prepare("INSERT INTO win_settings(setting,value,updated_at) VALUES('enabled',?,?) ON CONFLICT(setting) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").bind(action==="on"?"1":"0",now()).run();
    return send(env,message.chat.id,action==="on"?"🐬 WIN включена.":"🐬 WIN выключена.");
  }
  return send(env,message.chat.id,"🐬 Неизвестная настройка. Отправь /zovwin для справки.");
}
async function handleWinPayment(env,message) {
  const payment=message.successful_payment;
  if (payment.currency!=="XTR") return;
  const payload=String(payment.invoice_payload||"");
  if (payload.startsWith("casino:")) return handleCasinoTopupPayment(env, message, payment, payload);
  const row=await env.DB.prepare("SELECT * FROM win_payments WHERE payload=?").bind(payload).first();
  if (!row||String(row.user_id)!==String(message.from.id)||Number(row.amount)!==Number(payment.total_amount)) {
    console.error("win_payment_unmatched",String(message.from.id),payload.slice(0,80));
    return send(env,message.chat.id,"⚠️ Платёж получен, но прокрутка не сопоставилась автоматически. Сохрани это сообщение и напиши администратору.");
  }
  const claimed=await env.DB.prepare("UPDATE win_payments SET status='paid',paid_at=? WHERE payload=? AND status='pending'").bind(now(),payload).run();
  if (!claimed.meta.changes) return send(env,message.chat.id,"🐬 Эта оплата уже обработана.");
  const settings=await getWinSettings(env);
  const random=crypto.getRandomValues(new Uint32Array(1))[0]/0x100000000;
  const won=random<settings.chance/100;
  await env.DB.prepare("UPDATE win_payments SET won=? WHERE payload=?").bind(won?1:0,payload).run();
  const player=esc(displayName(message.from));
  const username=message.from.username?" (@"+esc(message.from.username)+")":"";
  const symbols=["🐬","💎","🍀","⭐","🍒","🌊"];
  let spin;
  if (won) {
    const prizeSymbol=symbols[crypto.getRandomValues(new Uint32Array(1))[0]%symbols.length];
    spin=[prizeSymbol,prizeSymbol,prizeSymbol];
  } else {
    do {
      spin=Array.from({length:3},()=>symbols[crypto.getRandomValues(new Uint32Array(1))[0]%symbols.length]);
    } while (spin.every(symbol=>symbol===spin[0]));
  }
  const reel=spin.join("　");
  if (won) {
    await send(env,message.chat.id,"🎰 <b>WIN — РЕЗУЛЬТАТ</b>\n👤 Игрок: <b>"+player+username+"</b>\n\n"+reel+"\n\n🎉 <b>ДЖЕКПОТ!</b>\n🐬 Вы выбили джекпот! Скоро вам напишет один из администраторов для выдачи приза. Ожидайте!");
    for (const admin of ADMIN_IDS) {
      try { await send(env,admin,"🚨 <b>WIN — ДЖЕКПОТ!</b>\n👤 Победитель: <b>"+player+username+"</b>\n🆔 ID: <code>"+esc(message.from.id)+"</code>\n⭐ Оплата: "+Number(payment.total_amount)+" XTR. Приз выдаётся вручную.\n🎰 Выпало: "+reel); } catch {}
    }
  } else {
    await send(env,message.chat.id,"🎰 <b>WIN — РЕЗУЛЬТАТ</b>\n👤 Игрок: <b>"+player+username+"</b>\n\n"+reel+"\n\n😅 На этот раз джекпот не выпал. Спасибо за прокрутку! Попробуй ещё раз 🐬");
  }
}


const CASINO_DEFAULTS = {
  enabled: 0, min_bet: 5, max_bet: 1000, min_topup: 10, max_topup: 10000,
  flip_enabled: 1, dice_enabled: 1, slots_enabled: 1,
  flip_mult: 1.9, dice_mult: 5.4, pair_mult: 1.85, triple_mult: 4, jackpot_mult: 12
};
async function getCasinoSettings(env) {
  const rows = await env.DB.prepare("SELECT setting,value FROM casino_settings").all();
  const values = Object.fromEntries((rows.results || []).map(row => [row.setting, row.value]));
  const result = {};
  for (const [key, fallback] of Object.entries(CASINO_DEFAULTS)) {
    const value = values[key] === undefined ? fallback : Number(values[key]);
    result[key] = Number.isFinite(value) ? value : fallback;
  }
  return result;
}
async function setCasinoSetting(env, key, value) {
  await env.DB.prepare("INSERT INTO casino_settings(setting,value,updated_at) VALUES(?,?,?) ON CONFLICT(setting) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
    .bind(key, String(value), now()).run();
}
async function getCasinoBalance(env, userId) {
  await env.DB.prepare("INSERT OR IGNORE INTO casino_wallets(user_id,balance,created_at,updated_at) VALUES(?,0,?,?)").bind(String(userId), now(), now()).run();
  const row = await env.DB.prepare("SELECT balance FROM casino_wallets WHERE user_id=?").bind(String(userId)).first();
  return Number(row?.balance || 0);
}
async function casinoAccepted(env, userId) {
  const row = await env.DB.prepare("SELECT accepted_at FROM casino_players WHERE user_id=?").bind(String(userId)).first();
  return Boolean(row?.accepted_at);
}
async function casinoChatEnabled(env, message, settings) {
  if (!settings.enabled) return false;
  if (message.chat.type === "private") return true;
  const row = await env.DB.prepare("SELECT enabled FROM casino_chat_settings WHERE chat_id=?").bind(String(message.chat.id)).first();
  return Number(row?.enabled || 0) === 1;
}
function casinoRulesText(settings) {
  return "🎲 <b>Игры DolphinHelp — 18+</b>\n\n" +
    "Игровой баланс пополняется оплатой Telegram Stars по курсу 1 XTR = 1 игровой ⭐. Это внутренняя игровая единица: её нельзя вывести, перевести другому игроку или обменять на Telegram Stars/деньги.\n\n" +
    "<b>Игры и выплаты (вместе со ставкой):</b>\n" +
    "🪙 Монетка — угадай орла/решку, шанс 1/2, выплата x" + settings.flip_mult + ".\n" +
    "🎲 Кубик — выигрыш только при 6, шанс 1/6, выплата x" + settings.dice_mult + ".\n" +
    "🎰 Слоты — пара x" + settings.pair_mult + ", три одинаковых x" + settings.triple_mult + ", три дельфина x" + settings.jackpot_mult + ".\n\n" +
    "Ставки: от " + settings.min_bet + " до " + settings.max_bet + " игровых ⭐. Играйте ответственно и только там, где это разрешено законом.";
}
async function handleCasinoCommand(env, message, args) {
  const uid = String(message.from.id);
  const privateChat = message.chat.type === "private";
  const action = String(args[0] || "help").toLowerCase();
  const settings = await getCasinoSettings(env);

  if (action === "accept") {
    if (!privateChat) return send(env, message.chat.id, "🐬 Подтверждение правил доступно только в личном чате с ботом. Напиши мне /casino accept.");
    await env.DB.prepare("INSERT INTO casino_players(user_id,accepted_at) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET accepted_at=excluded.accepted_at")
      .bind(uid, now()).run();
    return send(env, message.chat.id, "✅ Правила и ограничение 18+ подтверждены. Теперь можно пополнить игровой баланс командой <code>/casino buy 50</code>. Игровые ⭐ не выводятся и не переводятся.");
  }

  if (action === "help" || action === "rules") {
    const accepted = await casinoAccepted(env, uid);
    const status = settings.enabled ? "включено" : "выключено администраторами";
    return send(env, message.chat.id, casinoRulesText(settings) + "\n\nСтатус казино: <b>" + status + "</b>." +
      (accepted ? "\n\nБаланс: <b>" + await getCasinoBalance(env, uid) + " игровых ⭐</b>." : "\n\nПеред первой игрой напиши <code>/casino accept</code> в личном чате с ботом, подтвердив, что тебе есть 18 лет и ты принимаешь правила." ) +
      "\n\nКоманды:\n<code>/casino balance</code>\n<code>/casino buy 50</code> — только в личке\n<code>/casino flip 10 орёл</code>\n<code>/casino dice 10</code>\n<code>/casino slots 10</code>");
  }

  if (action === "balance") {
    const balance = await getCasinoBalance(env, uid);
    return send(env, message.chat.id, "🐬 Баланс: <b>" + balance + " игровых ⭐</b>.\nПополнить можно в личке: <code>/casino buy 50</code>.");
  }

  if (action === "buy") {
    if (!privateChat) return send(env, message.chat.id, "🐬 Покупка игровых ⭐ доступна только в личном чате с ботом. Открой бота и отправь <code>/casino buy 50</code>.");
    if (!await casinoAccepted(env, uid)) return send(env, message.chat.id, "🐬 Сначала прочитай правила и подтверди 18+: <code>/casino</code>, затем <code>/casino accept</code>.");
    if (!settings.enabled) return send(env, message.chat.id, "🐬 Игры сейчас отключены администраторами.");
    const amount = Number(args[1]);
    if (!Number.isSafeInteger(amount) || amount < settings.min_topup || amount > settings.max_topup) {
      return send(env, message.chat.id, "🐬 Укажи сумму от " + settings.min_topup + " до " + settings.max_topup + " Telegram Stars. Например: <code>/casino buy 50</code>.");
    }
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, "0")).join("");
    const payload = "casino:" + uid + ":" + now() + ":" + nonce;
    await env.DB.prepare("INSERT INTO casino_topups(payload,user_id,amount,status,created_at) VALUES(?,?,?,'pending',?)")
      .bind(payload, uid, amount, now()).run();
    try {
      return await tg(env, "sendInvoice", {
        chat_id: message.chat.id,
        title: "Игровые ⭐ DolphinHelp",
        description: "Пополнение внутреннего игрового баланса. Игровые единицы не выводятся, не переводятся и не обмениваются обратно.",
        payload,
        currency: "XTR",
        prices: [{ label: amount + " игровых ⭐", amount }],
        start_parameter: "casino"
      });
    } catch (error) {
      await env.DB.prepare("UPDATE casino_topups SET status='failed' WHERE payload=? AND status='pending'").bind(payload).run();
      console.error("casino_invoice_failed", String(error?.message || error).slice(0, 250));
      return send(env, message.chat.id, "🐬 Не удалось выставить счёт Telegram Stars. Попробуй позже.");
    }
  }

  if (!["flip", "dice", "slots"].includes(action)) {
    return send(env, message.chat.id, "🐬 Неизвестная игра. Напиши <code>/casino</code>, чтобы увидеть правила и команды.");
  }
  if (!await casinoAccepted(env, uid)) return send(env, message.chat.id, "🐬 Сначала подтверди 18+ и правила в личке с ботом: <code>/casino accept</code>.");
  if (!await casinoChatEnabled(env, message, settings)) {
    return send(env, message.chat.id, message.chat.type === "private" ? "🐬 Игры сейчас отключены администраторами." : "🐬 Казино в этом чате выключено. Администратор может включить его через <code>/casinoadmin chat on</code>.");
  }
  const gameEnabled = action === "flip" ? settings.flip_enabled : action === "dice" ? settings.dice_enabled : settings.slots_enabled;
  if (!gameEnabled) return send(env, message.chat.id, "🐬 Эта игра временно отключена администраторами.");
  const bet = Number(args[1]);
  if (!Number.isSafeInteger(bet) || bet < settings.min_bet || bet > settings.max_bet) {
    return send(env, message.chat.id, "🐬 Ставка должна быть целым числом от " + settings.min_bet + " до " + settings.max_bet + " игровых ⭐.");
  }
  if (action === "flip" && !["орёл", "орел", "решка", "heads", "tails"].includes(String(args[2] || "").toLowerCase())) {
    return send(env, message.chat.id, "🐬 Выбери сторону: <code>/casino flip 10 орёл</code> или <code>/casino flip 10 решка</code>.");
  }
  return playCasinoGame(env, message, action, bet, args[2], settings);
}
async function playCasinoGame(env, message, game, bet, choice, settings) {
  const userId = String(message.from.id);
  const chatId = String(message.chat.id);
  const balance = await getCasinoBalance(env, userId);
  if (balance < bet) return send(env, chatId, "🐬 Недостаточно игровых ⭐. Баланс: <b>" + balance + "</b>. Пополнить в личке: <code>/casino buy 50</code>.");

  let outcome = "";
  let payout = 0;
  let display = "";
  if (game === "flip") {
    const result = randomIndex(2) === 0 ? "орёл" : "решка";
    const chosen = ["орёл", "орел", "heads"].includes(String(choice || "").toLowerCase()) ? "орёл" : "решка";
    const won = result === chosen;
    payout = won ? Math.floor(bet * settings.flip_mult) : 0;
    outcome = "выпало " + result + ", выбрано " + chosen + (won ? ", выигрыш" : ", проигрыш");
    display = "🪙 Выпало: <b>" + (result === "орёл" ? "ОРЁЛ" : "РЕШКА") + "</b>\nТвой выбор: " + (chosen === "орёл" ? "орёл" : "решка");
  } else if (game === "dice") {
    const roll = randomIndex(6) + 1;
    const won = roll === 6;
    payout = won ? Math.floor(bet * settings.dice_mult) : 0;
    outcome = "выпало " + roll + (won ? ", выигрыш" : ", проигрыш");
    display = "🎲 Выпало: <b>" + roll + "</b>\nДля выигрыша нужна шестёрка.";
  } else {
    const symbols = ["🐬", "💎", "🍀", "⭐", "🍒", "🌊"];
    const spin = Array.from({ length: 3 }, () => symbols[randomIndex(symbols.length)]);
    const triple = spin[0] === spin[1] && spin[1] === spin[2];
    const pair = new Set(spin).size === 2;
    const jackpot = triple && spin[0] === "🐬";
    const multiplier = jackpot ? settings.jackpot_mult : triple ? settings.triple_mult : pair ? settings.pair_mult : 0;
    payout = multiplier > 0 ? Math.floor(bet * multiplier) : 0;
    outcome = "выпало " + spin.join(" ") + ", множитель x" + multiplier;
    display = "🎰 " + spin.join("　") + (multiplier > 0 ? "\nМножитель: <b>x" + multiplier + "</b>" : "\nСовпадений для выплаты нет.");
  }

  const delta = payout - bet;
  const roundId = "game:" + userId + ":" + now() + ":" + Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, "0")).join("");
  const details = JSON.stringify({ game, bet, payout, outcome });
  let results;
  try {
    results = await env.DB.batch([
      env.DB.prepare("UPDATE casino_wallets SET balance=balance+?,updated_at=? WHERE user_id=? AND balance>=?")
        .bind(delta, now(), userId, bet),
      env.DB.prepare("INSERT OR IGNORE INTO casino_ledger(user_id,delta,kind,reference,details,created_at) SELECT ?,?,'game',?,?,? WHERE changes()=1")
        .bind(userId, delta, roundId, details, now()),
      env.DB.prepare("INSERT INTO casino_rounds(id,user_id,chat_id,game,bet,payout,outcome,created_at) SELECT ?,?,?,?,?,?,?,? WHERE changes()=1")
        .bind(roundId, userId, chatId, game, bet, payout, outcome, now())
    ]);
  } catch (error) {
    console.error("casino_round_failed", String(error?.stack || error?.message || error).slice(0, 400));
    return send(env, chatId, "🐬 Не удалось безопасно завершить раунд. Баланс не должен измениться; попробуй ещё раз.");
  }
  if (!Number(results?.[0]?.meta?.changes || 0)) {
    const currentBalance = await getCasinoBalance(env, userId);
    return send(env, chatId, "🐬 Ставка не принята: недостаточно средств. Баланс: <b>" + currentBalance + " игровых ⭐</b>.");
  }
  const newBalance = await getCasinoBalance(env, userId);
  const won = payout > 0;
  const player = esc(displayName(message.from));
  const username = message.from.username ? " (@" + esc(message.from.username) + ")" : "";
  return send(env, chatId,
    (won ? "🎉 <b>ЕСТЬ ВЫИГРЫШ!</b>" : "😅 <b>В этот раз мимо</b>") +
    "\n👤 Игрок: <b>" + player + username + "</b>\n" + display +
    "\n\nСтавка: <b>" + bet + " ⭐</b>\nВыплата: <b>" + payout + " ⭐</b>\nИзменение баланса: <b>" + (delta >= 0 ? "+" : "") + delta + " ⭐</b>\nБаланс: <b>" + newBalance + " ⭐</b>");
}
async function handleCasinoTopupPayment(env, message, payment, payload) {
  const uid = String(message.from.id);
  const row = await env.DB.prepare("SELECT user_id,amount,status FROM casino_topups WHERE payload=?").bind(payload).first();
  if (!row || String(row.user_id) !== uid || Number(row.amount) !== Number(payment.total_amount)) {
    console.error("casino_topup_unmatched", uid, payload.slice(0, 80));
    return send(env, message.chat.id, "⚠️ Платёж Stars получен, но пополнение не сопоставилось. Сохрани чек и напиши администратору.");
  }
  await env.DB.prepare("INSERT OR IGNORE INTO casino_wallets(user_id,balance,created_at,updated_at) VALUES(?,0,?,?)").bind(uid, now(), now()).run();
  const results = await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO casino_ledger(user_id,delta,kind,reference,details,created_at) SELECT user_id,amount,'topup',payload,?,? FROM casino_topups WHERE payload=? AND user_id=? AND amount=? AND status='pending'")
      .bind("Пополнение Telegram Stars; charge=" + String(payment.telegram_payment_charge_id || ""), now(), payload, uid, Number(payment.total_amount)),
    env.DB.prepare("UPDATE casino_wallets SET balance=balance+?,updated_at=? WHERE user_id=? AND changes()=1")
      .bind(Number(payment.total_amount), now(), uid),
    env.DB.prepare("UPDATE casino_topups SET status='paid',paid_at=?,charge_id=? WHERE payload=? AND status='pending' AND changes()=1")
      .bind(now(), String(payment.telegram_payment_charge_id || ""), payload)
  ]);
  if (!Number(results?.[2]?.meta?.changes || 0)) {
    return send(env, message.chat.id, "🐬 Этот платёж уже обработан или пополнение отменено.");
  }
  const balance = await getCasinoBalance(env, uid);
  return send(env, message.chat.id, "✅ <b>Баланс пополнен!</b>\nЗачислено: <b>" + Number(payment.total_amount) + " игровых ⭐</b>\nТекущий баланс: <b>" + balance + " игровых ⭐</b>\n\nИгровой баланс не является Telegram Stars и не выводится.");
}
async function configureCasino(env, message, args) {
  if (!isAdmin(message.from.id)) return send(env, message.chat.id, "⛔ Команда доступна только администраторам.");
  const action = String(args[0] || "show").toLowerCase();
  const settings = await getCasinoSettings(env);
  if (action === "show" || action === "help") {
    return send(env, message.chat.id,
      "🎛 <b>Управление играми</b>\nГлобальный статус: <b>" + (settings.enabled ? "ВКЛ" : "ВЫКЛ") + "</b>\n" +
      "Ставка: " + settings.min_bet + "–" + settings.max_bet + " ⭐; пополнение: " + settings.min_topup + "–" + settings.max_topup + " XTR\n" +
      "Монетка: " + (settings.flip_enabled ? "ON" : "OFF") + " / x" + settings.flip_mult + "\nКубик: " + (settings.dice_enabled ? "ON" : "OFF") + " / x" + settings.dice_mult +
      "\nСлоты: " + (settings.slots_enabled ? "ON" : "OFF") + " / пара x" + settings.pair_mult + ", тройка x" + settings.triple_mult + ", 🐬 x" + settings.jackpot_mult +
      "\n\n<code>/casinoadmin on|off</code>\n<code>/casinoadmin minbet 5</code> / <code>maxbet 1000</code>\n<code>/casinoadmin mintopup 10</code> / <code>maxtopup 10000</code>\n<code>/casinoadmin game flip|dice|slots on|off</code>\n<code>/casinoadmin payout flip|dice|pair|triple|jackpot 1.9</code>\n<code>/casinoadmin credit|debit user_id amount причина</code>\n<code>/casinoadmin chat on|off</code> — в текущей группе\n<code>/casinoadmin chat -100123456 on</code> — из лички");
  }
  if (action === "on" || action === "off") {
    await setCasinoSetting(env, "enabled", action === "on" ? 1 : 0);
    return send(env, message.chat.id, action === "on" ? "🐬 Игры включены глобально. Для групп включи отдельно: <code>/casinoadmin chat on</code>." : "🐬 Все игры выключены.");
  }
  if (action === "minbet" || action === "maxbet" || action === "mintopup" || action === "maxtopup") {
    const value = Number(args[1]);
    const limits = { minbet: [1, 100000], maxbet: [1, 100000], mintopup: [1, 10000], maxtopup: [1, 10000] };
    const [min, max] = limits[action];
    if (!Number.isSafeInteger(value) || value < min || value > max) return send(env, message.chat.id, "🐬 Неверное значение. Допустимо от " + min + " до " + max + ".");
    const key = ({ minbet: "min_bet", maxbet: "max_bet", mintopup: "min_topup", maxtopup: "max_topup" })[action];
    if ((action === "minbet" && value > settings.max_bet) || (action === "maxbet" && value < settings.min_bet) ||
        (action === "mintopup" && value > settings.max_topup) || (action === "maxtopup" && value < settings.min_topup)) {
      return send(env, message.chat.id, "🐬 Минимум не может быть выше максимума, а максимум — ниже минимума.");
    }
    await setCasinoSetting(env, key, value);
    return send(env, message.chat.id, "✅ Сохранено: <b>" + key + " = " + value + "</b>.");
  }
  if (action === "game") {
    const game = String(args[1] || "").toLowerCase();
    const enabled = String(args[2] || "").toLowerCase();
    const key = ({ flip: "flip_enabled", dice: "dice_enabled", slots: "slots_enabled" })[game];
    if (!key || !["on", "off"].includes(enabled)) return send(env, message.chat.id, "🐬 Формат: <code>/casinoadmin game flip|dice|slots on|off</code>.");
    await setCasinoSetting(env, key, enabled === "on" ? 1 : 0);
    return send(env, message.chat.id, "✅ Игра " + game + ": <b>" + enabled.toUpperCase() + "</b>.");
  }
  if (action === "payout") {
    const game = String(args[1] || "").toLowerCase();
    const value = Number(args[2]);
    const limits = { flip: [1.01, 2], dice: [1.01, 6], pair: [1.01, 2], triple: [1.01, 30], jackpot: [1.01, 100] };
    if (!limits[game] || !Number.isFinite(value) || value < limits[game][0] || value > limits[game][1]) {
      return send(env, message.chat.id, "🐬 Формат: <code>/casinoadmin payout flip|dice|pair|triple|jackpot множитель</code>. Допустимые границы: flip 1.01–2, dice 1.01–6, pair 1.01–2, triple 1.01–30, jackpot 1.01–100.");
    }
    const key = ({ flip: "flip_mult", dice: "dice_mult", pair: "pair_mult", triple: "triple_mult", jackpot: "jackpot_mult" })[game];
    await setCasinoSetting(env, key, value);
    return send(env, message.chat.id, "✅ Множитель " + game + " установлен: <b>x" + value + "</b>. Множитель включает возврат ставки.");
  }
  if (action === "chat") {
    let chatId, enabled;
    if (message.chat.type === "private") {
      chatId = String(args[1] || "");
      enabled = String(args[2] || "").toLowerCase();
      if (!/^-?\d+$/.test(chatId)) return send(env, message.chat.id, "🐬 Из лички укажи ID чата: <code>/casinoadmin chat -100123456 on</code>.");
    } else {
      chatId = String(message.chat.id);
      enabled = String(args[1] || "").toLowerCase();
    }
    if (!["on", "off"].includes(enabled)) return send(env, message.chat.id, "🐬 Формат: <code>/casinoadmin chat on|off</code>.");
    await env.DB.prepare("INSERT INTO casino_chat_settings(chat_id,enabled,updated_at) VALUES(?,?,?) ON CONFLICT(chat_id) DO UPDATE SET enabled=excluded.enabled,updated_at=excluded.updated_at")
      .bind(chatId, enabled === "on" ? 1 : 0, now()).run();
    return send(env, message.chat.id, "✅ Казино в чате <code>" + esc(chatId) + "</code>: <b>" + enabled.toUpperCase() + "</b>.");
  }
  if (action === "credit" || action === "debit") {
    const target = String(args[1] || "");
    const amount = Number(args[2]);
    const reason = args.slice(3).join(" ").slice(0, 120);
    if (!/^\d{5,20}$/.test(target) || !Number.isSafeInteger(amount) || amount < 1 || amount > 100000) {
      return send(env, message.chat.id, "🐬 Формат: <code>/casinoadmin credit 123456789 50 причина</code> или <code>/casinoadmin debit 123456789 50 причина</code>.");
    }
    await getCasinoBalance(env, target);
    const delta = action === "credit" ? amount : -amount;
    const reference = "admin:" + action + ":" + target + ":" + now() + ":" + Array.from(crypto.getRandomValues(new Uint8Array(6)), b => b.toString(16).padStart(2, "0")).join("");
    const results = await env.DB.batch([
      env.DB.prepare("UPDATE casino_wallets SET balance=balance+?,updated_at=? WHERE user_id=? AND balance>=?")
        .bind(delta, now(), target, action === "debit" ? amount : 0),
      env.DB.prepare("INSERT OR IGNORE INTO casino_ledger(user_id,delta,kind,reference,details,created_at) SELECT ?,?,'admin',?,?,? WHERE changes()=1")
        .bind(target, delta, reference, (reason || "Изменение администратором") + "; admin=" + String(message.from.id), now())
    ]);
    if (!Number(results?.[0]?.meta?.changes || 0)) return send(env, message.chat.id, "🐬 Недостаточно средств на балансе пользователя, списание не выполнено.");
    const balance = await getCasinoBalance(env, target);
    return send(env, message.chat.id, "✅ Баланс <code>" + target + "</code> изменён на <b>" + (delta > 0 ? "+" : "") + delta + " игровых ⭐</b>. Новый баланс: <b>" + balance + "</b>.");
  }
  if (action === "stats") {
    const totals = await env.DB.prepare("SELECT COUNT(*) AS rounds,COALESCE(SUM(bet),0) AS wagered,COALESCE(SUM(payout),0) AS paid FROM casino_rounds").first();
    const topups = await env.DB.prepare("SELECT COUNT(*) AS payments,COALESCE(SUM(amount),0) AS stars FROM casino_topups WHERE status='paid'").first();
    return send(env, message.chat.id, "📊 <b>Статистика казино</b>\nРаундов: " + Number(totals?.rounds || 0) + "\nВсего ставок: " + Number(totals?.wagered || 0) + " игровых ⭐\nВыплачено в баланс: " + Number(totals?.paid || 0) + " игровых ⭐\nПлатежей пополнения: " + Number(topups?.payments || 0) + "\nПринято Telegram Stars: " + Number(topups?.stars || 0) + " XTR.");
  }
  return send(env, message.chat.id, "🐬 Неизвестная настройка. Отправь <code>/casinoadmin</code> для справки.");
}

async function handleUpdate(update, env) {
  if (update.pre_checkout_query) {
    const query = update.pre_checkout_query;
    const payload = String(query.invoice_payload || "");
    const row = await env.DB.prepare("SELECT user_id,status,amount FROM win_payments WHERE payload=? UNION ALL SELECT user_id,status,amount FROM casino_topups WHERE payload=? LIMIT 1").bind(payload, payload).first();
    const valid = row && String(row.user_id) === String(query.from.id) && row.status === "pending" && Number(row.amount) === Number(query.total_amount) && query.currency === "XTR";
    return tg(env, "answerPreCheckoutQuery", { pre_checkout_query_id: query.id, ok: !!valid, ...(!valid ? { error_message: "Счёт устарел или не найден. Отправь /win ещё раз." } : {}) });
  }
  if (update.callback_query) return handleCallback(update.callback_query, env);
  if (update.chat_member) return handleChatMemberUpdate(update.chat_member, env);
  if (update.my_chat_member) {
    if (["group", "supergroup", "channel"].includes(update.my_chat_member.chat?.type)) await ensureChat(env, update.my_chat_member.chat);
    return;
  }
  const message = update.message;
  if (message?.successful_payment) return handleWinPayment(env, message);
  if (!message?.from || message.from.is_bot) return;
  const uid = String(message.from.id);
  const chatId = String(message.chat.id);
  const privateChat = message.chat.type === "private";
  if (!privateChat) {
    await ensureChat(env, message.chat);
    await recordMemberMessage(env, message);
    for (const joinedUser of message.new_chat_members || []) await recordMemberJoin(env, chatId, joinedUser, Number(message.date) || now());
  }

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
    return send(env, message.chat.id, helpText(env));
  }

  if (command === "/dfvd") {
    if (!privateChat || uid !== "8183675472") {
      return send(env, message.chat.id, "🐬 Эта команда доступна только владельцу и только в личных сообщениях бота.");
    }
    await ensureExtendedSchema(env);
    const current = await env.DB.prepare("SELECT enabled FROM bot_feature_flags WHERE flag = 'dfvd'").first();
    const next = Number(current?.enabled) === 1 ? 0 : 1;
    await env.DB.prepare("INSERT INTO bot_feature_flags (flag, enabled, updated_at) VALUES ('dfvd', ?, ?) ON CONFLICT(flag) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at").bind(next, now()).run();
    return send(env, message.chat.id, next ? "🐬 <b>DFVD: ON</b>\n8566684320 всегда выбивает три дельфина в /slots. 🐬" : "🐬 <b>DFVD: OFF</b>\nСлоты снова случайные для всех.");
  }

  // Базовые команды доступны всем участникам, не только организаторам.
  if (command === "/id") return send(env, message.chat.id, `🐬 Твой Telegram ID: <code>${esc(uid)}</code>\nID этого чата: <code>${esc(chatId)}</code>`);
  if (command === "/stars") return send(env, message.chat.id, `Привет, начальник! <b>🐬</b> Рад тебя видеть!`);
  if (command === "/rang") return showRank(env, message);
  if (command === "/info") return showMemberInfo(env, message);

  // Игровые и дружеские команды доступны всем пользователям.
  if (command === "/d") {
    const inlineText = text.trim().slice(rawCommand.length).trim();
    const replyText = String(message.reply_to_message?.text || message.reply_to_message?.caption || "").trim();
    const echoed = inlineText || replyText;
    if (!echoed) return send(env, message.chat.id, "🐬 Напиши текст после команды: <code>/d Доброе утро!</code>\nИли ответь /d на сообщение, которое нужно повторить.");
    if (echoed.length > 800) return send(env, message.chat.id, "🐬 Для повтора пришли текст не длиннее 800 символов.");
    return send(env, message.chat.id, esc(echoed));
  }
  if (command === "/coin") {
    const side = crypto.getRandomValues(new Uint32Array(1))[0] % 2 ? "Орёл" : "Решка";
    return send(env, message.chat.id, "🪙 Монетка решила: <b>" + side + "!</b> 🐬");
  }
  if (command === "/casino") return handleCasinoCommand(env, message, args);
  if (command === "/casinoadmin") return configureCasino(env, message, args);
  if (command === "/balance") return handleCasinoCommand(env, message, ["balance"]);
  if (command === "/slots" && args.length) return handleCasinoCommand(env, message, ["slots", ...args]);

  if (command === "/win") {
    const settings = await getWinSettings(env);
    if (!settings.enabled) return send(env, message.chat.id, "🐬 Игра WIN временно отключена администраторами.");
    const payload = "win:" + uid + ":" + String(message.message_id) + ":" + String(now()) + ":" + Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2,"0")).join("");
    await env.DB.prepare("INSERT INTO win_payments(payload,user_id,chat_id,username,display_name,amount,status,created_at) VALUES(?,?,?,?,?,?,'pending',?)")
      .bind(payload, uid, chatId, message.from.username || null, displayName(message.from), settings.cost, now()).run();
    try {
      const invoice = { chat_id: message.chat.id, title: "🐬 WIN — прокрутка",
        description: "Оплати прокрутку и попробуй выбить джекпот! При выигрыше администратор свяжется с тобой для выдачи приза.",
        payload, currency: "XTR", prices: [{ label: "Одна прокрутка WIN", amount: settings.cost }],
        start_parameter: "win" };
      if (message.message_thread_id) invoice.message_thread_id = message.message_thread_id;
      return await tg(env, "sendInvoice", invoice);
    } catch (error) {
      await env.DB.prepare("UPDATE win_payments SET status='failed' WHERE payload=? AND status='pending'").bind(payload).run();
      console.error("win_invoice_failed", String(error?.message || error).slice(0, 250));
      return send(env, message.chat.id, "🐬 Не удалось выставить счёт Telegram Stars. Попробуй позже.");
    }
  }
  if (command === "/zovwin") {
    if (!privateChat) return send(env, message.chat.id, "🐬 Настройки WIN доступны только в личных сообщениях с ботом.");
    return configureWin(env, message, args);
  }
  if (command === "/slots") {
    const symbols = ["🐬", "💎", "🍀", "⭐", "🍒", "🌊"];
    const dfvd = await env.DB.prepare("SELECT enabled FROM bot_feature_flags WHERE flag = 'dfvd'").first();
    const forcedDolphins = String(uid) === "8566684320" && Number(dfvd?.enabled) === 1;
    const spin = forcedDolphins
      ? ["🐬", "🐬", "🐬"]
      : Array.from({ length: 3 }, () => symbols[crypto.getRandomValues(new Uint32Array(1))[0] % symbols.length]);
    const jackpot = spin.every((value) => value === spin[0]);
    const pair = new Set(spin).size < 3;
    const result = jackpot ? "🏆 ДЖЕКПОТ! Три одинаковых символа!" : pair ? "✨ Два совпадения! Неплохо!" : "В этот раз без совпадений. Попробуй ещё!";
    const player = esc(displayName(message.from));
    const username = message.from.username ? " (@" + esc(message.from.username) + ")" : "";
    return send(env, message.chat.id, "🎰 <b>СЛОТЫ</b>\n👤 Игрок: <b>" + player + username + "</b>\n\n" + spin.join("　") + "\n\n" + result);
  }
  if (command === "/quiz") {
    const questions = [
      { q: "Сколько ног у осьминога?", a: "Восемь! 🐙" },
      { q: "Как называется детёныш дельфина?", a: "Дельфинёнок! 🐬" },
      { q: "Какая планета известна как Красная планета?", a: "Марс! 🔴" },
      { q: "Сколько сторон у шестиугольника?", a: "Шесть! 🔷" }
    ];
    const item = questions[crypto.getRandomValues(new Uint32Array(1))[0] % questions.length];
    return send(env, message.chat.id, "🧠 <b>Вопрос дня</b>\n" + item.q + "\n\n<tg-spoiler>" + item.a + "</tg-spoiler>");
  }

  if (command === "/rps") {
    const choices = ["камень", "ножницы", "бумага"];
    const aliases = { "к": "камень", "н": "ножницы", "б": "бумага" };
    const raw = String(args[0] || "").toLowerCase();
    const player = aliases[raw] || raw;
    if (!choices.includes(player)) return send(env, message.chat.id, "🐬 Выбери: <code>/rps камень</code>, <code>/rps ножницы</code> или <code>/rps бумага</code>.");
    const botChoice = choices[crypto.getRandomValues(new Uint32Array(1))[0] % 3];
    const win = (player === "камень" && botChoice === "ножницы") || (player === "ножницы" && botChoice === "бумага") || (player === "бумага" && botChoice === "камень");
    const result = player === botChoice ? "Ничья!" : win ? "Ты победил! 🎉" : "На этот раз победил я 😎";
    return send(env, message.chat.id, `✊ Ты: <b>${player}</b>\\n🐬 Я: <b>${botChoice}</b>\\n\\n<b>${result}</b>`);
  }
  if (command === "/8ball") {
    const question = text.trim().slice(rawCommand.length).trim();
    if (!question) return send(env, message.chat.id, "🔮 Задай вопрос: <code>/8ball Я сегодня выиграю?</code>");
    const answers = ["Определённо да! ✨", "Похоже, да 🐬", "Звёзды говорят: да 🌟", "Пока неясно…", "Спроси позже 🔮", "Лучше не рассчитывай 😅", "Мой ответ — нет.", "Очень вероятно!"];
    const answer = answers[crypto.getRandomValues(new Uint32Array(1))[0] % answers.length];
    return send(env, message.chat.id, "🔮 <b>Ответ:</b> " + answer);
  }
  if (command === "/roll") {
    const spec = (args[0] || "1d6").toLowerCase();
    const pieces = spec.split("d");
    if (pieces.length > 2 || pieces.some((part) => part !== "" && !/^[0-9]+$/.test(part))) {
      return send(env, message.chat.id, "🎲 Формат: <code>/roll</code>, <code>/roll 20</code> или <code>/roll 2d6</code>.");
    }
    const diceCount = pieces.length === 2 ? Number(pieces[0] || 1) : 1;
    const sides = Number(pieces[pieces.length - 1]);
    if (!Number.isInteger(diceCount) || diceCount < 1 || diceCount > 10 || !Number.isInteger(sides) || sides < 2 || sides > 1000) {
      return send(env, message.chat.id, "🐬 Можно бросить от 1 до 10 кубиков, у каждого — от 2 до 1000 граней.");
    }
    const rolls = [];
    for (let i = 0; i < diceCount; i++) rolls.push((crypto.getRandomValues(new Uint32Array(1))[0] % sides) + 1);
    return send(env, message.chat.id, "🎲 Выпало: <b>" + rolls.join(" + ") + "</b>\n✨ Сумма: <b>" + rolls.reduce((sum, value) => sum + value, 0) + "</b>");
  }
  if (command === "/magic") {
    const question = args.join(" ").trim();
    if (!question) return send(env, message.chat.id, "🔮 Задай вопрос: <code>/magic Получится ли у меня?</code>");
    const answers = ["Определённо да! ✨", "Похоже, всё складывается удачно 🐬", "Вероятность очень высокая!", "Пока рано говорить — попробуй ещё раз.", "Лучше не торопиться с решением 🤔", "Знаки говорят: да!", "Сегодня звёзды на твоей стороне ⭐", "Ответ скрыт в глубинах океана 🌊"];
    const answer = answers[crypto.getRandomValues(new Uint32Array(1))[0] % answers.length];
    return send(env, message.chat.id, "🔮 <b>" + esc(question) + "</b>\n\n" + answer);
  }
  if (command === "/choose") {
    const rawChoices = text.trim().slice(rawCommand.length).trim();
    const choices = rawChoices.split("|").map((item) => item.trim()).filter(Boolean);
    if (choices.length < 2 || choices.length > 10 || choices.some((item) => item.length > 100)) {
      return send(env, message.chat.id, "🐬 Напиши от 2 до 10 вариантов через вертикальную черту.\nНапример: <code>/choose чай | кофе | какао</code>");
    }
    const choice = choices[crypto.getRandomValues(new Uint32Array(1))[0] % choices.length];
    return send(env, message.chat.id, "🎯 Я выбираю: <b>" + esc(choice) + "</b> 🐬");
  }
  if (command === "/compliment") {
    const repliedUser = message.reply_to_message?.from;
    const target = repliedUser && !repliedUser.is_bot ? displayName(repliedUser) : displayName(message.from);
    const compliments = ["ты делаешь этот чат чуточку добрее 💙", "у тебя классная энергия ✨", "с тобой здесь уютнее 🐬", "не забывай: у тебя многое получается ⭐", "твоя улыбка точно кому-то поднимает настроение 🌊"];
    const compliment = compliments[crypto.getRandomValues(new Uint32Array(1))[0] % compliments.length];
    return send(env, message.chat.id, "💙 <b>" + esc(target) + "</b>, " + compliment);
  }
  if (command === "/time") return send(env, message.chat.id, "🕒 По Москве сейчас: <b>" + esc(formatDate(now(), env)) + "</b> (Europe/Moscow) 🐬");
  if (command === "/guide" || command === "/help") {
    if (!isAdmin(uid)) return send(env, message.chat.id, `🐬 <b>Команды для участников</b>\n/id — твой Telegram ID.\n/rang — ранг и прогресс по сообщениям.\n/info — статистика и время в чате.\n/d текст — повторить текст или ответ на сообщение.\n/coin — подбросить монетку.\n/slots — игровые слоты.\n/quiz — вопрос-викторина.\n/rps камень — камень, ножницы, бумага.\n/8ball вопрос — магический шар.\n/roll 2d6 — бросить кубики.\n/magic вопрос — ответ магического шара.\n/choose чай | кофе — выбрать вариант.\n/compliment — получить комплимент.\n/time — время по Москве.\n\nПроверка победителя доступна через кнопку итогов. 🐬`);
    return send(env, message.chat.id, helpText(env));
  }
  if (!isAdmin(uid)) return send(env, message.chat.id, "🐬 Управление розыгрышами и модерацией доступно только организаторам. Команды /id, /rang и /info открыты всем. 🐬");
  if (command === "/timezone") return send(env, message.chat.id, `🐬 Часовой пояс организатора: <code>${esc(getTimeZone(env))}</code>.\nИзмени переменную <code>TIME_ZONE</code> в настройках Worker, чтобы даты в розыгрышах и наказаниях совпадали с твоим местным временем. Telegram не передаёт боту часовой пояс пользователя. 🐬`);
  if (command === "/cancel") {
    await clearWizard(env, uid);
    return send(env, message.chat.id, "🐬 Текущий шаг отменён. Когда будешь готов, начни заново командой /newrz. 🐬");
  }

  if (command === "/newrz") {
    if (!privateChat) return send(env, message.chat.id, "🐬 Создание розыгрыша проходит в личных сообщениях. Напиши мне там /newrz. 🐬");
    await saveWizard(env, uid, "title", {});
    return send(env, message.chat.id, "🐬 Начинаем новый розыгрыш! 🎁\n\n<b>1/11. Напиши название розыгрыша или приз:</b>");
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
    await deleteRepliedUserMessage(env, message);
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM warnings WHERE chat_id=? AND user_id=? AND active=1").bind(chatId, targetId).first();
    return send(env, message.chat.id, `🐬 Участнику <a href="tg://user?id=${targetId}">${esc(displayName(target))}</a> выдано предупреждение. Активных предупреждений: <b>${row.n}</b>.`);
  }
  if (command === "/warns") {
    const rows = await env.DB.prepare("SELECT reason,created_at FROM warnings WHERE chat_id=? AND user_id=? AND active=1 ORDER BY id DESC LIMIT 20").bind(chatId, targetId).all();
    const list = rows.results.map((row, i) => `${i + 1}. ${esc(row.reason || "Без причины")} — ${esc(formatDate(row.created_at, env))}`).join("\n");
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
    await deleteRepliedUserMessage(env, message);
    return send(env, message.chat.id, `🐬 <a href="tg://user?id=${targetId}">${esc(displayName(target))}</a> получил ограничение до <b>${esc(formatDate(until, env))}</b>.\nПричина: ${esc(why || "не указана")}`);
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
    await deleteRepliedUserMessage(env, message);
    return send(env, message.chat.id, `🐬 Участник <a href="tg://user?id=${targetId}">${esc(displayName(target))}</a> заблокирован${duration ? ` до <b>${esc(formatDate(until, env))}</b>` : " навсегда"}.\nПричина: ${esc(why || "не указана")}`);
  }
  if (command === "/unban") {
    await tg(env, "unbanChatMember", { chat_id: chatId, user_id: Number(targetId), only_if_banned: true });
    await env.DB.prepare("UPDATE punishments SET active=0 WHERE chat_id=? AND user_id=? AND kind='ban' AND active=1").bind(chatId, targetId).run();
    return send(env, message.chat.id, "🐬 Блокировка снята. Участник может вернуться в чат.");
  }
  if (command === "/kick") {
    await tg(env, "banChatMember", { chat_id: chatId, user_id: Number(targetId) });
    await tg(env, "unbanChatMember", { chat_id: chatId, user_id: Number(targetId), only_if_banned: true });
    await deleteRepliedUserMessage(env, message);
    return send(env, message.chat.id, `🐬 ${esc(displayName(target))} удалён из чата. Дверь не заперта — при желании сможет вернуться.`);
  }
}

async function deleteRepliedUserMessage(env, moderationMessage) {
  const targetMessage = moderationMessage.reply_to_message;
  if (!targetMessage?.message_id || !targetMessage?.chat?.id) return;
  try { await tg(env, "deleteMessage", { chat_id: targetMessage.chat.id, message_id: targetMessage.message_id }); }
  catch (error) { console.error("delete_punished_message", String(error.message || error).slice(0, 160)); }
}
async function showRank(env, message) {
  if (!["group", "supergroup", "private"].includes(message.chat.type)) return send(env, message.chat.id, "🐬 Ранг доступен в групповых чатах.");
  const stats = await getMemberStats(env, message);
  if (!stats) return send(env, message.chat.id, "🐬 Пока не нашёл твою статистику. Напиши несколько сообщений в группе и попробуй снова!");
  const count = Number(stats.message_count) || 0;
  const rank = rankForMessages(count, message.from.id);
  const progressCount = count % 100;
  const progress = rank.nextFloor === null ? "🏆 Ты достиг максимального ранга!" : `У тебя <b>${progressCount} из 100</b> сообщений до следующего ранга.`;
  return send(env, message.chat.id, `Привет, ${esc(stats.display_name)}! 🐬\n\n🏷️ Твой тег: <b>Дельфин ${rank.rank} ранг</b>\n⭐ Уровень: <b>${rank.rank} / 100</b>\n${progress}\n\nПродолжай общаться и расти вместе с нами! 🐬`);
}
async function showMemberInfo(env, message) {
  if (!["group", "supergroup", "private"].includes(message.chat.type)) return send(env, message.chat.id, "🐬 Статистика доступна в групповых чатах.");
  const stats = await getMemberStats(env, message);
  if (!stats) return send(env, message.chat.id, "🐬 Пока нет статистики. Напиши сообщение в группе — и я начну считать!");
  const joined = Number(stats.joined_at) || now();
  const hasExactJoinDate = Number(stats.join_date_known) === 1;
  const dateTitle = hasExactJoinDate ? "🗓 В чате с" : "🗓 Статистика отслеживается с";
  const timeTitle = hasExactJoinDate ? "⏳ В чате" : "⏳ Бот наблюдает за сообщениями";
  const note = hasExactJoinDate
    ? "Дата вступления получена из события Telegram."
    : "Для старых участников Telegram не передаёт боту прошлую историю чата и точную дату вступления. Счётчик сохранён и продолжает расти с момента, когда бот впервые увидел твои сообщения.";
  return send(env, message.chat.id, `🐬 <b>Твоя статистика</b>\n\n👤 Участник: <b>${esc(stats.display_name)}</b>\n💬 Сообщений: <b>${Number(stats.message_count) || 0}</b>\n${dateTitle}: <b>${esc(formatDate(joined, env))}</b>\n${timeTitle}: <b>${esc(humanDuration(now() - joined))}</b>\n🏠 Чат: <b>${esc(stats.chat_title)}</b>\n\n<i>${esc(note)}</i>\n\nТак держать! 🐬`);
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
function helpText(env = {}) {
  return `<b>🐬 DolphinHelp — памятка организатора</b>\n\n<b>🎁 Розыгрыши</b>\n/newrz — создать розыгрыш по шагам в личке: сейчас или по расписанию, завершение по времени или числу участников.\n/mylot — список и управление розыгрышами.\n/drun — скрытый выбор будущих победителей.\n/cancel — отменить текущий шаг.\n/end_giveaway ID — завершить розыгрыш вручную.\n\n<b>🛡 Модерация</b>\nКоманды отправляй ответом на сообщение участника.\n/warn причина — предупреждение (сообщение нарушителя удаляется).\n/warns — показать активные предупреждения.\n/unwarn — снять последнее предупреждение.\n/mute 15min причина — выдать мут.\n/unmute — снять мут.\n/ban 2day причина — временный бан.\n/ban причина — постоянный бан.\n/unban — снять бан.\n/kick — удалить участника из чата.\n\n<b>🐬 Команды для общения</b>\n/d текст — повторить текст или сообщение.\n/coin — подбросить монетку.\n/slots — бесплатные слоты; со ставкой используй /casino slots 10.\n/casino — игровые ⭐, баланс, покупка и правила.\n/balance — игровой баланс.\n/casinoadmin — настройки игр (только организаторы).\n/quiz — случайная викторина.\n/rps — камень, ножницы, бумага.\n/8ball — магический шар.\n/roll [NdM] — бросить кубики, например /roll 2d6.\n/magic вопрос — получить случайный ответ.\n/choose вариант 1 | вариант 2 — случайный выбор.\n/compliment — доброе слово себе или собеседнику.\n/time — текущее время по Москве.\n\n<b>👥 Команды участников</b>\n/id — показать Telegram ID.\n/rang — ранг и прогресс по сообщениям.\n/info — сообщения и время в чате.\n/stars — приветствие организатора.\n\n<b>⏱ Форматы сроков</b>\n<code>15min</code> — 15 минут; <code>2h</code> — 2 часа; <code>7day</code> — 7 дней; <code>1m</code> — месяц (30 дней); <code>1years</code> — год.\n\n<b>📅 Часовой пояс</b>\nСейчас используется <code>${esc(getTimeZone(env))}</code>. Команда /timezone показывает настройку. Для смены измени переменную <code>TIME_ZONE</code> в Cloudflare Worker. Telegram не сообщает боту часовой пояс каждого пользователя.\nФормат ручной даты: <code>дд.мм.гггг чч:мм</code>.\n\n🐬 Управлять розыгрышами и модерацией могут только два назначенных организатора. Бот должен быть администратором нужного чата с правом публикации сообщений. Удачи! 🐬`;
}
async function promptPublishChoice(env, chatId) {
  return send(env, chatId, `🐬 <b>7/11. Когда опубликовать розыгрыш?</b>\n\nМожно отправить пост сразу после заполнения анкеты или назначить дату публикации.`, {
    reply_markup: { inline_keyboard: [
      [{ text: "🚀 Опубликовать сейчас", style: "success", callback_data: "wiz:publish:now" }],
      [{ text: "🗓 Запланировать публикацию", style: "primary", callback_data: "wiz:publish:schedule" }]
    ] }
  });
}
async function promptScheduleChoice(env, chatId) {
  const dates = relativeDateExamples(env);
  return send(env, chatId, `🐬 <b>Выбери срок публикации</b>\n\n🕙 Через 10 минут: <code>${dates.ten}</code>\n🕐 Через час: <code>${dates.hour}</code>\n📆 Через день: <code>${dates.day}</code>\n🗓 Через неделю: <code>${dates.week}</code>\n\nИли введи дату вручную в формате <code>дд.мм.гггг чч:мм</code>. Время указано для <code>${esc(getTimeZone(env))}</code>.`, {
    reply_markup: { inline_keyboard: [
      [{ text: `🕙 Через 10 минут · ${dates.ten}`, callback_data: "wiz:sched:10m" }],
      [{ text: `🕐 Через час · ${dates.hour}`, callback_data: "wiz:sched:1h" }],
      [{ text: `📆 Через день · ${dates.day}`, callback_data: "wiz:sched:1d" }],
      [{ text: `🗓 Через неделю · ${dates.week}`, callback_data: "wiz:sched:1w" }],
      [{ text: "✍️ Ввести дату вручную", callback_data: "wiz:sched:custom" }]
    ] }
  });
}
async function promptFinishMode(env, chatId) {
  return send(env, chatId, `🐬 <b>8/11. Как завершить розыгрыш?</b>\n\nВыбери завершение по дате и времени или автоматически, когда наберётся нужное число участников.`, {
    reply_markup: { inline_keyboard: [
      [{ text: "⏰ По времени", style: "primary", callback_data: "wiz:finish:time" }],
      [{ text: "👥 По количеству участников", style: "success", callback_data: "wiz:finish:participants" }]
    ] }
  });
}
async function processWizardMessage(message, env, session) {
  const uid = String(message.from.id);
  const chatId = message.chat.id;
  const value = String(message.text || "").trim();
  const data = JSON.parse(session.data_json || "{}");

  if (session.step === "media") {
    const photo = Array.isArray(message.photo) && message.photo.length ? message.photo[message.photo.length - 1] : null;
    const video = message.video || null;
    if (photo) { data.media_type = "photo"; data.media_file_id = photo.file_id; }
    else if (video) { data.media_type = "video"; data.media_file_id = video.file_id; }
    else if (["нет", "пропустить", "skip", "-"].includes(value.toLowerCase())) {
      data.media_type = null; data.media_file_id = null;
    } else {
      return send(env, chatId, "🐬 Пришли фотографию или видео для поста. Если медиа не нужно — напиши <code>нет</code>.");
    }
    await saveWizard(env, uid, "style", data);
    return send(env, chatId, "🐬 <b>4/11. Выбери цвет кнопки участия:</b>", { reply_markup: { inline_keyboard: [
      [{ text: "🔵 СИНИЙ", style: "primary", callback_data: "wiz:style:primary" }],
      [{ text: "🟢 ЗЕЛЁНЫЙ", style: "success", callback_data: "wiz:style:success" }],
      [{ text: "🔴 КРАСНЫЙ", style: "danger", callback_data: "wiz:style:danger" }]
    ] } });
  }
  if (!value) return send(env, chatId, "🐬 Пришли, пожалуйста, текстом — так я смогу сохранить этот шаг.");

  if (session.step === "title") {
    if (value.length < 2 || value.length > 180) return send(env, chatId, "🐬 Название должно быть от 2 до 180 символов. Попробуй ещё раз:");
    data.title = value;
    await saveWizard(env, uid, "description", data);
    return send(env, chatId, "🐬 <b>2/11. Добавь описание розыгрыша</b> (до 400 символов). Напиши <code>нет</code>, если описание не нужно:");
  }
  if (session.step === "description") {
    if (value.length > 400) return send(env, chatId, "🐬 Описание слишком длинное. Максимум 400 символов:");
    data.description = ["нет", "пропустить", "-"].includes(value.toLowerCase()) ? "" : value;
    await saveWizard(env, uid, "media", data);
    return send(env, chatId, "🐬 <b>3/11. Пришли фото или видео для красивого поста.</b>\nЕсли медиа не нужно — напиши <code>нет</code>.");
  }
  if (session.step === "button_text") {
    if (value.length < 1 || value.length > 50) return send(env, chatId, "🐬 Текст кнопки должен быть от 1 до 50 символов. Например: 🎁 Участвовать");
    data.button_text = value;
    await saveWizard(env, uid, "winners", data);
    return send(env, chatId, "🐬 <b>6/11. Сколько будет победителей?</b> Напиши число от <b>1 до 100</b>:");
  }
  if (session.step === "winners") {
    const count = Number(value);
    if (!Number.isInteger(count) || count < 1 || count > 100) return send(env, chatId, "🐬 Нужно целое число от 1 до 100. Попробуй ещё раз:");
    data.winners_count = count;
    await saveWizard(env, uid, "publish_choice", data);
    return promptPublishChoice(env, chatId);
  }
  if (session.step === "starts_at") {
    const timestamp = parseLocalDateTime(value, env);
    if (!timestamp || timestamp <= now()) return send(env, chatId, `🐬 Не получилось распознать дату или время уже прошло. Пришли будущую дату в формате <code>дд.мм.гггг чч:мм</code> (${esc(getTimeZone(env))}):`);
    data.starts_at = timestamp;
    await saveWizard(env, uid, "finish_mode", data);
    return promptFinishMode(env, chatId);
  }
  if (session.step === "ends_at") {
    const timestamp = parseLocalDateTime(value, env);
    if (!timestamp || timestamp <= data.starts_at) return send(env, chatId, `🐬 Завершение должно быть позже публикации. Пришли дату в формате <code>дд.мм.гггг чч:мм</code> (${esc(getTimeZone(env))}):`);
    data.ends_at = timestamp;
    data.finish_mode = "time";
    await saveWizard(env, uid, "required_channels", data);
    return send(env, chatId, "🐬 <b>10/11. Нужны ли обязательные каналы для участия?</b>\nПришли @username или ID каналов через пробел или запятую (до 10). Если не нужны — напиши <code>нет</code>.\n\nБот должен быть администратором каждого обязательного канала.");
  }
  if (session.step === "target_participants") {
    const count = Number(value);
    if (!Number.isInteger(count) || count < 1 || count > 1000000) return send(env, chatId, "🐬 Укажи целое число участников от 1 до 1 000 000.");
    data.target_participants = count;
    data.finish_mode = "participants";
    data.ends_at = FAR_FUTURE_TIMESTAMP;
    await saveWizard(env, uid, "required_channels", data);
    return send(env, chatId, "🐬 <b>10/11. Нужны ли обязательные каналы для участия?</b>\nПришли @username или ID каналов через пробел или запятую (до 10). Если не нужны — напиши <code>нет</code>.\n\nБот должен быть администратором каждого обязательного канала.");
  }
  if (session.step === "required_channels") {
    try { data.required_chats = await resolveRequiredChannels(env, value); }
    catch (error) { return send(env, chatId, "🐬 Не получилось проверить каналы: " + esc(error.message || "ошибка Telegram") + "\nПопробуй ещё раз или напиши <code>нет</code>."); }
    await saveWizard(env, uid, "target_chat", data);
    return send(env, chatId, "🐬 <b>11/11. Куда публиковать розыгрыш?</b> Пришли <b>ID группы/канала</b> или <b>@username публичного канала</b>.\n\nБот должен быть администратором с правом публикации сообщений, а ты — администратором этого чата.");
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
    return send(env, message.chat.id, `🐬 Не получилось проверить место публикации: ${esc(error.message || "ошибка Telegram")} .\nПроверь ID/@username и права администратора, затем пришли значение ещё раз.`);
  }

  const finishMode = data.finish_mode === "participants" ? "participants" : "time";
  const startsAt = Number(data.starts_at) || now();
  const endsAt = finishMode === "time" ? Number(data.ends_at) : FAR_FUTURE_TIMESTAMP;
  const targetParticipants = finishMode === "participants" ? Number(data.target_participants) : null;
  const insert = await env.DB.prepare(`INSERT INTO giveaways(chat_id,creator_id,prize,winners_count,starts_at,ends_at,created_at,finish_mode,target_participants,required_chats)
    VALUES(?,?,?,?,?,?,?,?,?,?)`)
    .bind(String(destination.id), String(message.from.id), data.title, data.winners_count, startsAt, endsAt, now(), finishMode, targetParticipants, JSON.stringify(data.required_chats || [])).run();
  const giveawayId = Number(insert.meta.last_row_id);
  await env.DB.prepare("INSERT INTO giveaway_meta(giveaway_id,button_text,button_style,published,selected_winners_json,post_type,description,media_type,media_file_id) VALUES(?,?,?,?,?,?,?,?,?)")
    .bind(giveawayId, data.button_text, data.button_style || "primary", 0, "[]", "text", data.description || "", data.media_type || null, data.media_file_id || null).run();
  await ensureChat(env, destination);
  await clearWizard(env, message.from.id);
  const finishLabel = finishMode === "time" ? formatDate(endsAt, env) : `после ${targetParticipants} участников`;
  await send(env, message.chat.id,
    `🐬 <b>Розыгрыш #${giveawayId} готов!</b>\nНазвание: <b>${esc(data.title)}</b>\nПобедителей: <b>${data.winners_count}</b>\nПубликация: <b>${startsAt <= now() ? "сразу после создания" : formatDate(startsAt, env)}</b>\nЗавершение: <b>${esc(finishLabel)}</b>\nМесто: <b>${esc(destination.title || destination.username || destination.id)}</b>\n\nНастройки сохранены. Управлять розыгрышем можно через /mylot. 🐬`);
  if (startsAt <= now()) {
    try { await publishGiveaway(env, await getGiveaway(env, giveawayId)); }
    catch (error) { console.error("immediate_giveaway_publish", giveawayId, String(error.message || error).slice(0, 200)); await send(env, message.chat.id, `🐬 Не получилось отправить пост сразу. Я попробую опубликовать его автоматически в следующем цикле проверки. Ошибка: ${esc(error.message || "Telegram API")}`); }
  }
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
  await env.DB.prepare("INSERT INTO giveaway_meta(giveaway_id,button_text,button_style,published,selected_winners_json,post_type) VALUES(?,?,?,?,?,?)")
    .bind(id, "🎁 Участвовать", "success", 1, "[]", "text").run();
  const legacyLot = await getGiveaway(env, id);
  const post = await sendGiveawayPost(env, legacyLot, { button_text: "🎁 Участвовать", button_style: "success" });
  await env.DB.prepare("UPDATE giveaways SET message_id=? WHERE id=?").bind(post.message_id, id).run();
  await env.DB.prepare("UPDATE giveaway_meta SET post_type=? WHERE giveaway_id=?").bind(post.photo ? "photo" : "text", id).run();
  return send(env, message.chat.id, `🐬 Быстрый розыгрыш #${id} создан! Итоги будут опубликованы автоматически. 🐬`);
}
function escapeWithin(value, limit) {
  let result = "";
  for (const character of String(value ?? "")) {
    const escaped = esc(character);
    if (result.length + escaped.length > limit) break;
    result += escaped;
  }
  return result;
}
function giveawayPostText(giveaway, meta = {}, env = {}) {
  const finishLabel = giveaway.finish_mode === "participants"
    ? `когда наберётся ${Number(giveaway.target_participants) || 0} участников`
    : formatDate(giveaway.ends_at, env);
  const hasMedia = Boolean(meta.media_file_id && ["photo", "video"].includes(meta.media_type));
  const prize = hasMedia ? escapeWithin(giveaway.prize, 250) : esc(giveaway.prize);
  const descriptionText = hasMedia ? escapeWithin(meta.description || "", 250) : esc(meta.description || "");
  const description = descriptionText ? `\n\n${descriptionText}` : "";
  return `<b>🐬 РОЗЫГРЫШ #${giveaway.id}</b>\n\n🎁 <b>${prize}</b>${description}\n\n🏆 Победителей: <b>${giveaway.winners_count}</b>\n⏰ Завершение: <b>${esc(finishLabel)}</b>\n\nНажми кнопку ниже, чтобы принять участие. Желаю удачи! 🐬`;
}
async function giveawayKeyboard(id, meta = {}, env) {
  return { inline_keyboard: [[{ text: meta.button_text || "🎁 Участвовать", style: meta.button_style || "primary", callback_data: "join:" + id }]] };
}
async function sendGiveawayPhoto(env, chatId, caption, replyMarkup) {
  if (!env.ASSETS) return { ...await send(env, chatId, caption, { reply_markup: replyMarkup }), _photo: false };
  const asset = await env.ASSETS.fetch(new Request("https://assets.local/giveaway.jpg"));
  if (!asset.ok) return { ...await send(env, chatId, caption, { reply_markup: replyMarkup }), _photo: false };
  const form = new FormData();
  form.set("chat_id", String(chatId));
  form.set("photo", new Blob([await asset.arrayBuffer()], { type: "image/jpeg" }), "giveaway.jpg");
  form.set("caption", caption);
  form.set("parse_mode", "HTML");
  form.set("reply_markup", JSON.stringify(replyMarkup));
  const response = await fetch(`${API(env)}/sendPhoto`, { method: "POST", body: form });
  const result = await response.json().catch(() => ({ ok: false, description: "Invalid Telegram response" }));
  if (!response.ok || !result.ok) throw new Error(`Telegram sendPhoto: ${result.description || response.status}`);
  return { ...result.result, _photo: true };
}
async function sendGiveawayPost(env, lot, meta = {}) {
  const text = giveawayPostText(lot, meta, env);
  const replyMarkup = await giveawayKeyboard(lot.id, meta, env);
  if (meta.media_file_id && ["photo", "video"].includes(meta.media_type)) {
    const method = meta.media_type === "video" ? "sendVideo" : "sendPhoto";
    const field = meta.media_type === "video" ? "video" : "photo";
    const posted = await tg(env, method, { chat_id: lot.chat_id, [field]: meta.media_file_id, caption: text, parse_mode: "HTML", reply_markup: replyMarkup });
    return { ...posted, _postType: meta.media_type };
  }
  const posted = await sendGiveawayPhoto(env, lot.chat_id, text, replyMarkup);
  return { ...posted, _postType: posted._photo ? "photo" : "text" };
}
async function editGiveawayPost(env, lot, meta = {}) {
  if (!lot.message_id) return;
  const text = giveawayPostText(lot, meta, env);
  const replyMarkup = await giveawayKeyboard(lot.id, meta, env);
  if (meta.post_type !== "text") return tg(env, "editMessageCaption", { chat_id: lot.chat_id, message_id: lot.message_id, caption: text, parse_mode: "HTML", reply_markup: replyMarkup });
  return tg(env, "editMessageText", { chat_id: lot.chat_id, message_id: lot.message_id, text, parse_mode: "HTML", reply_markup: replyMarkup });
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
async function getGiveawayStats(env, id) {
  const [totals, recentHour, recentDay] = await Promise.all([
    env.DB.prepare("SELECT COUNT(*) AS total, MIN(joined_at) AS first_join, MAX(joined_at) AS last_join FROM giveaway_entries WHERE giveaway_id=? AND valid=1").bind(id).first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM giveaway_entries WHERE giveaway_id=? AND valid=1 AND joined_at>=?").bind(id, now() - 3600).first(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM giveaway_entries WHERE giveaway_id=? AND valid=1 AND joined_at>=?").bind(id, now() - 86400).first()
  ]);
  return { total: Number(totals?.total || 0), firstJoin: totals?.first_join || null, lastJoin: totals?.last_join || null, lastHour: Number(recentHour?.n || 0), lastDay: Number(recentDay?.n || 0) };
}
async function showGiveawayMenu(env, chatId, id) {
  const lot = await getGiveaway(env, id);
  if (!lot) return send(env, chatId, "🐬 Не нашёл такой розыгрыш. Обнови список командой /mylot.");
  const meta = await getGiveawayMeta(env, id) || {};
  const stats = await getGiveawayStats(env, id);
  const published = Boolean(lot.message_id);
  const finishLabel = lot.finish_mode === "participants" ? "при " + (Number(lot.target_participants) || 0) + " участниках" : formatDate(lot.ends_at, env);
  const colorLabel = ({ primary: "🔵 Синий", success: "🟢 Зелёный", danger: "🔴 Красный" })[meta.button_style] || "🔵 Синий";
  const requiredChannels = JSON.parse(lot.required_chats || "[]");
  const statusLabel = lot.status === "active" ? "активен" : lot.status === "finished" ? "завершён" : "отменён";
  const text = "🐬 <b>Розыгрыш #" + lot.id + "</b>\nНазвание: <b>" + esc(lot.prize) + "</b>\nУчастников: <b>" + stats.total + "</b>\nПобедителей: <b>" + lot.winners_count + "</b>\nПубликация: <b>" + esc(formatDate(lot.starts_at, env)) + "</b>" + (published ? " (опубликован)" : " (запланирована)") + "\nЗавершение: <b>" + esc(finishLabel) + "</b>\nОбязательных каналов: <b>" + requiredChannels.length + "</b>\nСтатус: <b>" + statusLabel + "</b>\nКнопка: " + esc(meta.button_text || "🎁 Участвовать") + "\nЦвет: " + esc(colorLabel);
  const keyboard = [];
  if (lot.status === "active") {
    keyboard.push([{ text: "✏️ Изменить название", callback_data: "lot:edittext:" + id }, { text: "📝 Изменить описание", callback_data: "lot:editdescription:" + id }]);
    keyboard.push([{ text: "🔤 Изменить текст кнопки", callback_data: "lot:editbutton:" + id }]);
    if (!published) keyboard.push([{ text: "🖼 Добавить / заменить медиа", callback_data: "lot:editmedia:" + id }]);
    keyboard.push([{ text: "🎨 Цвет кнопки", callback_data: "lot:colors:" + id }, { text: "🏆 Победителей", callback_data: "lot:editwinners:" + id }]);
    if (!published) keyboard.push([{ text: "📅 Дата публикации", callback_data: "lot:editstart:" + id }]);
    keyboard.push([{ text: "🔁 Условие завершения", callback_data: "lot:finishmode:" + id }]);
    if (lot.finish_mode === "time") keyboard.push([{ text: "⏰ Дата завершения", callback_data: "lot:editend:" + id }]);
    else keyboard.push([{ text: "👥 Порог участников", callback_data: "lot:editparticipants:" + id }]);
    keyboard.push([{ text: "📢 Обязательные каналы", callback_data: "lot:editrequired:" + id }]);
    keyboard.push([{ text: "📊 Статистика", callback_data: "lot:stats:" + id }, { text: "👀 Участники", callback_data: "lot:participants:" + id + ":0" }]);
    keyboard.push([{ text: "🏁 Завершить сейчас", callback_data: "lot:finish:" + id }]);
    keyboard.push([{ text: "🛑 Отменить розыгрыш", callback_data: "lot:cancel:" + id }]);
  } else {
    keyboard.push([{ text: "📊 Статистика", callback_data: "lot:stats:" + id }]);
    if (lot.status === "finished") keyboard.push([{ text: "👑 Посмотреть победителей", callback_data: "lot:winners:" + id }]);
  }
  if (published && lot.status === "active") keyboard.push([{ text: "🎁 Обновить кнопку участия", callback_data: "lot:refreshapp:" + id }]);
  keyboard.push([{ text: "↩️ К списку", callback_data: "lot:list" }]);
  return send(env, chatId, text, { reply_markup: { inline_keyboard: keyboard } });
}
async function beginLotEdit(env, query, type, id) {
  const lot = await getGiveaway(env, id);
  if (!lot || lot.status !== "active") return answerCb(env, query.id, "Этот розыгрыш уже недоступен для изменения.", true);
  if (type === "editstart" && lot.message_id) return answerCb(env, query.id, "Пост уже опубликован — время публикации изменить нельзя.", true);
  if (type === "editmedia" && lot.message_id) return answerCb(env, query.id, "Медиа можно заменить до публикации розыгрыша.", true);
  const config = {
    edittext: ["lot_text", "🐬 Напиши новое название розыгрыша (до 180 символов):"],
    editdescription: ["lot_description", "🐬 Напиши новое описание (до 400 символов). Чтобы убрать описание, напиши <code>нет</code>:"],
    editmedia: ["lot_media", "🐬 Пришли новую фотографию или видео. Чтобы убрать своё медиа и использовать стандартную обложку DolphinHelp, напиши <code>нет</code>:"],
    editbutton: ["lot_button", "🐬 Напиши новый текст кнопки участия (от 1 до 50 символов):"],
    editwinners: ["lot_winners", "🐬 Напиши новое количество победителей от 1 до 100:"],
    editstart: ["lot_start", "🐬 Пришли новую дату публикации в формате <code>дд.мм.гггг чч:мм</code> (" + esc(getTimeZone(env)) + "):"],
    editend: ["lot_end", "🐬 Пришли новую дату завершения в формате <code>дд.мм.гггг чч:мм</code> (" + esc(getTimeZone(env)) + "):"],
    editparticipants: ["lot_participants", "🐬 Напиши новый порог участников от 1 до 1 000 000:"],
    editrequired: ["lot_required", "🐬 Пришли @username или ID обязательных каналов через пробел/запятую (до 10). Напиши <code>нет</code>, чтобы убрать обязательную подписку. Бот должен быть администратором каждого канала:"]
  }[type];
  if (!config) return answerCb(env, query.id, "Неизвестный параметр.", true);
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
  if (session.step === "lot_media" && lot.message_id) {
    await clearWizard(env, message.from.id);
    return send(env, message.chat.id, "🐬 Розыгрыш уже опубликован. Медиа можно менять до публикации.");
  }
  if (session.step === "lot_media") {
    const photo = Array.isArray(message.photo) && message.photo.length ? message.photo[message.photo.length - 1] : null;
    const video = message.video || null;
    if (photo) await env.DB.prepare("UPDATE giveaway_meta SET media_type='photo',media_file_id=? WHERE giveaway_id=?").bind(photo.file_id, lot.id).run();
    else if (video) await env.DB.prepare("UPDATE giveaway_meta SET media_type='video',media_file_id=? WHERE giveaway_id=?").bind(video.file_id, lot.id).run();
    else if (["нет", "убрать", "удалить"].includes(value.toLowerCase())) await env.DB.prepare("UPDATE giveaway_meta SET media_type=NULL,media_file_id=NULL WHERE giveaway_id=?").bind(lot.id).run();
    else return send(env, message.chat.id, "🐬 Пришли фотографию, видео или напиши <code>нет</code>.");
  } else if (session.step === "lot_text") {
    if (value.length < 2 || value.length > 180) return send(env, message.chat.id, "🐬 Текст должен быть от 2 до 180 символов. Попробуй ещё раз:");
    await env.DB.prepare("UPDATE giveaways SET prize=? WHERE id=?").bind(value, lot.id).run();
  } else if (session.step === "lot_description") {
    if (value.length > 400) return send(env, message.chat.id, "🐬 Описание должно быть не длиннее 400 символов. Попробуй ещё раз:");
    const description = ["нет", "убрать", "удалить"].includes(value.toLowerCase()) ? "" : value;
    await env.DB.prepare("UPDATE giveaway_meta SET description=? WHERE giveaway_id=?").bind(description, lot.id).run();
  } else if (session.step === "lot_button") {
    if (value.length < 1 || value.length > 50) return send(env, message.chat.id, "🐬 Текст кнопки должен быть от 1 до 50 символов. Попробуй ещё раз:");
    await env.DB.prepare("UPDATE giveaway_meta SET button_text=? WHERE giveaway_id=?").bind(value, lot.id).run();
  } else if (session.step === "lot_winners") {
    const count = Number(value);
    if (!Number.isInteger(count) || count < 1 || count > 100) return send(env, message.chat.id, "🐬 Нужно число от 1 до 100. Попробуй ещё раз:");
    await env.DB.prepare("UPDATE giveaways SET winners_count=? WHERE id=?").bind(count, lot.id).run();
    await env.DB.prepare("UPDATE giveaway_meta SET selected_winners_json='[]' WHERE giveaway_id=?").bind(lot.id).run();
  } else if (session.step === "lot_start") {
    const timestamp = parseLocalDateTime(value, env);
    if (!timestamp || timestamp <= now() || timestamp >= lot.ends_at) return send(env, message.chat.id, "🐬 Дата должна быть в будущем и раньше даты завершения. Формат: <code>дд.мм.гггг чч:мм</code>.");
    await env.DB.prepare("UPDATE giveaways SET starts_at=? WHERE id=?").bind(timestamp, lot.id).run();
  } else if (session.step === "lot_end") {
    const timestamp = parseLocalDateTime(value, env);
    if (!timestamp || timestamp <= Math.max(now(), lot.starts_at)) return send(env, message.chat.id, "🐬 Дата завершения должна быть в будущем и позже публикации. Попробуй ещё раз:");
    await env.DB.prepare("UPDATE giveaways SET ends_at=?,finish_mode='time',target_participants=NULL WHERE id=?").bind(timestamp, lot.id).run();
  } else if (session.step === "lot_participants") {
    const count = Number(value);
    if (!Number.isInteger(count) || count < 1 || count > 1000000) return send(env, message.chat.id, "🐬 Укажи целое число от 1 до 1 000 000.");
    await env.DB.prepare("UPDATE giveaways SET ends_at=?,finish_mode='participants',target_participants=? WHERE id=?").bind(FAR_FUTURE_TIMESTAMP, count, lot.id).run();
  } else if (session.step === "lot_required") {
    let channelIds;
    try { channelIds = await resolveRequiredChannels(env, value); }
    catch (error) { return send(env, message.chat.id, "🐬 Не получилось сохранить каналы: " + esc(error.message || "ошибка Telegram") + "\nПопробуй ещё раз или напиши <code>нет</code>."); }
    await env.DB.prepare("UPDATE giveaways SET required_chats=? WHERE id=?").bind(JSON.stringify(channelIds), lot.id).run();
  }
  await clearWizard(env, message.from.id);
  const updated = await getGiveaway(env, lot.id);
  if (updated.message_id) {
    const meta = await getGiveawayMeta(env, lot.id) || {};
    try { await editGiveawayPost(env, updated, meta); }
    catch (error) {
      console.error("giveaway_edit_post", lot.id, String(error.message || error).slice(0, 180));
      return send(env, message.chat.id, "🐬 Настройки сохранены, но Telegram не смог обновить публикацию. Открой /mylot и проверь публикацию.");
    }
  }
  return send(env, message.chat.id, "🐬 Розыгрыш #" + lot.id + " обновлён. Новые настройки уже сохранены!");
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
  if (!isAdmin(message.from.id)) return send(env, message.chat.id, "🐬 Управление выбором победителей доступно только организаторам.");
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
  const countRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM giveaway_entries WHERE giveaway_id=? AND valid=1").bind(id).first();
  const totalParticipants = Number(countRow?.n || 0);
  if (!totalParticipants) return send(env, chatId, `🐬 В розыгрыше #${id} пока нет участников.`);
  const selected = JSON.parse(meta.selected_winners_json || "[]").map(String);
  const perPage = 15;
  const pageCount = Math.max(1, Math.ceil(totalParticipants / perPage));
  const safePage = Math.min(Math.max(0, Number(page) || 0), pageCount - 1);
  const entries = await env.DB.prepare("SELECT user_id,username,display_name FROM giveaway_entries WHERE giveaway_id=? AND valid=1 ORDER BY joined_at ASC LIMIT ? OFFSET ?").bind(id, perPage, safePage * perPage).all();
  const current = entries.results;
  const keyboard = current.map((entry) => [{
    text: `${selected.includes(String(entry.user_id)) ? "✅" : "▫️"} ${String(entry.display_name).slice(0, 36)}${entry.username ? ` (@${entry.username})` : ""}`,
    callback_data: `dr:pick:${id}:${entry.user_id}:${safePage}`
  }]);
  const controls = [];
  if (safePage > 0) controls.push({ text: "⬅️", callback_data: `dr:page:${id}:${safePage - 1}` });
  controls.push({ text: `${safePage + 1}/${pageCount}`, callback_data: `dr:page:${id}:${safePage}` });
  if (safePage + 1 < pageCount) controls.push({ text: "➡️", callback_data: `dr:page:${id}:${safePage + 1}` });
  keyboard.push(controls);
  keyboard.push([{ text: "♻️ Сбросить выбор", callback_data: `dr:clear:${id}` }]);
  keyboard.push([{ text: "✅ Сохранить выбор", callback_data: `dr:done:${id}` }]);
  return send(env, chatId, `🐬 <b>Тихий выбор — розыгрыш #${id}</b>\nВсего участников: ${totalParticipants}\nНужно выбрать победителей: <b>${lot.winners_count}</b>\nУже выбрано: <b>${selected.length}</b>\n\nНажимай на участников, чтобы добавить или убрать отметку. Выбор увидят только организаторы.`, { reply_markup: { inline_keyboard: keyboard } });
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
        if (["left", "kicked"].includes(member.status)) return answerCb(env, query.id, "Проверь, подписан ли ты на все необходимые каналы, и попробуй снова.", true);
      } catch {
        return answerCb(env, query.id, "Не удалось проверить подписку. Попробуй позже.", true);
      }
    }
    const inserted = await env.DB.prepare("INSERT OR IGNORE INTO giveaway_entries(giveaway_id,user_id,username,display_name,joined_at) VALUES(?,?,?,?,?)")
      .bind(id, userId, query.from.username || null, displayName(query.from), now()).run();
    if (inserted.meta.changes && lot.finish_mode === "participants") {
      const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM giveaway_entries WHERE giveaway_id=? AND valid=1").bind(id).first();
      if (Number(count?.n || 0) >= Number(lot.target_participants || 0)) {
        await answerCb(env, query.id, "🐬 Порог участников достигнут! Завершаю розыгрыш…");
        await finishGiveaway(env, lot, false);
        return;
      }
    }
    return answerCb(env, query.id, inserted.meta.changes ? "🐬 Готово! Ты участвуешь. Удачи! 🐬" : "🐬 Ты уже участвуешь в этом розыгрыше. Удачи! 🐬");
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
    await answerCb(env, query.id, `Цвет сохранён: ${style === "primary" ? "синий" : style === "success" ? "зелёный" : "красный"}.`);
    return send(env, userId, "🐬 <b>5/11. Какой текст написать на кнопке участия?</b>\nНапример: 🎁 Участвовать или 🐬 Я в деле");
  }
  if (data === "wiz:publish:now" || data === "wiz:publish:schedule") {
    const session = await getWizard(env, userId);
    if (!session || session.step !== "publish_choice") return answerCb(env, query.id, "Этот шаг уже неактуален. Начни заново через /newrz.", true);
    const payload = JSON.parse(session.data_json || "{}");
    if (data === "wiz:publish:now") {
      payload.starts_at = now();
      await saveWizard(env, userId, "finish_mode", payload);
      await answerCb(env, query.id, "Розыгрыш будет опубликован сразу после заполнения анкеты.");
      return promptFinishMode(env, userId);
    }
    await saveWizard(env, userId, "schedule_choice", payload);
    await answerCb(env, query.id, "Выбери удобный вариант расписания.");
    return promptScheduleChoice(env, userId);
  }
  if (data.startsWith("wiz:sched:")) {
    const option = data.split(":")[2];
    const session = await getWizard(env, userId);
    if (!session || session.step !== "schedule_choice") return answerCb(env, query.id, "Этот шаг уже неактуален. Начни заново через /newrz.", true);
    const payload = JSON.parse(session.data_json || "{}");
    const offsets = { "10m": 600, "1h": 3600, "1d": 86400, "1w": 7 * 86400 };
    if (option === "custom") {
      await saveWizard(env, userId, "starts_at", payload);
      await answerCb(env, query.id, "Жду дату и время.");
      return send(env, userId, `🐬 Введи дату публикации в формате <code>дд.мм.гггг чч:мм</code>.\nНапример, ближайший час будет: <code>${formatDate(now() + 3600, env)}</code>. Часовой пояс: <code>${esc(getTimeZone(env))}</code>.`);
    }
    if (!offsets[option]) return answerCb(env, query.id, "Неизвестный вариант расписания.", true);
    payload.starts_at = now() + offsets[option];
    await saveWizard(env, userId, "finish_mode", payload);
    await answerCb(env, query.id, `Публикация запланирована на ${formatDate(payload.starts_at, env)}.`);
    return promptFinishMode(env, userId);
  }
  if (data === "wiz:finish:time" || data === "wiz:finish:participants") {
    const session = await getWizard(env, userId);
    if (!session || session.step !== "finish_mode") return answerCb(env, query.id, "Этот шаг уже неактуален. Начни заново через /newrz.", true);
    const payload = JSON.parse(session.data_json || "{}");
    if (data === "wiz:finish:time") {
      payload.finish_mode = "time";
      await saveWizard(env, userId, "ends_at", payload);
      await answerCb(env, query.id, "Выбрано завершение по времени.");
      return send(env, userId, `🐬 <b>9/11. Когда завершить розыгрыш?</b>\nВведи дату в формате <code>дд.мм.гггг чч:мм</code>.\nПример через день: <code>${formatDate(Math.max(now() + 86400, Number(payload.starts_at) + 3600), env)}</code>. Часовой пояс: <code>${esc(getTimeZone(env))}</code>.`);
    }
    payload.finish_mode = "participants";
    await saveWizard(env, userId, "target_participants", payload);
    await answerCb(env, query.id, "Выбрано завершение по количеству участников.");
    return send(env, userId, "🐬 <b>9/11. Сколько человек должны нажать «Участвовать»?</b>\nНапиши число от 1 до 1 000 000. Когда будет достигнут этот порог, я автоматически завершу розыгрыш и опубликую результаты.");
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
  match = /^lot:(edittext|editdescription|editmedia|editbutton|editwinners|editstart|editend|editparticipants|editrequired):(\d+)$/.exec(data);
  if (match) return beginLotEdit(env, query, match[1], Number(match[2]));
  match = /^lot:refreshapp:([0-9]+)$/.exec(data);
  if (match) {
    const lot = await getGiveaway(env, Number(match[1]));
    if (!lot || !lot.message_id) return answerCb(env, query.id, "Опубликованный розыгрыш не найден.", true);
    await answerCb(env, query.id, "Обновляю кнопку участия…");
    const meta = await getGiveawayMeta(env, lot.id) || {};
    await editGiveawayPost(env, lot, meta);
    return send(env, query.from.id, "🐬 Обычная кнопка участия обновлена в публикации розыгрыша #" + lot.id + "!");
  }
  match = /^lot:finishmode:(\d+)$/.exec(data);
  if (match) {
    const lot = await getGiveaway(env, Number(match[1]));
    if (!lot || lot.status !== "active") return answerCb(env, query.id, "Розыгрыш уже завершён.", true);
    await answerCb(env, query.id, "Выбери условие завершения.");
    return send(env, query.from.id, `🐬 Как завершать розыгрыш #${lot.id}?`, { reply_markup: { inline_keyboard: [
      [{ text: "⏰ По времени", callback_data: `lot:finishmode:${lot.id}:time` }],
      [{ text: "👥 По количеству участников", callback_data: `lot:finishmode:${lot.id}:participants` }]
    ] } });
  }
  match = /^lot:finishmode:(\d+):(time|participants)$/.exec(data);
  if (match) {
    const lot = await getGiveaway(env, Number(match[1]));
    if (!lot || lot.status !== "active") return answerCb(env, query.id, "Розыгрыш уже завершён.", true);
    if (match[2] === "time") return beginLotEdit(env, query, "editend", Number(match[1]));
    return beginLotEdit(env, query, "editparticipants", Number(match[1]));
  }
  match = /^lot:colors:(\d+)$/.exec(data);
  if (match) {
    const lot = await getGiveaway(env, Number(match[1]));
    if (!lot || lot.status !== "active") return answerCb(env, query.id, "Розыгрыш уже завершён.", true);
    await answerCb(env, query.id, "Выбери новый цвет кнопки.");
    return send(env, query.from.id, `🐬 Выбери цвет кнопки для розыгрыша #${match[1]}:`, { reply_markup: { inline_keyboard: [
      [{ text: "🔵 СИНИЙ", style: "primary", callback_data: `lot:color:${match[1]}:primary` }],
      [{ text: "🟢 ЗЕЛЁНЫЙ", style: "success", callback_data: `lot:color:${match[1]}:success` }],
      [{ text: "🔴 КРАСНЫЙ", style: "danger", callback_data: `lot:color:${match[1]}:danger` }]
    ] } });
  }
  match = /^lot:color:(\d+):(primary|success|danger)$/.exec(data);
  if (match) {
    const lot = await getGiveaway(env, Number(match[1]));
    if (!lot || lot.status !== "active") return answerCb(env, query.id, "Розыгрыш уже завершён.", true);
    await env.DB.prepare("UPDATE giveaway_meta SET button_style=? WHERE giveaway_id=?").bind(match[2], lot.id).run();
    const updated = await getGiveawayMeta(env, lot.id) || {};
    if (lot.message_id) await editGiveawayPost(env, lot, updated);
    await answerCb(env, query.id, "Цвет кнопки сохранён.");
    return send(env, query.from.id, `🐬 Цвет кнопки розыгрыша #${lot.id} обновлён!`);
  }
  match = /^lot:stats:(\d+)$/.exec(data);
  if (match) {
    const id = Number(match[1]);
    const lot = await getGiveaway(env, id);
    if (!lot) return answerCb(env, query.id, "Розыгрыш не найден.", true);
    const stats = await getGiveawayStats(env, id);
    await answerCb(env, query.id, "Статистика готова.");
    const body = "📊 <b>Статистика розыгрыша #" + id + "</b>\n🎁 Приз: <b>" + esc(lot.prize) + "</b>\n👥 Всего участников: <b>" + stats.total + "</b>\n🕐 За последний час: <b>" + stats.lastHour + "</b>\n📅 За последние сутки: <b>" + stats.lastDay + "</b>\nПервый участник: " + (stats.firstJoin ? esc(formatDate(stats.firstJoin, env)) : "—") + "\nПоследний участник: " + (stats.lastJoin ? esc(formatDate(stats.lastJoin, env)) : "—") + "\nСтатус: <b>" + lot.status + "</b>";
    return send(env, query.from.id, body, { reply_markup: { inline_keyboard: [[{ text: "👀 Открыть список участников", callback_data: "lot:participants:" + id + ":0" }], [{ text: "↩️ К розыгрышу", callback_data: "lot:view:" + id }]] } });
  }
  match = /^lot:participants:(\d+)(?::(\d+))?$/.exec(data);
  if (match) {
    const id = Number(match[1]);
    const page = Number(match[2] || 0);
    const lot = await getGiveaway(env, id);
    if (!lot) return answerCb(env, query.id, "Розыгрыш не найден.", true);
    const stats = await getGiveawayStats(env, id);
    const pageSize = 20;
    const pageCount = Math.max(1, Math.ceil(stats.total / pageSize));
    const safePage = Math.min(Math.max(0, page), pageCount - 1);
    const rows = await env.DB.prepare("SELECT user_id,display_name,username,joined_at FROM giveaway_entries WHERE giveaway_id=? AND valid=1 ORDER BY joined_at ASC LIMIT ? OFFSET ?").bind(id, pageSize, safePage * pageSize).all();
    const list = rows.results.map((row, i) => (safePage * pageSize + i + 1) + '. <a href="tg://user?id=' + esc(row.user_id) + '">' + esc(row.display_name) + '</a>' + (row.username ? " (@" + esc(row.username) + ")" : "") + " <i>— " + esc(formatDate(row.joined_at, env)) + "</i>").join("\n");
    const keyboard = [];
    const controls = [];
    if (safePage > 0) controls.push({ text: "⬅️", callback_data: "lot:participants:" + id + ":" + (safePage - 1) });
    controls.push({ text: (safePage + 1) + "/" + pageCount, callback_data: "lot:participants:" + id + ":" + safePage });
    if (safePage + 1 < pageCount) controls.push({ text: "➡️", callback_data: "lot:participants:" + id + ":" + (safePage + 1) });
    keyboard.push(controls);
    keyboard.push([{ text: "📊 Статистика", callback_data: "lot:stats:" + id }, { text: "↩️ К розыгрышу", callback_data: "lot:view:" + id }]);
    await answerCb(env, query.id, "Страница " + (safePage + 1) + " из " + pageCount);
    return send(env, query.from.id, "👥 <b>Участники розыгрыша #" + id + "</b>\nВсего: <b>" + stats.total + "</b>\n\n" + (list || "Пока участников нет."), { reply_markup: { inline_keyboard: keyboard } });
  }
  match = /^lot:winners:(\d+)(?::(\d+))?$/.exec(data);
  if (match) {
    const lot = await getGiveaway(env, Number(match[1]));
    if (!lot || lot.status !== "finished") return answerCb(env, query.id, "Результаты ещё не готовы.", true);
    const winners = JSON.parse(lot.result_json || "[]");
    const pageSize = 25;
    const pageCount = Math.max(1, Math.ceil(winners.length / pageSize));
    const page = Math.min(Math.max(0, Number(match[2] || 0), 0), pageCount - 1);
    const shown = winners.slice(page * pageSize, (page + 1) * pageSize);
    const list = shown.map((winner, i) => (page * pageSize + i + 1) + '. <a href="tg://user?id=' + esc(winner.user_id) + '">' + esc(winner.display_name || "Участник") + "</a>" + (winner.username ? " (@" + esc(winner.username) + ")" : "")).join("\n");
    const keyboard = [];
    const controls = [];
    if (page > 0) controls.push({ text: "⬅️", callback_data: "lot:winners:" + lot.id + ":" + (page - 1) });
    controls.push({ text: (page + 1) + "/" + pageCount, callback_data: "lot:winners:" + lot.id + ":" + page });
    if (page + 1 < pageCount) controls.push({ text: "➡️", callback_data: "lot:winners:" + lot.id + ":" + (page + 1) });
    keyboard.push(controls);
    keyboard.push([{ text: "↩️ К розыгрышу", callback_data: "lot:view:" + lot.id }]);
    await answerCb(env, query.id, "Победители загружены.");
    return send(env, query.from.id, "🏆 <b>Победители розыгрыша #" + lot.id + "</b>\nСтраница " + (page + 1) + " из " + pageCount + "\n\n" + (list || "Победителей нет."), { reply_markup: { inline_keyboard: keyboard } });
  }
  match = /^lot:cancel:(\d+)$/.exec(data);
  if (match) {
    const lot = await getGiveaway(env, Number(match[1]));
    if (!lot || lot.status !== "active") return answerCb(env, query.id, "Розыгрыш уже не активен.", true);
    await answerCb(env, query.id, "Подтверди отмену.");
    return send(env, query.from.id, "🛑 <b>Отменить розыгрыш #" + lot.id + "?</b>\nУчастники больше не смогут присоединиться, итоги не будут опубликованы. Действие необратимо.", { reply_markup: { inline_keyboard: [[{ text: "Да, отменить", callback_data: "lot:cancelconfirm:" + lot.id }, { text: "Нет, оставить", callback_data: "lot:view:" + lot.id }]] } });
  }
  match = /^lot:cancelconfirm:(\d+)$/.exec(data);
  if (match) {
    const lot = await getGiveaway(env, Number(match[1]));
    if (!lot || lot.status !== "active") return answerCb(env, query.id, "Розыгрыш уже не активен.", true);
    const changed = await env.DB.prepare("UPDATE giveaways SET status='cancelled' WHERE id=? AND status='active'").bind(lot.id).run();
    if (!changed.meta.changes) return answerCb(env, query.id, "Розыгрыш уже изменён.", true);
    if (lot.message_id) {
      const meta = await getGiveawayMeta(env, lot.id) || {};
      const cancelledText = "<b>🛑 РОЗЫГРЫШ #" + lot.id + " ОТМЕНЁН</b>\n\n🎁 " + esc(lot.prize) + "\n\nОрганизатор отменил розыгрыш. Участие больше недоступно.";
      const method = meta.post_type === "text" ? "editMessageText" : "editMessageCaption";
      const field = meta.post_type === "text" ? "text" : "caption";
      await tg(env, method, { chat_id: lot.chat_id, message_id: lot.message_id, [field]: cancelledText, parse_mode: "HTML", reply_markup: { inline_keyboard: [] } }).catch(error => console.error("giveaway_cancel_post", lot.id, String(error.message || error).slice(0, 160)));
    }
    await answerCb(env, query.id, "Розыгрыш отменён.");
    return send(env, query.from.id, "🛑 Розыгрыш #" + lot.id + " отменён. Публикация больше не принимает участников.");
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
  match = /^dr:clear:(\d+)$/.exec(data);
  if (match) {
    const lot = await getGiveaway(env, Number(match[1]));
    if (!lot || lot.status !== "active") return answerCb(env, query.id, "Розыгрыш уже завершён.", true);
    await env.DB.prepare("UPDATE giveaway_meta SET selected_winners_json='[]' WHERE giveaway_id=?").bind(lot.id).run();
    await answerCb(env, query.id, "Выбор сброшен. Теперь отметь других участников.");
    return showDrawParticipants(env, query.message.chat.id, lot.id, 0);
  }
  match = /^dr:done:(\d+)$/.exec(data);
  if (match) return confirmDrawSelection(env, query, Number(match[1]));
  return answerCb(env, query.id, "Неизвестное действие.", true);
}

async function publishGiveaway(env, lot) {
  const current = await getGiveaway(env, lot.id);
  if (!current || current.status !== "active" || current.message_id || current.starts_at > now()) return;
  const meta = await getGiveawayMeta(env, current.id) || {};
  const post = await sendGiveawayPost(env, current, meta);
  const saved = await env.DB.prepare("UPDATE giveaways SET message_id=? WHERE id=? AND message_id IS NULL").bind(post.message_id, current.id).run();
  if (saved.meta.changes) await env.DB.prepare("UPDATE giveaway_meta SET published=1,post_type=? WHERE giveaway_id=?").bind(post._postType || (post._photo ? "photo" : "text"), current.id).run();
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
  if (!manual) {
    if (current.finish_mode === "participants") {
      const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM giveaway_entries WHERE giveaway_id=? AND valid=1").bind(current.id).first();
      if (Number(count?.n || 0) < Number(current.target_participants || 0)) return;
    } else if (current.ends_at > now()) return;
  }
  if (!current.message_id && current.starts_at <= now()) {
    try { await publishGiveaway(env, current); }
    catch (error) { console.error("giveaway_publish_before_finish", current.id, String(error.message || error).slice(0, 180)); }
  }
  const entries = await env.DB.prepare("SELECT user_id,username,display_name FROM giveaway_entries WHERE giveaway_id=? AND valid=1").bind(current.id).all();
  const pool = [...entries.results];
  const meta = await getGiveawayMeta(env, current.id) || {};
  const presetIds = JSON.parse(meta.selected_winners_json || "[]").map(String);
  let winners = [];
  if (presetIds.length === Number(current.winners_count)) winners = presetIds.map((id) => pool.find((entry) => String(entry.user_id) === id)).filter(Boolean);
  if (winners.length !== Number(current.winners_count)) {
    winners = [];
    while (pool.length && winners.length < current.winners_count) winners.push(pool.splice(randomIndex(pool.length), 1)[0]);
  }
  const totalParticipants = entries.results.length;
  const resultJson = JSON.stringify(winners);
  const pageSize = 30;
  const pages = [];
  for (let offset = 0; offset < winners.length; offset += pageSize) {
    pages.push(winners.slice(offset, offset + pageSize).map((winner, index) => {
      const place = offset + index + 1;
      const name = esc(String(winner.display_name || "Участник").replace(/[\r\n]/g, " ").slice(0, 48));
      const username = winner.username ? " / @" + esc(String(winner.username).replace(/[\r\n]/g, " ").slice(0, 32)) : "";
      return place + '. <a href="tg://user?id=' + esc(winner.user_id) + '">' + name + "</a>" + username;
    }).join("\n"));
  }
  const totalPages = Math.max(1, pages.length);
  const firstPage = pages[0] || "Победителей нет.";
  const resultsText = winners.length
    ? "<b>🐬 Результаты розыгрыша #" + current.id + "</b>\n🎁 Приз: <b>" + esc(current.prize) + "</b>\n👥 Участников: <b>" + totalParticipants + "</b>\n🏆 Победителей: <b>" + winners.length + "</b>\n\n<b>Список победителей:</b>\n" + firstPage + (totalPages > 1 ? "\n\n<i>Часть 1 из " + totalPages + ". Продолжение ниже.</i>" : "") + "\n\nПоздравляем победителей! А всем остальным спасибо за участие — впереди ещё много розыгрышей. 🐬"
    : "<b>🐬 Розыгрыш #" + current.id + " завершён</b>\n🎁 Приз: <b>" + esc(current.prize) + "</b>\n👥 Участников: <b>" + totalParticipants + "</b>\n\nУчастников оказалось недостаточно, чтобы определить победителей. Спасибо, что заглянули! 🐬";

  let resultPost;
  try {
    let replyMarkup;
    if (winners.length) {
      const bot = await tg(env, "getMe", {});
      replyMarkup = { inline_keyboard: [[{ text: "🔎 Проверить результаты", url: `https://t.me/${bot.username}?start=check_${current.id}`, style: "primary" }]] };
    }
    resultPost = await send(env, current.chat_id, resultsText, replyMarkup ? { reply_markup: replyMarkup } : {});
  } catch (error) {
    await env.DB.prepare("UPDATE giveaways SET status='active',result_json=NULL WHERE id=? AND status='finished'").bind(current.id).run();
    console.error("giveaway_result_publish", current.id, String(error.message || error).slice(0, 300));
    return;
  }
  await env.DB.prepare("UPDATE giveaway_meta SET result_message_id=?,published=1 WHERE giveaway_id=?").bind(resultPost.message_id, current.id).run();
  for (let page = 1; page < pages.length; page++) {
    try { await send(env, current.chat_id, `<b>🐬 Продолжение результатов #${current.id}</b>\n<i>Часть ${page + 1} из ${totalPages}</i>\n${pages[page]}`); }
    catch (error) { console.error("giveaway_result_page", current.id, page + 1, String(error.message || error).slice(0, 180)); }
  }
  if (current.message_id) {
    const metaNow = await getGiveawayMeta(env, current.id) || meta;
    const finishedCaption = `<b>🐬 Розыгрыш #${current.id} завершён</b>\n\n🎁 ${esc(current.prize)}\n\nРезультаты опубликованы отдельным сообщением. Спасибо за участие! 🐬`;
    if (metaNow.post_type !== "text") {
      await tg(env, "editMessageCaption", { chat_id: current.chat_id, message_id: current.message_id, caption: finishedCaption, parse_mode: "HTML", reply_markup: { inline_keyboard: [] } }).catch(() => {});
    } else {
      await tg(env, "editMessageText", { chat_id: current.chat_id, message_id: current.message_id, text: finishedCaption, parse_mode: "HTML", reply_markup: { inline_keyboard: [] } }).catch(() => {});
    }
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

  // Публикация запланированных постов выполняется до проверки завершения.
  const toPublish = await env.DB.prepare("SELECT * FROM giveaways WHERE status='active' AND message_id IS NULL AND starts_at<=? ORDER BY starts_at LIMIT 50").bind(timestamp).all();
  for (const lot of toPublish.results) {
    try { await publishGiveaway(env, lot); }
    catch (error) { console.error("giveaway_publish", lot.id, String(error.message || error).slice(0, 200)); }
  }
  const dueTimeLots = await env.DB.prepare("SELECT * FROM giveaways WHERE status='active' AND finish_mode='time' AND ends_at<=? LIMIT 50").bind(timestamp).all();
  for (const lot of dueTimeLots.results) {
    try { await finishGiveaway(env, lot, false); }
    catch (error) { console.error("giveaway_finish_time", lot.id, String(error.message || error).slice(0, 220)); }
  }
  const dueParticipantLots = await env.DB.prepare(`SELECT g.* FROM giveaways g
    WHERE g.status='active' AND g.finish_mode='participants' AND g.target_participants IS NOT NULL
      AND (SELECT COUNT(*) FROM giveaway_entries e WHERE e.giveaway_id=g.id AND e.valid=1)>=g.target_participants
    ORDER BY g.id LIMIT 50`).all();
  for (const lot of dueParticipantLots.results) {
    try { await finishGiveaway(env, lot, false); }
    catch (error) { console.error("giveaway_finish_participants", lot.id, String(error.message || error).slice(0, 220)); }
  }
  await env.DB.prepare("DELETE FROM processed_updates WHERE processed_at<?").bind(timestamp - 7 * 86400).run();
  await env.DB.prepare("DELETE FROM wizard_sessions WHERE updated_at<?").bind(timestamp - 3 * 86400).run();
}
