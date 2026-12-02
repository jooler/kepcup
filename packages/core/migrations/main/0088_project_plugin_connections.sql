-- 项目组插件连接授权（D105 P2 扩展，2026-12-01）：
-- `project_plugins` 只记「插件在本项目启用」，但多连接插件（邮箱最典型，其次连接器
-- OAuth 账号 / IM 账号 / MCP 实例）需要精确指定「哪个连接授权在本项目组」。本表就是
-- 那份精确选择：勾选集 = 该项目会话与任务内的授权连接集，对项目所有成员 Bot 可用，
-- 不写成员 Bot 自己的绑定；未勾选任何连接 = 维持现状（只按成员 Bot 自己的绑定）。
-- 只在项目会话 / 任务内生效（读路径由会话 id 决定），不影响非项目会话。
--
-- kind ∈ 'mail' | 'connector' | 'im' | 'mcp'：
--   mail      ref_id = mail_accounts.id
--   im        ref_id = im_accounts.id
--   connector ref_id = app_connections.id
--   mcp       ref_id = plugin_instances.id（kind='mcp'）
-- 写入时校验 ref_id 属于该插件的该 kind 连接；插件卸载 / 从项目停用时由服务层清理。
CREATE TABLE project_plugin_connections (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  plugin_id       TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('mail', 'connector', 'im', 'mcp')),
  ref_id          TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, plugin_id, kind, ref_id)
);

-- 卸载清理 / 连接删除时的反向查询（按插件找所有项目授权行）。
CREATE INDEX project_plugin_connections_plugin
  ON project_plugin_connections(plugin_id, kind, ref_id);
