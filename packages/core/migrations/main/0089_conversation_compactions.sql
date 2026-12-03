-- 对话上下文自动压缩记录（D151，docs/design/02-execution.md「对话上下文自动压缩」）。
--
-- 每次压缩追加一行；`summary` 是本次重新汇总后的**完整滚动摘要**（覆盖
-- [1, end_seq]），历史行只作审计 / 反查索引，装配只读最新一行（一个对话恒只有
-- 一条有效摘要，多条顺序拼进上下文会让前缀随压缩次数线性增长）。
--
-- 标记位不新增列：复用 conversations.summary_upto_seq（语义 = 压缩边界）。
-- setCompaction 在同一事务里写本表 + 把 conversations.summary 写成最新摘要镜像，
-- 两边必须一致；读路径过渡期用 latestCompaction?.summary ?? conversations.summary。
--
-- status 只落 ok / partial（区间被截断或含放弃轮次）；失败不落库、不推进标记位。
-- 消息删除后 start_message_id / end_message_id 仍保留，供人读与反查。
CREATE TABLE conversation_compactions (
  id               TEXT PRIMARY KEY,            -- cc_...
  conversation_id  TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  seq              INTEGER NOT NULL,            -- 对话内压缩序号，从 1 递增
  summary          TEXT NOT NULL,               -- 完整滚动摘要（覆盖 [1, end_seq]）
  start_seq        INTEGER NOT NULL,            -- 本次新增覆盖的起始消息 seq
  end_seq          INTEGER NOT NULL,            -- 本次新增覆盖的结束消息 seq（= 新 marker）
  start_message_id TEXT,                        -- 区间起点消息 id
  end_message_id   TEXT,                        -- 区间终点消息 id
  rounds           INTEGER NOT NULL DEFAULT 0,  -- 区间内用户轮次数
  token_estimate   INTEGER NOT NULL DEFAULT 0,  -- 摘要自身 token 估算
  provider         TEXT,                        -- 压缩所用 provider / model
  model            TEXT,
  run_id           TEXT,                        -- 执行压缩的 run（runs.db）
  status           TEXT NOT NULL CHECK (status IN ('ok', 'partial')),
  created_at       INTEGER NOT NULL
);

-- 同一对话内压缩序号唯一：重复 seq 由数据库拒绝（服务层事务回滚，镜像不被写脏）。
CREATE UNIQUE INDEX conversation_compactions_seq
  ON conversation_compactions(conversation_id, seq);

-- 最新记录 / 倒序列表：按 (conversation_id, seq desc) 直接命中。
CREATE INDEX conversation_compactions_recent
  ON conversation_compactions(conversation_id, seq DESC);
