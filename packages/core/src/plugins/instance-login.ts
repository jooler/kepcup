import { McpClient, StdioTransport } from '@earendil-works/pi-mcp';
import path from 'node:path';
import {
  AppError,
  MCP_CALL_TIMEOUT_MS,
  MCP_CONNECT_TIMEOUT_MS,
  PLUGIN_INSTANCE_LOGIN_ENV,
  PLUGIN_INSTANCE_LOGIN_UI_ENV,
  PLUGIN_INSTANCE_PASSWORD_LOGIN_UI_ENV,
  type PluginFieldValue,
  type PluginManifest,
  type PluginMcpInstanceLogin,
  type PluginMcpPasswordLogin,
} from '@kepcup/shared';

/**
 * MCPB 实例登录动作（包内 manifest 的 `kepcup.instanceLogin` /
 * `kepcup.passwordLogin`）。
 *
 * 实例表单在保存前先登录时，宿主用**表单里尚未落库的值**临时拉起该 MCPB，调用
 * 插件自己声明的发码 / 登录工具：凭据仍由插件保存在它自己的位置，宿主既不读也
 * 不存 token。这里刻意不走 `McpService`（连接缓存、tool-lock、server_status 事件
 * 都是针对已登记 server 的），而是起一个一次性 `McpClient`，用完即关。
 *
 * 约束：
 * - 只支持 mcpb 模版（`instances: ['mcp']` + 登录块），且插件必须处于可消费
 *   状态（已安装、全局启用、不在更新事务里）。
 * - 表单值过滤到 bundle 的 `user_config` 声明（`label` 等表单专用键不进进程环境）；
 *   编辑场景下缺失的敏感字段由调用方从已存 secret 补齐。
 * - 渲染出的 `secret:env:{key}` 占位在临时进程里替换成实际值——不写 secrets 表。
 * - 工具返回 `isError` 时把插件文案原样抛给调用方（表单以此显示错误）。
 */

/** `prepareInstanceLaunch` / `inspect` 需要的 bundle 字段面（McpbUserConfigField 的结构子集）。 */
export interface InstanceLoginBundleField {
  key: string;
  title: string;
  type: 'string' | 'number' | 'boolean' | 'directory' | 'file';
  required: boolean;
  sensitive: boolean;
  multiple: boolean;
}

export interface InstanceLoginLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface InstanceLoginToolResult {
  isError: boolean;
  text: string;
}

export interface InstanceLoginDeps {
  manifestOf(pluginId: string): Promise<PluginManifest | null>;
  pluginDirOf(pluginId: string): Promise<string | null>;
  isConsumable(pluginId: string): Promise<boolean>;
  inspect(filePath: string): Promise<{
    userConfigFields: readonly InstanceLoginBundleField[];
    /** 包内 manifest 的 `kepcup` 扩展（登录动作声明在这里，旧宿主会忽略）。 */
    manifest: {
      kepcup?: {
        instanceLogin?: PluginMcpInstanceLogin;
        passwordLogin?: PluginMcpPasswordLogin;
      };
    };
  }>;
  prepareInstanceLaunch(input: {
    filePath: string;
    values: Record<string, PluginFieldValue>;
  }): Promise<InstanceLoginLaunch>;
  /** 编辑流程：表单不回传敏感值，用该实例已存的 secret 补齐（缺省 = 没有已存值）。 */
  resolveStoredSecret?: (key: string) => Promise<string | null>;
  /** 测试注入点：默认用 pi-mcp 的 McpClient + StdioTransport。 */
  callTool?: (
    launch: InstanceLoginLaunch,
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<InstanceLoginToolResult>;
}

export interface InstanceLoginActionInput {
  pluginId: string;
  instanceId?: string | undefined;
  values: Record<string, PluginFieldValue>;
  action: 'send-code' | 'submit' | 'login';
  code?: string | undefined;
}

/** 临时进程 + 单次工具调用的总预算（连接 15s、调用 60s 是 core 的既有 MCP 口径）。 */
const LOGIN_CALL_TIMEOUT_MS = MCP_CALL_TIMEOUT_MS;

/** 表单值是否「没填」：空串 / 纯空白 / 空数组与 undefined 一样按缺省处理。 */
function isEmptyFieldValue(value: PluginFieldValue | undefined): boolean {
  if (value === undefined) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

/** `CallToolResult` → 纯文本（表单只展示文本；非文本块忽略）。 */
function resultText(result: { content?: readonly unknown[] }): string {
  if (!Array.isArray(result.content)) return '';
  const lines: string[] = [];
  for (const item of result.content) {
    if (item === null || typeof item !== 'object') continue;
    const block = item as { type?: unknown; text?: unknown };
    if (block.type === 'text' && typeof block.text === 'string') lines.push(block.text);
  }
  return lines.join('\n').trim();
}

/** 默认实现：一次性 stdio MCP 连接，列出工具确认存在后调用，`finally` 关闭。 */
async function callTransientTool(
  launch: InstanceLoginLaunch,
  toolName: string,
  args: Record<string, unknown>,
): Promise<InstanceLoginToolResult> {
  const client = new McpClient({
    name: 'kepcup',
    version: '0.0.0',
    requestTimeoutMs: LOGIN_CALL_TIMEOUT_MS,
  });
  try {
    await client.connect(
      new StdioTransport({ command: launch.command, args: launch.args, env: launch.env }),
    );
    const tools = await client.listTools({ timeoutMs: MCP_CONNECT_TIMEOUT_MS });
    if (!tools.some((tool) => tool.name === toolName)) {
      throw new AppError(
        'PLUGIN_LOGIN_UNAVAILABLE',
        `插件没有提供登录动作需要的工具：${toolName}。请检查插件版本与清单声明。`,
      );
    }
    const result = await client.callTool(toolName, args, { timeoutMs: LOGIN_CALL_TIMEOUT_MS });
    return { isError: result.isError === true, text: resultText(result) };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      'PLUGIN_LOGIN_UNAVAILABLE',
      `插件的登录服务调用失败：${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    await client.close().catch(() => undefined);
  }
}

/**
 * 执行一次登录动作（发码 / 登录）。成功 resolve，插件侧失败抛 `AppError`。
 * 不记录 / 不回显 `values` 的敏感内容。
 */
export async function runInstanceLoginAction(
  deps: InstanceLoginDeps,
  input: InstanceLoginActionInput,
): Promise<void> {
  const manifest = await deps.manifestOf(input.pluginId);
  if (manifest === null) {
    throw new AppError('NOT_FOUND', `插件未安装：${input.pluginId}`);
  }
  if (manifest.instances?.includes('mcp') !== true) {
    throw new AppError('PLUGIN_LOGIN_UNAVAILABLE', '该插件没有声明 MCP 实例能力。');
  }
  if (!(await deps.isConsumable(input.pluginId))) {
    throw new AppError('PLUGIN_DISABLED', '插件未启用，暂时不能登录。');
  }
  const contribution = manifest.contributions.mcp.find((entry) => entry.kind === 'mcpb');
  if (contribution === undefined || contribution.kind !== 'mcpb') {
    throw new AppError('PLUGIN_LOGIN_UNAVAILABLE', '该插件没有声明实例登录动作。');
  }
  const dir = await deps.pluginDirOf(input.pluginId);
  if (dir === null) {
    throw new AppError('PLUGIN_INVALID', '插件安装目录不可用，无法启动登录服务。');
  }
  const filePath = path.join(dir, ...contribution.file.split('/'));

  const inspection = await deps.inspect(filePath);
  const instanceLogin = inspection.manifest.kepcup?.instanceLogin;
  const passwordLogin = inspection.manifest.kepcup?.passwordLogin;
  if (input.action === 'login' ? passwordLogin === undefined : instanceLogin === undefined) {
    throw new AppError(
      'PLUGIN_LOGIN_UNAVAILABLE',
      input.action === 'login'
        ? '该插件没有声明账号密码登录动作。'
        : '该插件没有声明实例登录动作。',
    );
  }
  const declared = new Set(inspection.userConfigFields.map((field) => field.key));
  const values: Record<string, PluginFieldValue> = {};
  for (const [key, value] of Object.entries(input.values)) {
    // 表单专用键（label 等）不是 bundle 的 user_config：留着会被 validateUserConfig 拒绝。
    if (declared.has(key)) values[key] = value;
  }
  // 编辑场景：敏感字段留空 = 沿用该实例已存的 secret（与实例更新「缺省 = 保留」一致）。
  // 表单清空输入框会提交空串，不能把 `''` 当成「用户改了密码」。
  if (deps.resolveStoredSecret !== undefined) {
    for (const field of inspection.userConfigFields) {
      if (!field.sensitive || !isEmptyFieldValue(values[field.key])) continue;
      const stored = await deps.resolveStoredSecret(field.key);
      if (stored !== null) values[field.key] = stored;
    }
  }

  const launch = await deps.prepareInstanceLaunch({ filePath, values });
  // 临时进程不写 secrets：把 `secret:env:{key}` 占位换成表单 / 已存值。
  // 敏感 user_config 也可能整体作为启动参数出现（renderLaunch 支持），需要同样替换。
  const resolvePlaceholder = (value: string): string => {
    const match = /^secret:env:(.+)$/.exec(value);
    if (match === null) return value;
    const fieldValue = values[match[1]!];
    if (fieldValue === undefined) {
      throw new AppError(
        'PLUGIN_LOGIN_UNAVAILABLE',
        `缺少登录所需的凭据：${match[1]}。请先在表单里填写该字段。`,
      );
    }
    return Array.isArray(fieldValue) ? fieldValue.join(',') : String(fieldValue);
  };
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(launch.env)) {
    env[name] = resolvePlaceholder(value);
  }
  const launchArgs = launch.args.map(resolvePlaceholder);

  // 标记这次是宿主发起的登录动作：插件据此在临时进程里暴露登录工具。普通实例
  // 进程带 LOGIN_UI 标记（没有 LOGIN），插件因此只暴露内容工具。
  env[PLUGIN_INSTANCE_LOGIN_ENV] = '1';
  env[PLUGIN_INSTANCE_LOGIN_UI_ENV] = '1';
  env[PLUGIN_INSTANCE_PASSWORD_LOGIN_UI_ENV] = '1';

  const toolName =
    input.action === 'login'
      ? passwordLogin!.loginTool
      : input.action === 'send-code'
        ? instanceLogin!.sendCodeTool
        : instanceLogin!.submitTool;
  const toolArgs: Record<string, unknown> =
    input.action === 'login'
      ? {}
      : input.action === 'send-code'
        ? {}
        : { [instanceLogin!.codeField]: (input.code ?? '').trim() };
  const call = deps.callTool ?? callTransientTool;
  const result = await call({ command: launch.command, args: launchArgs, env }, toolName, toolArgs);
  if (result.isError) {
    throw new AppError(
      'PLUGIN_LOGIN_FAILED',
      result.text.trim() === '' ? '插件登录失败，请稍后重试。' : result.text.trim(),
    );
  }
}
