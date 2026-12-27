const OWNER_ID = "8183675472";
const MAX_BAN_SECONDS = 365 * 86400;
const API = (env) => `https://api.telegram.org/bot${env.BOT_TOKEN}`;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return json({ ok: true, service: "DolphinHelp" });
    if (url.pathname === "/setup" && request.method === "GET") {
      const page = `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DolphinHelp setup</title><body style="font:16px system-ui;max-width:560px;margin:48px auto;padding:0 18px"><h2>DolphinHelp — подключение Telegram</h2><p>Вставь WEBHOOK_SECRET, который ты сохранил в Cloudflare Secrets. Сам токен бота сюда вводить не нужно.</p><input id="s" type="password" autocomplete="off" placeholder="WEBHOOK_SECRET" style="width:100%;padding:12px;box-sizing:border-box"><button id="b" style="margin-top:12px;padding:12px 18px">Установить webhook</button><pre id="r" style="white-space:pre-wrap"></pre><script>document.getElementById('b').onclick=async()=>{const r=document.getElementById('r');r.textContent='Подключаю…';try{const x=await fetch('/setup-webhook',{method:'POST',headers:{'content-type':'application/json','X-Setup-Key':document.getElementById('s').value},body:JSON.stringify({url:location.origin+'/telegram'})});r.textContent=await x.text()}catch(e){r.textContent='Ошибка подключения: '+e}}</script></body></html>`;
      return new Response(page,{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"}});
    }
    if (url.pathname === "/setup-webhook" && request.method === "POST") {
      if (!safeEqual(request.headers.get("X-Setup-Key") || "", env.WEBHOOK_SECRET || "")) return new Response("Forbidden", { status: 403 });
      const body = await request.json().catch(() => ({}));
      if (!body.url || !String(body.url).startsWith("https://")) return json({ ok: false, error: "HTTPS url required" }, 400);
      const r = await tg(env, "setWebhook", { url: body.url, secret_token: env.WEBHOOK_SECRET, allowed_updates: ["message", "callback_query", "my_chat_member", "chat_member"] });
      return json(r);
    }
    if (url.pathname !== "/telegram" || request.method !== "POST") return new Response("Not found", { status: 404 });
    if (!safeEqual(request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "", env.WEBHOOK_SECRET || "")) return new Response("Forbidden", { status: 403 });
    const update = await request.json().catch(() => null);
    if (!update || typeof update.update_id !== "number") return new Response("Bad Request", { status: 400 });
    try {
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
      console.error("update_failed", String(e?.message || e).slice(0, 300));
      return new Response("Temporary failure", { status: 500 });
    }
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runMaintenance(env));
  }
};

function json(data, status=200) { return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } }); }
function now() { return Math.floor(Date.now()/1000); }
function safeEqual(a,b) {
  if (!a || !b || a.length !== b.length) return false;
  let v=0; for(let i=0;i<a.length;i++) v |= a.charCodeAt(i)^b.charCodeAt(i);
  return v===0;
}
async function tg(env, method, payload={}) {
  if (!env.BOT_TOKEN) throw new Error("BOT_TOKEN missing");
  const res = await fetch(`${API(env)}/${method}`, { method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify(payload) });
  const data = await res.json().catch(()=>({ok:false,description:"Invalid Telegram response"}));
  if (!res.ok || !data.ok) throw new Error(`Telegram ${method}: ${data.description || res.status}`);
  return data.result;
}
const esc = (s) => String(s ?? "").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
async function send(env, chat_id, text, extra={}) { return tg(env,"sendMessage",{chat_id,text,parse_mode:"HTML",disable_web_page_preview:true,...extra}); }
async function answerCb(env, id, text, alert=false) { return tg(env,"answerCallbackQuery",{callback_query_id:id,text,show_alert:alert}); }
async function isChatAdmin(env, chatId, userId) {
  const m = await tg(env,"getChatMember",{chat_id:chatId,user_id:Number(userId)});
  return ["creator","administrator"].includes(m.status);
}
async function isOwner(userId, env) { return String(userId) === OWNER_ID; }
function parseDuration(s) {
  const m = /^(\d+)(s|m|h|d|w)$/i.exec(s || "");
  if (!m) return null;
  const n = Number(m[1]); const k = {s:1,m:60,h:3600,d:86400,w:604800}[m[2].toLowerCase()];
  const v=n*k; return Number.isSafeInteger(v) && v>=30 ? v : null;
}
function targetFromReply(msg) { return msg.reply_to_message?.from && !msg.reply_to_message.from.is_bot ? msg.reply_to_message.from : null; }
function displayName(u) { return [u.first_name,u.last_name].filter(Boolean).join(" ") || u.username || String(u.id); }
async function ensureChat(env, chat) {
  await env.DB.prepare("INSERT OR IGNORE INTO chats(chat_id,title,created_at) VALUES(?,?,?)").bind(String(chat.id),chat.title || chat.username || "",now()).run();
}
async function handleUpdate(u, env) {
  if (u.callback_query) return handleCallback(u.callback_query, env);
  const m=u.message;
  if (!m || !m.from || m.from.is_bot) return;
  await ensureChat(env,m.chat);
  const text=m.text || m.caption || "";
  if (!text.startsWith("/")) return;
  const [raw,...args]=text.trim().split(/\s+/);
  const cmd=raw.split("@")[0].toLowerCase();
  const uid=String(m.from.id), chatId=String(m.chat.id);
  if (cmd==="/start" || cmd==="/help") return send(env,m.chat.id,helpText());
  if (cmd==="/id") return send(env,m.chat.id,`Ваш Telegram ID: <code>${esc(uid)}</code>\nID чата: <code>${esc(chatId)}</code>`);
  if (cmd==="/my_lots") return listGiveaways(env,m);
  if (cmd==="/end_giveaway") return endGiveawayCommand(env,m,args);
  if (cmd==="/giveaway") return createGiveaway(env,m,args);
  const target=targetFromReply(m);
  if (["/warn","/warns","/unwarn","/mute","/unmute","/ban","/unban","/kick"].includes(cmd) && !target) {
    return send(env,m.chat.id,"Ответь командой на сообщение пользователя, к которому нужно применить действие.");
  }
  if (!await isChatAdmin(env,chatId,uid)) return send(env,m.chat.id,"Эта команда доступна администраторам чата.");
  if (!target) return;
  const targetId=String(target.id);
  if (target.is_bot) return send(env,m.chat.id,"Нельзя применять наказания к ботам.");
  const member=await tg(env,"getChatMember",{chat_id:chatId,user_id:Number(targetId)});
  if (["creator","administrator"].includes(member.status)) return send(env,m.chat.id,"Нельзя наказать владельца или администратора чата.");
  const reason=args.join(" ").slice(0,400);
  if (cmd==="/warn") {
    await env.DB.prepare("INSERT INTO warnings(chat_id,user_id,moderator_id,reason,created_at) VALUES(?,?,?,?,?)").bind(chatId,targetId,uid,reason,now()).run();
    const row=await env.DB.prepare("SELECT COUNT(*) AS n FROM warnings WHERE chat_id=? AND user_id=? AND active=1").bind(chatId,targetId).first();
    return send(env,m.chat.id,`Предупреждение выдано <a href="tg://user?id=${targetId}">${esc(displayName(target))}</a>. Всего активных: <b>${row.n}</b>.`);
  }
  if (cmd==="/warns") {
    const rows=await env.DB.prepare("SELECT reason,created_at FROM warnings WHERE chat_id=? AND user_id=? AND active=1 ORDER BY id DESC LIMIT 20").bind(chatId,targetId).all();
    const list=rows.results.map((r,i)=>`${i+1}. ${esc(r.reason || "Без причины")} — ${new Date(r.created_at*1000).toISOString()}`).join("\n");
    return send(env,m.chat.id,`Активные предупреждения: <b>${rows.results.length}</b>\n${list || "Нет."}`);
  }
  if (cmd==="/unwarn") {
    const r=await env.DB.prepare("SELECT id FROM warnings WHERE chat_id=? AND user_id=? AND active=1 ORDER BY id DESC LIMIT 1").bind(chatId,targetId).first();
    if(!r) return send(env,m.chat.id,"Активных предупреждений нет.");
    await env.DB.prepare("UPDATE warnings SET active=0 WHERE id=?").bind(r.id).run();
    return send(env,m.chat.id,"Последнее предупреждение снято.");
  }
  if (cmd==="/mute") {
    const duration=parseDuration(args[0]); if(!duration) return send(env,m.chat.id,"Формат: /mute 15m причина. Минимум 60 секунд.");
    if(duration>MAX_BAN_SECONDS) return send(env,m.chat.id,"Максимальный срок мута — 365 дней.");
    const until=now()+duration;
    const why=args.slice(1).join(" ").slice(0,400);
    const chatInfo=await tg(env,"getChat",{chat_id:chatId});
    const restorePermissions=chatInfo.permissions || allPermissions();
    const permissions={can_send_messages:false,can_send_audios:false,can_send_documents:false,can_send_photos:false,can_send_videos:false,can_send_video_notes:false,can_send_voice_notes:false,can_send_polls:false,can_send_other_messages:false,can_add_web_page_previews:false,can_react_to_messages:false};
    await tg(env,"restrictChatMember",{chat_id:chatId,user_id:Number(targetId),permissions,use_independent_chat_permissions:true,until_date:until});
    await env.DB.prepare("UPDATE punishments SET active=0 WHERE chat_id=? AND user_id=? AND kind='mute' AND active=1").bind(chatId,targetId).run();
    await env.DB.prepare("INSERT INTO punishments(chat_id,user_id,kind,reason,moderator_id,created_at,expires_at,active,telegram_applied,restore_permissions) VALUES(?,?,?,?,?,?,?,?,1,?)").bind(chatId,targetId,"mute",why,uid,now(),until,1,JSON.stringify(restorePermissions)).run();
    return send(env,m.chat.id,`Пользователь <a href="tg://user?id=${targetId}">${esc(displayName(target))}</a> ограничен до ${new Date(until*1000).toISOString()}.\nПричина: ${esc(why || "не указана")}`);
  }
  if (cmd==="/unmute") {
    const active=await env.DB.prepare("SELECT id,restore_permissions FROM punishments WHERE chat_id=? AND user_id=? AND kind='mute' AND active=1 ORDER BY id DESC LIMIT 1").bind(chatId,targetId).first();
    const chatInfo=await tg(env,"getChat",{chat_id:chatId});
    const restore=active?.restore_permissions ? JSON.parse(active.restore_permissions) : (chatInfo.permissions || allPermissions());
    await tg(env,"restrictChatMember",{chat_id:chatId,user_id:Number(targetId),permissions:restore,use_independent_chat_permissions:true});
    await env.DB.prepare("UPDATE punishments SET active=0 WHERE chat_id=? AND user_id=? AND kind='mute' AND active=1").bind(chatId,targetId).run();
    return send(env,m.chat.id,"Ограничение снято; восстановлены стандартные права чата.");
  }
  if (cmd==="/ban") {
    let duration=null, why=args.join(" ");
    if(args[0] && parseDuration(args[0])) { duration=parseDuration(args[0]); why=args.slice(1).join(" "); }
    if(duration && duration>MAX_BAN_SECONDS) return send(env,m.chat.id,"Временный бан ограничен 365 днями. Для постоянного бана используй /ban без срока.");
    const until=duration ? now()+duration : 0;
    await tg(env,"banChatMember",{chat_id:chatId,user_id:Number(targetId),...(duration?{until_date:until}:{}),revoke_messages:false});
    await env.DB.prepare("UPDATE punishments SET active=0 WHERE chat_id=? AND user_id=? AND kind='ban' AND active=1").bind(chatId,targetId).run();
    await env.DB.prepare("INSERT INTO punishments(chat_id,user_id,kind,reason,moderator_id,created_at,expires_at,active,telegram_applied) VALUES(?,?,?,?,?,?,?,?,1)").bind(chatId,targetId,"ban",why.slice(0,400),uid,now(),duration?until:null,1).run();
    return send(env,m.chat.id,`Пользователь <a href="tg://user?id=${targetId}">${esc(displayName(target))}</a> заблокирован${duration?` до ${new Date(until*1000).toISOString()}`:" навсегда"}.\nПричина: ${esc(why || "не указана")}`);
  }
  if (cmd==="/unban") {
    await tg(env,"unbanChatMember",{chat_id:chatId,user_id:Number(targetId),only_if_banned:true});
    await env.DB.prepare("UPDATE punishments SET active=0 WHERE chat_id=? AND user_id=? AND kind='ban' AND active=1").bind(chatId,targetId).run();
    return send(env,m.chat.id,"Бан снят.");
  }
  if (cmd==="/kick") {
    await tg(env,"banChatMember",{chat_id:chatId,user_id:Number(targetId)});
    await tg(env,"unbanChatMember",{chat_id:chatId,user_id:Number(targetId),only_if_banned:true});
    return send(env,m.chat.id,`Пользователь ${esc(displayName(target))} удалён из чата.`);
  }
}
function allPermissions() {
 return {can_send_messages:true,can_send_audios:true,can_send_documents:true,can_send_photos:true,can_send_videos:true,can_send_video_notes:true,can_send_voice_notes:true,can_send_polls:true,can_send_other_messages:true,can_add_web_page_previews:true,can_react_to_messages:true,can_change_info:true,can_invite_users:true,can_pin_messages:true,can_manage_topics:true};
}
function helpText() {
 return `<b>DolphinHelp — модерация и розыгрыши</b>\n\n<b>Модерация (ответом на сообщение):</b>\n/warn [причина]\n/warns\n/unwarn\n/mute 15m [причина]\n/unmute\n/ban [2d] [причина]\n/unban\n/kick\n\n<b>Розыгрыши:</b>\n/giveaway 2h 3 Приз\n/my_lots\n/end_giveaway ID\n\nДлительность: 1m, 15m, 2h, 7d. Для модерации нужны права администратора чата.`;
}
async function createGiveaway(env,m,args) {
 if(!await isOwner(String(m.from.id),env)) return send(env,m.chat.id,"Создавать и управлять розыгрышами может только владелец DolphinHelp.");
 if(!await isChatAdmin(env,String(m.chat.id),String(m.from.id))) return send(env,m.chat.id,"Владелец DolphinHelp должен быть администратором этого чата.");
 const duration=parseDuration(args[0]); const winners=Number(args[1]); const prize=args.slice(2).join(" ").trim();
 if(!duration || duration<60 || !Number.isInteger(winners) || winners<1 || winners>100 || prize.length<2 || prize.length>300)
  return send(env,m.chat.id,"Формат: /giveaway 2h 3 Название приза\nСрок от 1 минуты, победителей от 1 до 100.");
 const start=now(), end=start+duration;
 const r=await env.DB.prepare("INSERT INTO giveaways(chat_id,creator_id,prize,winners_count,starts_at,ends_at,created_at) VALUES(?,?,?,?,?,?,?)").bind(String(m.chat.id),String(m.from.id),prize,winners,start,end,start).run();
 const id=r.meta.last_row_id;
 const post=await send(env,m.chat.id,`<b>РОЗЫГРЫШ #${id}</b>\n\nПриз: <b>${esc(prize)}</b>\nПобедителей: <b>${winners}</b>\nЗавершение: ${new Date(end*1000).toISOString()}\n\nНажми кнопку ниже, чтобы участвовать.`,{reply_markup:{inline_keyboard:[[{text:"🎁 Участвовать",callback_data:`join:${id}`}]]}});
 await env.DB.prepare("UPDATE giveaways SET message_id=? WHERE id=?").bind(post.message_id,id).run();
 return;
}
async function listGiveaways(env,m) {
 const rows=await env.DB.prepare("SELECT id,prize,ends_at,status FROM giveaways WHERE creator_id=? ORDER BY id DESC LIMIT 20").bind(String(m.from.id)).all();
 return send(env,m.chat.id,rows.results.map(x=>`#${x.id} — ${esc(x.prize)} — ${x.status} — ${new Date(x.ends_at*1000).toISOString()}`).join("\n") || "Розыгрышей пока нет.");
}
async function endGiveawayCommand(env,m,args) {
 const id=Number(args[0]); if(!Number.isInteger(id)) return send(env,m.chat.id,"Формат: /end_giveaway ID");
 const g=await env.DB.prepare("SELECT * FROM giveaways WHERE id=?").bind(id).first();
 if(!g || g.chat_id!==String(m.chat.id)) return send(env,m.chat.id,"Розыгрыш не найден в этом чате.");
 if(!await isOwner(String(m.from.id),env) || !await isChatAdmin(env,String(m.chat.id),String(m.from.id))) return send(env,m.chat.id,"Завершить розыгрыш может только владелец DolphinHelp, являющийся администратором чата.");
 await finishGiveaway(env,g,true);
}
async function handleCallback(q,env) {
 const data=q.data||""; const m=q.message; const u=q.from;
 const match=/^join:(\d+)$/.exec(data);
 if(!match || !m) return answerCb(env,q.id,"Неизвестное действие.",true);
 const id=Number(match[1]);
 const g=await env.DB.prepare("SELECT * FROM giveaways WHERE id=?").bind(id).first();
 if(!g || g.status!=="active" || g.ends_at<=now()) return answerCb(env,q.id,"Этот розыгрыш уже завершён.",true);
 if(String(g.chat_id)!==String(m.chat.id)) return answerCb(env,q.id,"Неверный чат.",true);
 const required=JSON.parse(g.required_chats||"[]");
 for(const ch of required) {
   try {
    const cm=await tg(env,"getChatMember",{chat_id:ch,user_id:u.id});
    if(["left","kicked"].includes(cm.status)) return answerCb(env,q.id,"Сначала подпишись на все обязательные каналы.",true);
   } catch { return answerCb(env,q.id,"Не удалось проверить подписку. Попробуй позже.",true); }
 }
 await env.DB.prepare("INSERT OR IGNORE INTO giveaway_entries(giveaway_id,user_id,username,display_name,joined_at) VALUES(?,?,?,?,?)").bind(id,String(u.id),u.username||null,displayName(u),now()).run();
 return answerCb(env,q.id,"Ты участвуешь в розыгрыше!");
}
function randomIndex(max) {
 const range=0x100000000, limit=range-(range%max), a=new Uint32Array(1);
 do { crypto.getRandomValues(a); } while(a[0]>=limit);
 return a[0]%max;
}
async function finishGiveaway(env,g,manual=false) {
 const current=await env.DB.prepare("SELECT * FROM giveaways WHERE id=?").bind(g.id).first();
 if(!current || current.status!=="active") return;
 if(!manual && current.ends_at>now()) return;
 const entries=await env.DB.prepare("SELECT user_id,username,display_name FROM giveaway_entries WHERE giveaway_id=? AND valid=1").bind(g.id).all();
 const pool=[...entries.results];
 const winners=[];
 while(pool.length && winners.length<current.winners_count) winners.push(pool.splice(randomIndex(pool.length),1)[0]);
 const result=JSON.stringify(winners);
 const upd=await env.DB.prepare("UPDATE giveaways SET status='finished',result_json=? WHERE id=? AND status='active'").bind(result,g.id).run();
 if(!upd.meta.changes) return;
 const text=winners.length
  ? `<b>Итоги розыгрыша #${g.id}</b>\nПриз: <b>${esc(g.prize)}</b>\nПобедители:\n${winners.map((w,i)=>`${i+1}. <a href="tg://user?id=${w.user_id}">${esc(w.display_name)}</a>`).join("\n")}`
  : `<b>Розыгрыш #${g.id} завершён</b>\nПриз: ${esc(g.prize)}\nНет участников.`;
 try {
   if(g.message_id) await tg(env,"editMessageText",{chat_id:g.chat_id,message_id:g.message_id,text:text,parse_mode:"HTML",reply_markup:{inline_keyboard:[]}});
   else await send(env,g.chat_id,text);
 } catch { await send(env,g.chat_id,text).catch(()=>{}); }
}
async function runMaintenance(env) {
 const t=now();
 const due=await env.DB.prepare("SELECT * FROM punishments WHERE active=1 AND expires_at IS NOT NULL AND expires_at<=? LIMIT 50").bind(t).all();
 for(const p of due.results) {
   try {
     if(p.kind==="mute") {
       const chatInfo=await tg(env,"getChat",{chat_id:p.chat_id});
       const restore=p.restore_permissions ? JSON.parse(p.restore_permissions) : (chatInfo.permissions || allPermissions());
       await tg(env,"restrictChatMember",{chat_id:p.chat_id,user_id:Number(p.user_id),permissions:restore,use_independent_chat_permissions:true});
     }
     if(p.kind==="ban") await tg(env,"unbanChatMember",{chat_id:p.chat_id,user_id:Number(p.user_id),only_if_banned:true});
     await env.DB.prepare("UPDATE punishments SET active=0 WHERE id=? AND active=1").bind(p.id).run();
   } catch(e) { console.error("expiry_retry",p.id,String(e?.message||e).slice(0,180)); }
 }
 const lots=await env.DB.prepare("SELECT * FROM giveaways WHERE status='active' AND ends_at<=? LIMIT 25").bind(t).all();
 for(const g of lots.results) await finishGiveaway(env,g,false).catch(e=>console.error("giveaway_finish",g.id,String(e?.message||e).slice(0,180)));
 await env.DB.prepare("DELETE FROM processed_updates WHERE processed_at<?").bind(t-7*86400).run();
}
