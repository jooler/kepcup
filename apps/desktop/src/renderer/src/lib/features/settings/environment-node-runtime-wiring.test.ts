import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 「插件需要 node」根因修复的桌面端接线：
 * - 设置 → 环境：Node.js 运行时行（状态 / 版本 / 路径 / 来源 / 回退）+ 自定义路径（设置目录
 *   条目 `environment.node`，本机文件对话框选文件，留空 = 自动检测）；
 * - 插件安装弹框 / `.mcpb` 安装弹框 / 对话内安装确认卡：「重新检测」= `environment.recheck`
 *   后重新检视（保留已填表单）。
 * 交互行为由 `RuntimeRecheck` / `nodeRuntimeView` / `preservePluginForm` 的单测覆盖，这里只核对
 * 组件接线与 i18n 键成对。
 */

const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');
const ENV_SECTION = read('./EnvironmentSection.svelte');
const MCPB_INSTALL = read('./McpbInstall.svelte');
const CONSENT_PANEL = read('../plugins/PluginConsentPanel.svelte');
const INSTALL_DIALOG = read('../plugins/PluginInstallDialog.svelte');
const BOT_CARD = read('../chats/ConfirmPluginInstallBody.svelte');
const ZH = read('../../i18n/locales/zh-CN.ts');
const EN = read('../../i18n/locales/en-US.ts');

describe('设置 → 环境：Node.js 运行时行', () => {
  it('状态来自 environmentStore.runtimes（environment.list / environment.recheck 刷新）', () => {
    expect(ENV_SECTION).toContain("const NODE_ITEM_ID = 'environment.node'");
    expect(ENV_SECTION).toContain('nodeRuntimeView(environmentStore.runtimes');
    expect(ENV_SECTION).toContain("settingItemText(NODE_ITEM_ID, 'title'");
    expect(ENV_SECTION).toContain('data-testid="environment-node-runtime"');
    for (const id of [
      'environment-node-status',
      'environment-node-version',
      'environment-node-source',
      'environment-node-path',
      'environment-node-detail',
      'environment-node-fallback',
      'environment-node-missing',
    ]) {
      expect(ENV_SECTION, id).toContain(`data-testid="${id}"`);
    }
  });

  it('自定义路径按设置目录条目 environment.node 保存（settings.items.apply），存后重算状态', () => {
    expect(ENV_SECTION).toContain('applySettingItem({');
    expect(ENV_SECTION).toContain('itemId: NODE_ITEM_ID');
    expect(ENV_SECTION).toContain('values: { [nodePathField.name]: next }');
    expect(ENV_SECTION).toContain('expected: null');
    expect(ENV_SECTION).toContain('await settingsStore.refresh()');
    expect(ENV_SECTION).toContain('await environmentStore.refresh()');
    // 字段标签 / 提示来自目录条目（settingFieldText / settingFieldHint），不另写死文案。
    expect(ENV_SECTION).toContain(
      'settingFieldText(NODE_ITEM_ID, nodePathField.name, nodePathField.label)',
    );
    expect(ENV_SECTION).toContain(
      'settingFieldHint(NODE_ITEM_ID, nodePathField.name, nodePathField.hint)',
    );
  });

  it('「选择文件…」走本机文件对话框；「自动检测」清空为留空（自动探测）', () => {
    expect(ENV_SECTION).toContain('window.kepcup?.platform?.selectFile?.([])');
    expect(ENV_SECTION).toContain('data-testid="environment-node-path-input"');
    expect(ENV_SECTION).toContain('data-testid="environment-node-path-pick"');
    expect(ENV_SECTION).toContain('data-testid="environment-node-path-auto"');
    expect(ENV_SECTION).toContain("nodePathDraft = '';");
    // 失焦 / 回车提交（与设置页其它目录字段的即改即存一致）。
    expect(ENV_SECTION).toContain('onblur={() => void commitNodePath()}');
    expect(ENV_SECTION).toContain('onkeydown={onNodePathKeydown}');
  });

  it('页内现有「重新检测」按钮仍走 environmentStore.recheck（同时刷新 runtimes）', () => {
    expect(ENV_SECTION).toContain('await environmentStore.recheck()');
    expect(ENV_SECTION).toContain('data-testid="environment-recheck"');
  });
});

describe('插件安装弹框「重新检测」按钮', () => {
  it('PluginConsentPanel 在运行时缺失行旁渲染按钮，受 onRecheckRuntime / recheckingRuntime 控制', () => {
    expect(CONSENT_PANEL).toContain('onRecheckRuntime = undefined');
    expect(CONSENT_PANEL).toContain('recheckingRuntime = false');
    expect(CONSENT_PANEL).toContain('{#if onRecheckRuntime !== undefined}');
    expect(CONSENT_PANEL).toContain('data-testid={`${testid}-runtime-recheck-${item.id}`}');
    expect(CONSENT_PANEL).toContain('disabled={recheckingRuntime}');
    expect(CONSENT_PANEL).toContain("t('settings.envRecheck')");
    expect(CONSENT_PANEL).toContain("t('settings.envChecking')");
  });

  it('PluginInstallDialog：重检 = environment.recheck → 重新检视（保留已填表单）', () => {
    expect(INSTALL_DIALOG).toContain('new RuntimeRecheck({');
    expect(INSTALL_DIALOG).toContain('recheck: () => environmentStore.recheck()');
    expect(INSTALL_DIALOG).toContain('refresh: () => inspect({ preserveForm: true })');
    expect(INSTALL_DIALOG).toContain('onRecheckRuntime={() => void recheckRuntime()}');
    expect(INSTALL_DIALOG).toContain('recheckingRuntime={runtimeRecheck.busy}');
    expect(INSTALL_DIALOG).toContain('preservePluginForm(result, initial, previousForm)');
  });

  it('McpbInstall：运行时缺失行旁有「重新检测」，重检后重新 mcpb.inspect（保留已填表单）', () => {
    expect(MCPB_INSTALL).toContain('data-testid="mcpb-runtime-recheck"');
    expect(MCPB_INSTALL).toContain('new RuntimeRecheck({');
    expect(MCPB_INSTALL).toContain('recheck: () => environmentStore.recheck()');
    expect(MCPB_INSTALL).toContain('refresh: () => inspect({ preserveForm: true })');
    expect(MCPB_INSTALL).toContain('mergeForm(result.userConfigFields, initial, previousForm)');
  });

  it('对话内插件安装确认卡也接了「重新检测」', () => {
    expect(BOT_CARD).toContain('new RuntimeRecheck({');
    expect(BOT_CARD).toContain('recheck: () => environmentStore.recheck()');
    expect(BOT_CARD).toContain('refresh: () => loadInfo(requirement, true)');
    expect(BOT_CARD).toContain('onRecheckRuntime={() => void recheckRuntime()}');
    expect(BOT_CARD).toContain('recheckingRuntime={runtimeRecheck.busy}');
  });
});

describe('新增 i18n 键中英成对', () => {
  const keys = [
    'settings.envRuntimeSourceCustom',
    'settings.envRuntimeSourceManaged',
    'settings.envRuntimeSourceSystem',
    'settings.envNodeFallback',
    'settings.envNodeMissingHint',
    'settings.envNodePathPick',
    'settings.envNodePathAuto',
    'settings.envNodePathPlaceholder',
    'settingsItem.environment.node.title',
    'settingsItem.environment.node.summary',
    'settingsItem.environment.node.field.path',
    'settingsItem.environment.node.field.path.hint',
  ];
  it('zh-CN 与 en-US 都含这些键', () => {
    for (const key of keys) {
      expect(ZH, `zh-CN ${key}`).toContain(`'${key}':`);
      expect(EN, `en-US ${key}`).toContain(`'${key}':`);
    }
  });
});
