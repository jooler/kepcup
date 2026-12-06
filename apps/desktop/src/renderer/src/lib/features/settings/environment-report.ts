import type {
  DiagnosticsOutput,
  EnvInstall,
  EnvSystemStatus,
  SandboxStatusOutput,
  SystemInfoOutput,
} from '@kepcup/shared';

/**
 * 「设置 → 环境」的管家自助报告（D?-env）：把用户点按钮当下看到的错误整理成
 * 一段可直接发进管家直聊的文本。只放诊断数据（版本 / 平台 / 沙箱原因 / 失败
 * 工具链 / keystore / 数据库），不读凭据，也不做界面翻译——管家要的是原始事实。
 */

export interface EnvironmentInstallProgress {
  stage: string;
  error?: string;
}

export interface EnvironmentReportInput {
  installs: readonly EnvInstall[];
  system: readonly EnvSystemStatus[];
  sandbox: SandboxStatusOutput | null;
  info: SystemInfoOutput | null;
  diagnostics?: DiagnosticsOutput | null;
  /** Terminal install errors (environmentStore.progress) by install id. */
  progress?: Record<string, EnvironmentInstallProgress | undefined>;
  now?: Date;
}

const MAX_VALUE = 600;
const MAX_REPORT = 50_000;

/**
 * Common runtimes a normal user never installs by hand. The butler should set
 * them up (or explain them in plain language) when they are missing.
 */
const REQUIRED_RUNTIMES: ReadonlyArray<{ item: string; label: string; purpose: string }> = [
  { item: 'node', label: 'Node.js', purpose: '运行项目脚本与 Node 工具' },
  { item: 'git', label: 'Git', purpose: '拉取与提交代码' },
];

/** Enhanced-sandbox dependencies are optional; their absence is not an error. */
const OPTIONAL_SYSTEM_ITEMS = new Set(['lima', 'podman']);

interface RuntimeState {
  installed: boolean;
  version: string | null;
  detail?: string;
}

function runtimeState(
  item: string,
  installs: readonly EnvInstall[],
  system: readonly EnvSystemStatus[],
): RuntimeState {
  const installed = installs.find((row) => row.item === item && row.status === 'installed');
  if (installed !== undefined) return { installed: true, version: installed.version };
  // macOS / Linux git is a system item; Windows git is an install row.
  const systemRow = system.find((row) => row.item === item);
  if (systemRow !== undefined) {
    return {
      installed: systemRow.available,
      version: null,
      ...(systemRow.detail.length > 0 ? { detail: systemRow.detail } : {}),
    };
  }
  return { installed: false, version: null };
}

function clip(value: string): string {
  const trimmed = value.trim();
  return trimmed.length <= MAX_VALUE ? trimmed : `${safeSlice(trimmed, MAX_VALUE)}…`;
}

/** Slice on UTF-16 boundaries without leaving a lone surrogate. */
function safeSlice(text: string, end: number): string {
  let cut = text.slice(0, end);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut;
}

/**
 * `diagnostics.get` carries the same sandbox verdict as `sandbox.status`; use
 * it when the latter RPC failed, so the report does not say "not loaded" while
 * the answer is in hand.
 */
function sandboxFromDiagnostics(
  diagnostics: DiagnosticsOutput | null | undefined,
): SandboxStatusOutput | null {
  if (diagnostics === null || diagnostics === undefined) return null;
  const sandbox = diagnostics.sandbox;
  return {
    platform: diagnostics.core.platform,
    backend: sandbox.backend,
    available: sandbox.available,
    ...(sandbox.reason !== undefined ? { reason: sandbox.reason } : {}),
    enhanced:
      sandbox.enhancedBackend !== null
        ? {
            backend: sandbox.enhancedBackend,
            available: sandbox.enhancedAvailable ?? false,
            ...(sandbox.enhancedState !== undefined ? { state: sandbox.enhancedState } : {}),
          }
        : null,
  } as SandboxStatusOutput;
}

/** Errors that justify the「让管家处理环境问题」button. */
export function environmentHasError(input: {
  installs: readonly EnvInstall[];
  system?: readonly EnvSystemStatus[];
  sandbox: SandboxStatusOutput | null;
}): boolean {
  const system = input.system ?? [];
  if (input.sandbox !== null && !input.sandbox.available) return true;
  if (input.installs.some((row) => row.status === 'failed' || row.healthy === false)) return true;
  // A missing required system item (git) is an environment error; a missing
  // optional enhanced-sandbox dependency (lima / podman) is not.
  if (system.some((row) => !row.available && !OPTIONAL_SYSTEM_ITEMS.has(row.item))) return true;
  return REQUIRED_RUNTIMES.some(
    (spec) => !runtimeState(spec.item, input.installs, system).installed,
  );
}

export function buildEnvironmentReport(input: EnvironmentReportInput): string {
  const lines: string[] = [];
  lines.push('【环境自助处理】');
  lines.push(
    '用户在本机「设置 → 环境」检测到环境问题。用户是普通用户，可能不知道 Node.js / Git 等名词：请直接排查并修复（可以在本机执行命令、安装依赖）；需要用户授权或无法自行修复时，给出普通用户能照做的步骤，并在结束时说明原因与结果。',
  );
  lines.push('');
  lines.push(`时间：${(input.now ?? new Date()).toISOString()}`);
  if (input.info !== null) {
    const info = input.info;
    lines.push(`应用：v${info.version} / ${info.platform}-${info.arch} / Node ${info.nodeVersion}`);
    lines.push(`数据目录：${info.dataDir}`);
  } else {
    lines.push('应用：未知（system.info 不可用）');
  }

  lines.push('');
  lines.push('常用运行环境：');
  for (const spec of REQUIRED_RUNTIMES) {
    const state = runtimeState(spec.item, input.installs, input.system);
    lines.push(
      `- ${spec.label}（${spec.purpose}）：${
        state.installed
          ? `已安装${state.version !== null ? ` ${state.version}` : ''}`
          : `应用内未安装（系统 PATH 中可能已有${state.detail !== undefined ? `；${clip(state.detail)}` : ''}）`
      }`,
    );
  }
  const missingRuntimes = REQUIRED_RUNTIMES.filter(
    (spec) => !runtimeState(spec.item, input.installs, input.system).installed,
  );
  if (missingRuntimes.length > 0) {
    lines.push(
      `- 请优先处理：${missingRuntimes.map((spec) => spec.label).join('、')}。先确认系统里是否已有（如 command -v node / git --version）；已有就复用，没有就安装；不能自动安装时给出普通用户能照做的步骤。`,
    );
  }
  const requiredItems = new Set(REQUIRED_RUNTIMES.map((spec) => spec.item));
  const installedToolchains = input.installs.filter(
    (row) => row.status === 'installed' && !requiredItems.has(row.item),
  );
  if (installedToolchains.length > 0) {
    lines.push(
      `- 其他已安装工具链：${installedToolchains.map((row) => `${row.item} ${row.version}`).join('、')}`,
    );
  }

  lines.push('');
  lines.push('沙箱（默认 srt）：');
  const sandbox = input.sandbox ?? sandboxFromDiagnostics(input.diagnostics);
  if (sandbox === null) {
    lines.push('- 状态未加载');
  } else {
    lines.push(`- 后端：${sandbox.backend}`);
    lines.push(`- 可用：${sandbox.available ? '是' : '否'}`);
    if (!sandbox.available) {
      if (sandbox.reason !== undefined) lines.push(`- 原因：${clip(sandbox.reason)}`);
      if (sandbox.fixHint !== undefined) lines.push(`- 修复提示：${clip(sandbox.fixHint)}`);
    }
    if (sandbox.enhanced !== null && sandbox.enhanced !== undefined) {
      const enhanced = sandbox.enhanced;
      lines.push(
        `- 增强沙箱：${enhanced.backend} / ${enhanced.available ? '可用' : '不可用'}${enhanced.state !== undefined ? `（${enhanced.state}）` : ''}`,
      );
      if (!enhanced.available && enhanced.reason !== undefined) {
        lines.push(`  原因：${clip(enhanced.reason)}`);
      }
      if (!enhanced.available && enhanced.fixHint !== undefined) {
        lines.push(`  修复提示：${clip(enhanced.fixHint)}`);
      }
    }
  }

  const failedInstalls = input.installs.filter(
    (row) => row.status === 'failed' || row.healthy === false,
  );
  if (failedInstalls.length > 0) {
    lines.push('');
    lines.push('工具链失败 / 异常：');
    for (const row of failedInstalls) {
      const error = input.progress?.[row.id]?.error;
      lines.push(
        `- ${row.item} ${row.version}（id=${row.id}，status=${row.status}，healthy=${String(row.healthy)}）${error !== undefined ? `：${clip(error)}` : ''}`,
      );
    }
  }

  const missingSystem = input.system.filter((row) => !row.available);
  if (missingSystem.length > 0) {
    lines.push('');
    lines.push('系统项缺失：');
    for (const row of missingSystem) {
      const optional = OPTIONAL_SYSTEM_ITEMS.has(row.item) ? '（可选：增强沙箱依赖）' : '';
      lines.push(`- ${row.item}${optional}${row.detail.length > 0 ? `：${clip(row.detail)}` : ''}`);
    }
  }

  const diagnostics = input.diagnostics;
  if (diagnostics !== null && diagnostics !== undefined) {
    lines.push('');
    lines.push('诊断：');
    lines.push(
      `- core：${diagnostics.core.status}${diagnostics.core.statusReason !== undefined ? `（${clip(diagnostics.core.statusReason)}）` : ''}`,
    );
    if (!diagnostics.keystore.ok) {
      lines.push(
        `- keystore：${diagnostics.keystore.kind} 异常${diagnostics.keystore.reason !== undefined ? `：${clip(diagnostics.keystore.reason)}` : ''}`,
      );
    }
    const closed = diagnostics.databases.filter((row) => !row.open);
    for (const row of closed) {
      lines.push(
        `- 数据库 ${row.name} 未打开${row.detail !== undefined ? `：${clip(row.detail)}` : ''}`,
      );
    }
    const unhealthy = diagnostics.toolchain.filter((row) => !row.healthy);
    for (const row of unhealthy) {
      lines.push(`- 工具链体检异常 ${row.id}：${clip(row.detail)}`);
    }
  }

  const report = lines.join('\n');
  return report.length <= MAX_REPORT ? report : `${safeSlice(report, MAX_REPORT)}\n…（已截断）`;
}
