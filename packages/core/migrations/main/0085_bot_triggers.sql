-- Bot 条件触发器（D146，todo/bot-triggers.md）。
--
-- triggers：把「非时间、非页面轮询」的触发源编译成一条 trigger_fire 持久作业，
-- 复用 jobs 去重、主动消息护栏与 orchestrator 投递（与 schedule_fire 同构）。
-- MVP 只做 kind = 'app_start'（每次进程启动评估一次）；event / condition /
-- webhook 的取值先留在 CHECK 里，服务层只接受 app_start。
--
-- host_boots：每次进程启动记一行（D7 重启风暴抑制：10 分钟内 ≥3 次启动判为
-- 崩溃循环，本轮 app_start 全部抑制，且稳定运行满 10 分钟才恢复评估）。
-- close() 回写 clean_exit = 1（诊断 / 人工排查用，不参与抑制判定——崩溃与
-- 正常重启都在这个窗口里计数）。
--
-- 不把触发器塞进 schedules：schedules.kind 的语义是「时间点 + next_fire_at」，
-- cron 推进与最早到期索引都围绕它，混进来会把定时器搅乱。

CREATE TABLE triggers (
  id                 TEXT PRIMARY KEY,              -- trg_...
  bot_id             TEXT NOT NULL,
  conversation_id    TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  kind               TEXT NOT NULL CHECK (kind IN ('app_start','event','condition','webhook')),
  source_json        TEXT NOT NULL,                 -- 判定参数（app_start 为 {"kind":"app_start"}）
  title              TEXT NOT NULL DEFAULT '',      -- 给用户看的短名
  note               TEXT NOT NULL,                 -- 触发时给 Bot 的指令（同 schedule.note）
  once               INTEGER NOT NULL DEFAULT 0,    -- 1 = 首次触发后 done
  cooldown_sec       INTEGER NOT NULL DEFAULT 60,
  expires_at         INTEGER,                       -- 过期后不再触发
  status             TEXT NOT NULL CHECK (status IN ('active','paused','done','cancelled')),
  fire_count         INTEGER NOT NULL DEFAULT 0,
  last_fired_at      INTEGER,
  next_eligible_at   INTEGER,                       -- last_fired_at + cooldown（失败退避也写这里）
  last_matched       INTEGER,                       -- condition 源的边沿基线（P3）
  failures           INTEGER NOT NULL DEFAULT 0,
  last_error         TEXT,
  owner_principal_id TEXT,                          -- 62.11 C13 口径（NULL = 单用户现状）
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX triggers_active ON triggers(status, kind);
CREATE INDEX triggers_bot    ON triggers(bot_id, conversation_id, status);
CREATE INDEX triggers_owner  ON triggers(owner_principal_id);

CREATE TABLE host_boots (
  id          TEXT PRIMARY KEY,                     -- boot_...
  started_at  INTEGER NOT NULL,
  version     TEXT,
  clean_exit  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX host_boots_started ON host_boots(started_at);
