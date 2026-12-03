-- 对话级权限级别持久化（docs/design/13-permissions.md「权限级别」）。
--
-- 只存提升后的档位（auto / bypass）；manual 是缺省，不留行。主键是
-- PermissionModeService.resolveScope 之后的对话 id：委派交换会话（bot_direct）
-- 与看板卡对话（card）没有自己的行，重启后仍沿 resolveScope 继承发起方 /
-- 项目组的记录。until 是绝对毫秒时间盒，NULL = 不过期；到期由服务在读 /
-- 启动路径回落 manual 并删行。
--
-- 删除对话时随 conversations 行级联删除（FK ON DELETE CASCADE）。

CREATE TABLE permission_modes (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  mode            TEXT NOT NULL CHECK (mode IN ('auto','bypass')),
  enabled_at      INTEGER NOT NULL,
  until           INTEGER,
  updated_at      INTEGER NOT NULL
);
