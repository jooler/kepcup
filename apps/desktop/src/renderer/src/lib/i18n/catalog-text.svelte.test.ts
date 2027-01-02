import { afterEach, describe, expect, it } from 'vitest';
import {
  agentText,
  connectorDescription,
  errorReasonText,
  errorText,
  connectorUnavailableText,
  i18n,
  presetSkillText,
  sandboxReasonText,
  vendorName,
} from './index';

afterEach(() => i18n.setLocale('zh-CN'));

describe('目录数据的界面文案', () => {
  it('连接应用描述按 slug 翻译，未知 slug 回退目录数据', () => {
    i18n.setLocale('en-US');
    expect(connectorDescription('notion', '中文描述')).toBe(
      'Search, read, and edit Notion pages and databases',
    );
    expect(connectorDescription('unknown-app', 'original')).toBe('original');
  });

  it('不可连接原因从 core 的中文原因映射到当前语言', () => {
    i18n.setLocale('en-US');
    expect(connectorUnavailableText('该应用没有可用的远程端点')).toBe(
      'This app has no available remote endpoint',
    );
    expect(connectorUnavailableText('暂不支持 api-key 认证方式')).toBe(
      'api-key authentication is not supported yet',
    );
    expect(
      connectorUnavailableText('该应用需要 KepCup 预注册的客户端（foo），当前版本未包含'),
    ).toBe(
      'This app requires a client preregistered by KepCup (foo), which this version does not include',
    );
    expect(connectorUnavailableText('自定义原因')).toBe('自定义原因');
  });

  it('预置技能、厂商与智能体目录文案按 id 翻译', () => {
    i18n.setLocale('en-US');
    expect(presetSkillText('docx', 'name', 'Word 文档')).toBe('Word documents');
    expect(presetSkillText('docx', 'summary', '中文')).toContain('reports');
    expect(vendorName('volcengine', '火山方舟')).toBe('Volcengine Ark');
    expect(agentText('claude-acp', 'description', '中文')).toContain('ACP');
    expect(agentText('claude-acp', 'authNote', '中文')).toContain('Claude Pro');
    expect(sandboxReasonText('Lima 已安装但增强沙箱虚拟机尚未创建')).toContain(
      'has not been created',
    );
    expect(sandboxReasonText('沙箱自检命令失败（退出码 2）')).toBe(
      'Sandbox self-test failed (exit code 2)',
    );
    expect(sandboxReasonText('沙箱自检命令失败（退出码 126）：Not a directory')).toBe(
      'Sandbox self-test failed (exit code 126)：Not a directory',
    );

    i18n.setLocale('zh-CN');
    expect(presetSkillText('docx', 'name', 'fallback')).toBe('Word 文档');
    expect(vendorName('dashscope', 'fallback')).toBe('阿里云百炼');
  });
});

describe('errorText：兼容性 / 升级类错误带明细', () => {
  it('PLUGIN_UPGRADE_REQUIRED 的通用文案追加 core 的具体原因（未知清单字段）', () => {
    i18n.setLocale('zh-CN');
    const text = errorText(
      'PLUGIN_UPGRADE_REQUIRED',
      '插件清单包含当前版本不认识的内容（runtime.timeouts），请升级 KepCup',
    );
    expect(text).toContain('请先升级应用');
    expect(text).toContain('runtime.timeouts');
  });

  it('PLUGIN_INCOMPATIBLE 追加版本号明细', () => {
    i18n.setLocale('zh-CN');
    const text = errorText('PLUGIN_INCOMPATIBLE', '需要 KepCup >=0.5.14，当前 0.5.13');
    expect(text).toContain('0.5.13');
  });

  it('其它错误码保持原样（不追加冗余明细）', () => {
    i18n.setLocale('zh-CN');
    const text = errorText('PLUGIN_NETWORK_DENIED', 'resource cleanup failed: socket hang up');
    expect(text).not.toContain('socket hang up');
    // 无映射码回退到原始 message（现状不变）。
    expect(errorText('SOMETHING_UNMAPPED', '原始信息')).toBe('原始信息');
  });
});

describe('errorReasonText：通用文案后附 core 的具体原因', () => {
  it('插件包下载被拒：保留映射文案，并带上地址与原因', () => {
    i18n.setLocale('zh-CN');
    const detail =
      '插件包下载地址 https://oss.example.com/plugins/a.kepcup 被拒绝：不允许跨源重定向';
    const text = errorReasonText('PLUGIN_INVALID', detail);
    expect(text).toContain('插件包无效');
    expect(text).toContain('https://oss.example.com/plugins/a.kepcup');
    expect(text).toContain('不允许跨源重定向');
    expect(errorReasonText('OAUTH_INSECURE_ENDPOINT', '端点必须使用 https')).toContain(
      '端点必须使用 https',
    );
  });

  it('映射文案已含原因时不重复拼接；无码错误原样返回', () => {
    i18n.setLocale('zh-CN');
    const incompatible = errorReasonText(
      'PLUGIN_INCOMPATIBLE',
      '需要 KepCup >=0.5.14，当前 0.5.13',
    );
    expect(incompatible).toBe(
      errorText('PLUGIN_INCOMPATIBLE', '需要 KepCup >=0.5.14，当前 0.5.13'),
    );
    expect(incompatible.match(/0\.5\.13/g)).toHaveLength(1);
    expect(errorReasonText(undefined, '原始信息')).toBe('原始信息');
    expect(errorReasonText('PLUGIN_INVALID', '')).toBe(errorText('PLUGIN_INVALID', ''));
  });
});
