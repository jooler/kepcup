-- D146 收尾：删除 triggers.cooldown_sec。
--
-- 触发器改成「Bot 自己给自己定的闹钟」之后，冷却不再阻止执行（免打扰与冷却窗口内
-- 都照常唤醒、照常回复），字段只剩面板展示作用，容易让用户以为它真的在限流。
-- 2026-12-01 决策：从契约、trigger_create 参数与面板里一并拿掉（todo/bot-triggers.md
-- §5 开放问题 5）。
--
-- next_eligible_at 保留，语义收敛为「失败退避到期时刻」：只有 failures > 0 的退避
-- 会写它（success 路径不再写 last_fired_at + cooldown）。
ALTER TABLE triggers DROP COLUMN cooldown_sec;
