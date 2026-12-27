PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS chats (
  chat_id TEXT PRIMARY KEY,
  title TEXT,
  created_at INTEGER NOT NULL,
  settings_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS warnings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  moderator_id TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_warnings_active ON warnings(chat_id, user_id, active);

CREATE TABLE IF NOT EXISTS punishments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('mute','ban')),
  reason TEXT NOT NULL DEFAULT '',
  moderator_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  active INTEGER NOT NULL DEFAULT 1,
  telegram_applied INTEGER NOT NULL DEFAULT 0,
  restore_permissions TEXT
);
CREATE INDEX IF NOT EXISTS idx_punishments_due ON punishments(active, expires_at);

CREATE TABLE IF NOT EXISTS giveaways (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  message_id INTEGER,
  creator_id TEXT NOT NULL,
  prize TEXT NOT NULL,
  winners_count INTEGER NOT NULL,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','finished','cancelled')),
  required_chats TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  result_json TEXT,
  finish_mode TEXT NOT NULL DEFAULT 'time',
  target_participants INTEGER
);
CREATE INDEX IF NOT EXISTS idx_giveaways_due ON giveaways(status, ends_at);
CREATE TABLE IF NOT EXISTS giveaway_entries (
  giveaway_id INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  username TEXT,
  display_name TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  valid INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(giveaway_id, user_id),
  FOREIGN KEY(giveaway_id) REFERENCES giveaways(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_entries_giveaway ON giveaway_entries(giveaway_id, valid);

CREATE TABLE IF NOT EXISTS processed_updates (
  update_id INTEGER PRIMARY KEY,
  processed_at INTEGER NOT NULL
);

-- Дополнительные таблицы DolphinHelp 0.4.0.
-- Они отделены от базовых таблиц, поэтому схему можно повторно применять
-- к уже работающей базе D1 без удаления существующих розыгрышей и наказаний.
CREATE TABLE IF NOT EXISTS giveaway_meta (
  giveaway_id INTEGER PRIMARY KEY,
  button_text TEXT NOT NULL DEFAULT '🎁 Участвовать',
  button_style TEXT NOT NULL DEFAULT 'primary' CHECK(button_style IN ('primary','success','danger')),
  published INTEGER NOT NULL DEFAULT 0,
  selected_winners_json TEXT NOT NULL DEFAULT '[]',
  result_message_id INTEGER,
  post_type TEXT NOT NULL DEFAULT 'text',
  FOREIGN KEY(giveaway_id) REFERENCES giveaways(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS wizard_sessions (
  user_id TEXT PRIMARY KEY,
  step TEXT NOT NULL,
  data_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wizard_updated ON wizard_sessions(updated_at);


-- Статистика сообщений и даты вступления участников.
CREATE TABLE IF NOT EXISTS member_stats (
  chat_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  username TEXT,
  message_count INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  join_date_known INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(chat_id,user_id)
);
CREATE INDEX IF NOT EXISTS idx_member_stats_user_seen ON member_stats(user_id,last_seen_at);
