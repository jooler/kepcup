-- 本机技能（~/.agents/skills、~/.claude/skills、~/.codex/skills 的静态扫描结果）。
--
--
-- 本机技能不新增加载路径：启用时按现有「技能导入」语义物化到
-- skills-library/{name}@{hash} 只读副本，并给选中的 Bot 写 bot_skills 行
-- （kind = imported）。这张表只保存扫描结果、启用状态与可见 Bot 列表。
--
-- library_id 只是软引用（故意不加 FK）：禁用 / 最后一个 Bot 卸载会走库版本
-- 引用计数 GC 删掉 skill_library 行与目录，外键会挡住这条既有清理路径。
CREATE TABLE local_skills (
  name            TEXT PRIMARY KEY,           -- SKILL.md frontmatter name
  source_path     TEXT NOT NULL,              -- 扫描到的绝对目录（realpath 后）
  source_root     TEXT NOT NULL,              -- agents / claude / codex
  content_hash    TEXT NOT NULL,              -- 最近一次扫描的 hash（超大/无效技能为空串）
  library_id      TEXT,                       -- 启用后物化到的库版本（软引用）
  enabled         INTEGER NOT NULL DEFAULT 0,
  bot_ids         TEXT NOT NULL DEFAULT '[]', -- 可见 Bot 的显式列表（JSON 数组）
  scan_json       TEXT NOT NULL,              -- { scan } 或 { skipped: reason }
  last_scanned_at INTEGER NOT NULL,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE INDEX local_skills_enabled ON local_skills (enabled);
