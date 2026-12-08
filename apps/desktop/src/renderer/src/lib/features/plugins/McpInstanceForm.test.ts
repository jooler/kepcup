import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * McpInstanceForm 的登录区（MCPB `instanceLogin`）：仓库没有 DOM 组件测试环境
 * （见 docs/dev/05-testing.md），交互由 e2e / 手测覆盖；这里守护渲染层的接线不被
 * 误删——RPC 名、状态机、testid、成功提示与「字段改动即重置」。
 */
const source = readFileSync(new URL('./McpInstanceForm.svelte', import.meta.url), 'utf8');
/** 换行 / 缩进不参与断言：prettier 会重排 JSX 表达式。 */
const compact = source.replace(/\s+/g, ' ');

describe('McpInstanceForm 实例登录区', () => {
  it('编辑预填只带当前声明的字段（旧版本删除的字段不会让保存被拒）', () => {
    expect(compact).toContain(
      'const declared = new Set(untrack(() => fields).map((field) => field.key));',
    );
    expect(compact).toContain(
      'Object.entries(instance.values).filter(([key]) => declared.has(key))',
    );
  });

  it('清单声明 instanceLogin 时才渲染登录区', () => {
    expect(compact).toContain('$derived(plugin?.instanceLogin ?? null)');
    expect(compact).toContain('{#if login !== null && fields.length > 0 && plugin !== null}');
    expect(compact).toContain('data-testid={`${testidPrefix}-login`}');
  });

  it('发码 / 登录都走 plugins.instances.login（带未保存的表单值与验证码）', () => {
    expect(compact).toContain("core.call('plugins.instances.login', loginInput('send-code'))");
    expect(compact).toContain("core.call('plugins.instances.login', loginInput('submit'))");
    expect(source).toContain("(action === 'submit' ? { code: loginCode.trim() } : {})");
    expect(source).toContain('...(instance !== null ? { instanceId: instance.id } : {})');
  });

  it('两步交互：发送 → 验证码输入 → 输入后出现登录按钮 → 绿色成功提示', () => {
    expect(source).toContain(
      "loginPhase === 'sending' ? t('mcp.loginSending') : t('mcp.loginSendCode')",
    );
    expect(source).toContain(
      "{#if loginPhase === 'code' || loginPhase === 'verifying' || loginPhase === 'done'}",
    );
    expect(source).toContain("loginCode.trim() !== '' && loginPhase !== 'done'");
    expect(source).toContain(
      "loginPhase === 'verifying' ? t('mcp.loginVerifying') : t('mcp.loginSubmit')",
    );
    expect(source).toContain("login.successText ?? t('mcp.loginSuccess')");
    expect(source).toContain('text-emerald-700 dark:text-emerald-400');
  });

  it('错误行内展示；字段改动重置登录状态；登录在途禁用保存', () => {
    expect(compact).toContain('data-testid={`${testidPrefix}-login-error`}');
    expect(source).toContain('loginError = explain(error)');
    expect(source).toContain("loginPhase = 'idle'");
    expect(source).toContain('if (next === valuesFingerprint) return;');
    expect(compact).toContain(
      'disabled={busy || loginBusy || plugin === null || !plugin.enabled || fields.length === 0 || !ready()}',
    );
  });

  it('testid 契约（e2e / 手动验收用）', () => {
    for (const id of ['login-send', 'login-code', 'login-submit', 'login-ok', 'login-error']) {
      expect(source).toContain(`\${testidPrefix}-${id}`);
    }
  });
});
