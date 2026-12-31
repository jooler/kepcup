<script lang="ts">
  import type { Approval, ApprovalDuration } from '@kepcup/shared';
  import {
    accessApprovalPayloadSchema,
    agentToolApprovalPayloadSchema,
    butlerProposalPayloadSchema,
    computerControlApprovalPayloadSchema,
    describeScheduleWhen,
    egressApprovalPayloadSchema,
    mailSendApprovalPayloadSchema,
    skillImportApprovalPayloadSchema,
    skillPresetApprovalPayloadSchema,
    mcpToolApprovalPayloadSchema,
    sshExecApprovalPayloadSchema,
    sshSftpApprovalPayloadSchema,
    worktreeApplyApprovalPayloadSchema,
    type SkillImportApprovalPayload,
  } from '@kepcup/shared';
  import {
    ShieldAlert,
    TerminalSquare,
    FileWarning,
    ShieldCheck,
    ShieldX,
    Clock,
    Package,
    Puzzle,
    Plug,
    AlertTriangle,
    Users,
    Crown,
    Bot,
    Globe,
    MessagesSquare,
  } from '@lucide/svelte';
  import { t, errorText, listSeparator, presetSkillText, type MessageKey } from '$lib/i18n';
  import { permissions } from '$lib/stores/permissions.svelte';
  import { environmentStore } from '$lib/stores/environment.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Badge } from '$lib/components/ui/badge';
  import { Input } from '$lib/components/ui/input';
  import { core } from '$lib/rpc/client.svelte';
  import { clientIdentity } from '$lib/features/collab/client-identity';
  import { toast } from 'svelte-sonner';
  import { untrack } from 'svelte';
  import { allowlistSuggestionRefusal, suggestAllowlistPrefix } from './suggest-allowlist-prefix';
  import { allowlistPatternRefusal } from '@kepcup/shared';
  import McpRiskBadge from './McpRiskBadge.svelte';
  import HandoverCard from '$lib/features/handover/HandoverCard.svelte';
  import FilePathButton from '$lib/features/files/FilePathButton.svelte';
  import { joinDisplayPath } from '$lib/features/files/file-viewer-target';
  import {
    APPROVAL_DURATION_LABEL_KEYS,
    appToolArgsView,
    appToolIdentity,
    clampDuration,
    durationForKey,
    foldedApprovedKey,
    mcpChoosesDuration,
    mcpDurationOptions,
  } from './mcp-approval';
  import {
    approvalEffectLine,
    compactReceipt,
    decisionBinding,
    priorEffectFlag,
    priorEffectOf,
    receiptText,
  } from './approval-effect';
  import { groupLeaderApprovalView } from './group-leader-approval';
  import { profileChangeApprovalView } from './profile-change-approval';
  import { approvalSourceNamesOf } from './approval-source';
  import {
    formatSshFileSize,
    sshApprovalAddress,
    sshApprovalChoosesDuration,
    sshApprovalCommandView,
    sshApprovalDurationLabelKey,
    sshApprovalDurations,
    sshApprovalTitleKey,
    sshSftpOperationLabelKey,
    sshSftpOperationShortKey,
    sshSftpOverwriteLabelKey,
  } from './approval-ssh';

  let {
    approval,
    autofocus = false,
    /** 'folded' renders the collapsed one-line record (message flow). */
    variant = 'card',
  }: { approval: Approval; autofocus?: boolean; variant?: 'card' | 'folded' } = $props();

  const pending = $derived(approval.status === 'pending');
  /** T8 离线只读：团队来源断线 → 决定按钮置灰（路由来源在 permissions 内）。 */
  const approvalOffline = $derived(pending && permissions.approvalSourceOffline(approval.id));
  /** D121：另一位客户端做的决定；本机做的决定不重复标注。 */
  const decidedBy = $derived(
    approval.decision?.decidedBy !== undefined &&
      approval.decision.decidedBy.id !== clientIdentity.id
      ? approval.decision.decidedBy
      : null,
  );
  // D140 §1.2: access cards carry `paths` (multi-path batch) — `path`/`access`
  // stay for historical single-path rows.
  const accessPayload = $derived.by(() => {
    if (approval.kind !== 'access') return null;
    const parsed = accessApprovalPayloadSchema.safeParse(approval.payload);
    return parsed.success ? parsed.data : null;
  });
  const accessPaths = $derived.by(() => {
    if (accessPayload === null) return [];
    if (accessPayload.paths !== undefined && accessPayload.paths.length > 0) {
      return accessPayload.paths;
    }
    if (accessPayload.path !== undefined && accessPayload.access !== undefined) {
      return [{ path: accessPayload.path, access: accessPayload.access }];
    }
    return [];
  });
  const access = $derived(
    approval.kind === 'access'
      ? accessPaths.length > 0
        ? accessPaths.every((entry) => entry.access === 'read')
          ? 'read'
          : 'write'
        : approval.payload['access'] === 'write'
          ? 'write'
          : 'read'
      : null,
  );
  const path = $derived(
    accessPaths.length > 1
      ? t('approvals.pathsSummary', {
          count: accessPaths.length,
          first: accessPaths[0]!.path,
        })
      : accessPaths.length === 1
        ? accessPaths[0]!.path
        : String(approval.payload['path'] ?? ''),
  );
  const command = $derived(String(approval.payload['command'] ?? ''));
  const cwd = $derived(String(approval.payload['cwd'] ?? ''));
  const reason = $derived(String(approval.payload['reason'] ?? ''));
  const sensitive = $derived(approval.payload['sensitive'] === true);
  /** 来源 Bot 名称：投影里的 name 优先，缺失时查本地 / 团队名册，再回退 botId。 */
  function sourceBotName(botId: string): string {
    const local = contacts.bots.find((bot) => bot.id === botId);
    if (local !== undefined) return local.name;
    for (const slice of Object.values(contacts.teamSources)) {
      const teamBot = slice.bots.find((bot) => bot.id === botId);
      if (teamBot !== undefined) return teamBot.name;
    }
    return botId;
  }
  const sourceConversationLabel = $derived.by(() => {
    const source = approvalSourceNamesOf(approval, sourceBotName);
    if (source === null) return null;
    return t('approvals.sourceConversation', { a: source.first, b: source.second });
  });

  let cardEl: HTMLDivElement | undefined = $state();
  // D105：computer_control 默认勾选「本对话内」（G0 决策：首次出卡，会话内不再逐动作询问）。
  // 只取出卡那一刻的 kind 定默认值（用户随后可改），不随 approval 更新翻转：untrack。
  let duration = $state<ApprovalDuration>(
    untrack(() => (approval.kind === 'computer_control' ? 'conversation' : 'once')),
  );

  /** kind===command only: expand「加入白名单」editor before add+approve. */
  let allowlistOpen = $state(false);
  let allowlistPattern = $state('');
  let allowlistBusy = $state(false);

  // D65 mcp_tool payload: MCP 工具调用卡（服务器/工具/参数摘要）。
  const mcpTool = $derived.by(() => {
    if (approval.kind !== 'mcp_tool') return null;
    const parsed = mcpToolApprovalPayloadSchema.safeParse(approval.payload);
    return parsed.success ? parsed.data : null;
  });
  // D73：连接应用工具的身份行 / 参数视图。
  const appIdentity = $derived(mcpTool !== null ? appToolIdentity(mcpTool) : null);
  const appArgs = $derived(mcpTool !== null ? appToolArgsView(mcpTool) : null);

  // D73 P2 egress payload：污点期间的外发确认（通道、外发内容全文）。
  const egress = $derived.by(() => {
    if (approval.kind !== 'egress') return null;
    const parsed = egressApprovalPayloadSchema.safeParse(approval.payload);
    return parsed.success ? parsed.data : null;
  });
  const mailSend = $derived.by(() => {
    if (approval.kind !== 'mail_send') return null;
    const parsed = mailSendApprovalPayloadSchema.safeParse(approval.payload);
    return parsed.success ? parsed.data : null;
  });
  // D140-4：worktree 任务结算后的「应用到工作目录」卡（改动摘要 + 路径）。
  const worktreeApply = $derived.by(() => {
    if (approval.kind !== 'worktree_apply') return null;
    const parsed = worktreeApplyApprovalPayloadSchema.safeParse(approval.payload);
    return parsed.success ? parsed.data : null;
  });
  /** D73 P3：由 MCP 应用界面（而非模型）发起的操作，卡片上明示来源。 */
  const fromAppUi = $derived(
    approval.kind === 'mcp_tool' && approval.payload['origin'] === 'app_ui',
  );
  /** command / git_remote / mcp_tool 卡在污点期间带 `tainted` 标记，附加提示。 */
  const taintedHint = $derived(
    (approval.kind === 'command' ||
      approval.kind === 'git_remote' ||
      approval.kind === 'mcp_tool') &&
      approval.payload['tainted'] === true,
  );

  // D72 P3 agent_tool payload：外部智能体的工具权限请求 / 工作目录内 Agent 配置确认。
  const agentTool = $derived.by(() => {
    if (approval.kind !== 'agent_tool') return null;
    const parsed = agentToolApprovalPayloadSchema.safeParse(approval.payload);
    return parsed.success ? parsed.data : null;
  });
  /**
   * 路径类 agent_tool 按桥提供的 durations 选时长（D140 §1.2 起含「本任务内」，
   * 记为访问授权）；命令 / config 类只有「仅这一次」。
   */
  const agentToolDurOptions = $derived<ApprovalDuration[]>(
    agentTool !== null && agentTool.kind !== 'config'
      ? mcpDurationOptions({ durations: agentTool.durations })
      : ['once'],
  );
  const agentToolDurations = $derived(
    agentTool !== null && agentTool.kind !== 'config' && agentToolDurOptions.length > 1,
  );
  /**
   * D73：连接应用的 mcp_tool 卡按 `payload.durations` 渲染时长（写入档三档，破坏性档只有
   * 「仅这一次」）；普通 MCP 工具卡没有时长选择。
   */
  const mcpDurations = $derived<ApprovalDuration[]>(
    mcpTool !== null ? mcpDurationOptions(mcpTool) : ['once'],
  );
  const mcpChoosesDur = $derived(mcpTool !== null && mcpChoosesDuration(mcpTool));
  /**
   * D73 P2 后续：egress 卡按 `payload.durations` 渲染时长（bash 三档：仅这一次 / 本对话内
   * 相同命令 / 本对话内一直允许；其余两档）。
   */
  const egressDurations = $derived<ApprovalDuration[]>(
    egress !== null ? mcpDurationOptions(egress) : ['once'],
  );
  const egressChoosesDur = $derived(egress !== null && mcpChoosesDuration(egress));
  /**
   * git_remote 卡按 `payload.durations` 渲染时长（可持续授权的操作三档：仅这一次 /
   * 本对话内 / 对该 Bot；其余只有「仅这一次」）。
   */
  const gitRemoteDurations = $derived<ApprovalDuration[]>(
    approval.kind === 'git_remote'
      ? mcpDurationOptions(approval.payload as { durations?: ApprovalDuration[] })
      : ['once'],
  );
  const gitRemoteChoosesDur = $derived(
    approval.kind === 'git_remote' &&
      mcpChoosesDuration(approval.payload as { durations?: ApprovalDuration[] }),
  );
  // D105 computer_control payload：目标应用 + 首个动作摘要（敏感文本不进卡面）。
  const computerControl = $derived.by(() => {
    if (approval.kind !== 'computer_control') return null;
    const parsed = computerControlApprovalPayloadSchema.safeParse(approval.payload);
    return parsed.success ? parsed.data : null;
  });
  /**
   * D105：三档时长（仅这一次 / 本对话内 / 对该 Bot），默认勾选 conversation
   * （G0 决策；docs/design/52 §5）。
   */
  const computerDurations = $derived<ApprovalDuration[]>(
    approval.kind === 'computer_control'
      ? mcpDurationOptions(approval.payload as { durations?: ApprovalDuration[] })
      : ['once'],
  );
  const computerChoosesDur = $derived(
    approval.kind === 'computer_control' &&
      mcpChoosesDuration(approval.payload as { durations?: ApprovalDuration[] }),
  );
  /**
   * D152 `ssh_exec` payload（65 号文档 §9.1）：主机 / 命令 / 时长 / 污点。strict
   * schema 解析失败（旧卡或损坏行）时按 null 处理，正文退回通用 command 展示。
   * `hostUpdatedAt` 不取：它只用于 core 决策后复检，不是给用户看的事实。
   */
  const sshExec = $derived.by(() => {
    if (approval.kind !== 'ssh_exec') return null;
    const parsed = sshExecApprovalPayloadSchema.safeParse(approval.payload);
    return parsed.success ? parsed.data : null;
  });
  /**
   * D152 Phase 5B `ssh_sftp` payload：operation / 远端与本地路径 / 大小。与 exec 同一
   * strict 契约；解析失败时不退回通用卡，避免让人误以为这是本机文件操作。
   * `hostUpdatedAt` 同样不展示（只用于 core 决策后复检）。
   */
  const sshSftp = $derived.by(() => {
    if (approval.kind !== 'ssh_sftp') return null;
    const parsed = sshSftpApprovalPayloadSchema.safeParse(approval.payload);
    return parsed.success ? parsed.data : null;
  });
  const sshBotName = $derived(
    approval.botId === null
      ? ''
      : (contacts.bots.find((bot) => bot.id === approval.botId)?.name ?? approval.botId),
  );
  /** 未过例行门 / 污点期 core 只传 ['once']，卡片自然不出时长选择。 */
  const sshDurations = $derived<ApprovalDuration[]>(
    sshApprovalDurations(sshExec?.durations ?? sshSftp?.durations),
  );
  const sshChoosesDur = $derived(
    (sshExec !== null || sshSftp !== null) &&
      sshApprovalChoosesDuration(sshExec?.durations ?? sshSftp?.durations),
  );
  const sshCommand = $derived.by(() =>
    sshExec === null ? null : sshApprovalCommandView(sshExec.command),
  );
  const sshTainted = $derived(sshExec?.tainted === true || sshSftp?.tainted === true);
  const sshSftpSize = $derived(
    sshSftp?.sizeBytes !== undefined ? formatSshFileSize(sshSftp.sizeBytes) : '',
  );
  /**
   * D140 §1.2：access 卡按 payload.durations 选时长（仅这一次 / 本任务内 /
   * 本对话内）。旧单路径行（含历史已决卡）没有 durations → 沿用旧卡形态的
   * 两档（仅这一次 / 本对话内），与 decide() 对旧卡的 conversation 兼容一致
   * （task 仍只认提供过它的卡）。
   */
  const accessDurations = $derived<ApprovalDuration[]>(
    approval.kind !== 'access'
      ? ['once']
      : approval.payload['durations'] === undefined
        ? ['once', 'conversation']
        : mcpDurationOptions(approval.payload as { durations?: ApprovalDuration[] }),
  );
  const accessChoosesDur = $derived(approval.kind === 'access' && accessDurations.length > 1);
  /** 卡片是否显示时长选择（access / agent_tool 路径类 / 应用工具 / SSH 按 durations）。 */
  const choosesDuration = $derived(
    accessChoosesDur ||
      agentToolDurations ||
      mcpChoosesDur ||
      egressChoosesDur ||
      gitRemoteChoosesDur ||
      computerChoosesDur ||
      sshChoosesDur,
  );

  $effect(() => {
    if (autofocus && pending && cardEl) cardEl.focus();
  });

  // D70 butler_proposal payload: 组队 / 建 Bot / 建项目组提议（组队条目可勾选）。
  const butlerProposal = $derived.by(() => {
    if (approval.kind !== 'butler_proposal') return null;
    const parsed = butlerProposalPayloadSchema.safeParse(approval.payload);
    return parsed.success ? parsed.data : null;
  });
  /** Indexes of proposed bots the user unchecked (default: keep everything). */
  let butlerDropped = $state<number[]>([]);
  const butlerKept = $derived(
    butlerProposal !== null && butlerProposal.proposalType !== 'project'
      ? butlerProposal.bots
          .map((_, index) => index)
          .filter((index) => !butlerDropped.includes(index))
      : [],
  );
  /**
   * D92 T1a WP8: the lead the user picked on a project proposal (null =
   * unchanged, keep the proposed lead). Only offered while the card is pending.
   */
  let projectLeadPick = $state<string | null>(null);
  const projectLeadId = $derived.by(() => {
    if (butlerProposal === null || butlerProposal.proposalType !== 'project') return null;
    if (!pending) return approval.decision?.leadBotId ?? butlerProposal.leadBotId;
    return projectLeadPick ?? butlerProposal.leadBotId;
  });
  function butlerBotName(botId: string): string {
    return contacts.bots.find((bot) => bot.id === botId)?.name ?? botId;
  }

  /** D88: display label of a proposed bot's model ref (stale refs are marked unavailable). */
  function proposedModelLabel(ref: string): string {
    return (
      settingsStore.availableModelOptions.find((option) => option.ref === ref)?.label ??
      t('contacts.modelUnavailable', { ref })
    );
  }

  function toggleButlerItem(index: number): void {
    butlerDropped = butlerDropped.includes(index)
      ? butlerDropped.filter((i) => i !== index)
      : [...butlerDropped, index];
  }

  // W4：决定绑定到卡片渲染时的内容（payloadHash；不符 → APPROVAL_STALE）。
  const boundHash = $derived(decisionBinding(approval).payloadHash);

  /** D80: routines the user unchecked, as "{botIndex}:{routineIndex}". */
  let routinesDropped = $state<string[]>([]);
  const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  function toggleRoutine(key: string): void {
    routinesDropped = routinesDropped.includes(key)
      ? routinesDropped.filter((k) => k !== key)
      : [...routinesDropped, key];
  }

  function routineWhen(routine: { when: string; timezone: string | null }): string {
    const iso = /^\d{4}-\d{2}-\d{2}/.test(routine.when) ? Date.parse(routine.when) : NaN;
    return Number.isNaN(iso)
      ? describeScheduleWhen(
          {
            kind: 'cron',
            cron: routine.when,
            runAt: null,
            timezone: routine.timezone ?? localTimeZone,
          },
          { localTimeZone },
        )
      : describeScheduleWhen(
          { kind: 'once', runAt: iso, cron: null, timezone: localTimeZone },
          { now: Date.now() },
        );
  }

  /** Pending: the local choice; decided: what the decision kept. */
  function routineChecked(botIndex: number, key: string): boolean {
    if (pending) return !routinesDropped.includes(key) && !butlerDropped.includes(botIndex);
    const decision = approval.decision;
    if (approval.status !== 'approved' || decision === null) return false;
    if (decision.selection !== undefined && !decision.selection.includes(botIndex)) return false;
    return decision.routineSelection === undefined || decision.routineSelection.includes(key);
  }

  /** Kept routine keys of the kept bots; undefined when the proposal has none. */
  const routinesKept = $derived.by(() => {
    if (butlerProposal === null || butlerProposal.proposalType === 'project') return undefined;
    const keys = butlerProposal.bots.flatMap((bot, botIndex) =>
      bot.routines.map((_, routineIndex) => `${botIndex}:${routineIndex}`),
    );
    if (keys.length === 0) return undefined;
    return keys.filter(
      (key) => !routinesDropped.includes(key) && butlerKept.includes(Number(key.split(':')[0])),
    );
  });

  function approve(): void {
    if (butlerProposal !== null && butlerProposal.proposalType !== 'project') {
      // 一项都不留 = 拒绝（core 同样按拒绝处理）。
      void permissions.decide(
        approval.id,
        butlerKept.length > 0,
        undefined,
        butlerKept,
        boundHash,
        routinesKept,
      );
      return;
    }
    // Project proposal: forward the lead only when the user changed it (D92 WP8).
    const changedLead =
      butlerProposal !== null && butlerProposal.proposalType === 'project'
        ? projectLeadPick
        : undefined;
    void permissions.decide(
      approval.id,
      true,
      choosesDuration
        ? mcpChoosesDur
          ? clampDuration(duration, mcpDurations)
          : egressChoosesDur
            ? clampDuration(duration, egressDurations)
            : gitRemoteChoosesDur
              ? clampDuration(duration, gitRemoteDurations)
              : accessChoosesDur
                ? clampDuration(duration, accessDurations)
                : agentToolDurations
                  ? clampDuration(duration, agentToolDurOptions)
                  : sshChoosesDur
                    ? clampDuration(duration, sshDurations)
                    : duration
        : undefined,
      undefined,
      boundHash,
      undefined,
      undefined,
      changedLead ?? undefined,
    );
  }

  function deny(): void {
    void permissions.decide(approval.id, false, undefined, undefined, boundHash);
  }

  /** Only mid-turn `command` cards (not unsandboxed / git_remote / access / …). */
  const canAddAllowlist = $derived(
    pending && approval.kind === 'command' && command.trim().length > 0,
  );

  function openAllowlist(): void {
    allowlistPattern = suggestAllowlistPrefix(command);
    allowlistOpen = true;
  }

  // Review P1: the same refusal list core enforces in allowlist.add — the editor
  // says why up front instead of failing on submit.
  const allowlistSuggestionBlocked = $derived(allowlistSuggestionRefusal(command));
  const allowlistPatternProblem = $derived(
    allowlistPattern.trim().length === 0 ? null : allowlistPatternRefusal(allowlistPattern),
  );

  function cancelAllowlist(): void {
    allowlistOpen = false;
    allowlistPattern = '';
  }

  async function addAllowlistAndApprove(): Promise<void> {
    const trimmed = allowlistPattern.trim();
    if (trimmed.length === 0 || allowlistBusy || allowlistPatternRefusal(trimmed) !== null) return;
    allowlistBusy = true;
    try {
      await core.call('allowlist.add', { pattern: trimmed });
      toast.success(t('settings.saved'));
      allowlistOpen = false;
      approve();
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? String((error as { code: unknown }).code)
          : undefined;
      toast.error(errorText(code, t('allowlist.addFailed')));
    } finally {
      allowlistBusy = false;
    }
  }

  // W4 回执：已批准的卡片底部显示执行结果（已完成 / 失败 / 结果未知 / 已拒绝 /
  // 执行中）；去重门的「上次同样的操作结果未知」提示在待决卡片顶部。
  const effectLine = $derived(approvalEffectLine(approval));
  const effectReceipt = $derived(receiptText(approval.effect?.receipt));
  // 折叠记录行只显示截断回执（完整文本保留在 title / aria-label），避免撑爆整行。
  const effectReceiptShort = $derived(compactReceipt(effectReceipt));
  const priorEffect = $derived(priorEffectOf(approval));
  const priorFlag = $derived(priorEffectFlag(approval));
  const priorReceipt = $derived(receiptText(priorEffect?.receipt));

  function onKeydown(event: KeyboardEvent): void {
    if (!pending) return;
    if (allowlistOpen) {
      if (event.key === 'Enter') {
        event.preventDefault();
        void addAllowlistAndApprove();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        cancelAllowlist();
      }
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      approve();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      deny();
    } else if (mcpChoosesDur) {
      const picked = durationForKey(mcpDurations, event.key);
      if (picked !== null) duration = picked;
    } else if (egressChoosesDur) {
      const picked = durationForKey(egressDurations, event.key);
      if (picked !== null) duration = picked;
    } else if (gitRemoteChoosesDur) {
      const picked = durationForKey(gitRemoteDurations, event.key);
      if (picked !== null) duration = picked;
    } else if (accessChoosesDur) {
      const picked = durationForKey(accessDurations, event.key);
      if (picked !== null) duration = picked;
    } else if (agentToolDurations) {
      const picked = durationForKey(agentToolDurOptions, event.key);
      if (picked !== null) duration = picked;
    } else if (sshChoosesDur) {
      // D152：ssh 时长只有 once / conversation / bot（例行门未过时只有 once）。
      const picked = durationForKey(sshDurations, event.key);
      if (picked !== null) duration = picked;
    } else if (choosesDuration && event.key === '1') {
      duration = 'once';
    } else if (choosesDuration && event.key === '2') {
      duration = 'conversation';
    }
  }

  const gitRemoteOp = $derived(String(approval.payload['operation'] ?? ''));
  const gitRemoteArgs = $derived(
    Array.isArray(approval.payload['args']) ? (approval.payload['args'] as string[]).join(' ') : '',
  );

  // P06 environment payload (name / version / size / source / reason).
  const envItem = $derived(String(approval.payload['item'] ?? ''));
  const envDisplayName = $derived(String(approval.payload['displayName'] ?? '') || envItem);
  const envVersion = $derived(String(approval.payload['version'] ?? ''));
  const envSizeBytes = $derived(Number(approval.payload['sizeBytes'] ?? 0));
  const envSource = $derived(String(approval.payload['source'] ?? ''));
  const envObtain = $derived(String(approval.payload['obtain'] ?? 'archive'));
  const envSystemCommand = $derived(String(approval.payload['systemCommand'] ?? ''));
  // D72 外部智能体条目（`agent:{id}`）：许可证与条款提示。
  const envLicense = $derived(String(approval.payload['license'] ?? ''));
  const envTermsKey = $derived(String(approval.payload['termsNoticeKey'] ?? ''));
  const envTermsText = $derived.by(() => {
    if (envTermsKey.length === 0) return '';
    const text = t(envTermsKey as MessageKey);
    return text === envTermsKey ? t('agents.termsGeneric') : text;
  });
  // Install row linked to this approval (exists once the install started).
  const envProgress = $derived(
    environmentStore.installs.find((install) => install.approvalId === approval.id),
  );
  const envProgressEvent = $derived(
    envProgress !== undefined ? (environmentStore.progress[envProgress.id] ?? null) : null,
  );
  const envPercent = $derived.by(() => {
    const event = envProgressEvent;
    if (event === null || event.totalBytes === undefined || event.totalBytes <= 0) return null;
    const received = event.receivedBytes ?? 0;
    return Math.min(100, Math.round((received / event.totalBytes) * 100));
  });

  function envSizeText(bytes: number): string {
    if (bytes <= 0) return '';
    if (bytes >= 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024 / 1024))}MB`;
    return `${Math.max(1, Math.round(bytes / 1024))}KB`;
  }

  // 分组负责人（分组大管家）跨成员写操作的确认卡。
  const groupLeaderAction = $derived.by(() =>
    approval.kind === 'group_leader_action' ? groupLeaderApprovalView(approval.payload) : null,
  );
  // Profile 修改建议卡：自己 / 跨成员（botId + botName）。
  const profileChange = $derived.by(() =>
    approval.kind === 'profile_change' ? profileChangeApprovalView(approval.payload) : null,
  );

  // P08 skill_import payload: source / commit / scan results (兼容性、依赖、风险).
  const skillImport = $derived.by(() => {
    if (approval.kind !== 'skill_import') return null;
    const parsed = skillImportApprovalPayloadSchema.safeParse(approval.payload);
    return parsed.success ? parsed.data : null;
  });
  // D63 skill_preset payload: 内置推荐技能的轻授权卡（名称/摘要/版本/缺失依赖）。
  const skillPreset = $derived.by(() => {
    if (approval.kind !== 'skill_preset') return null;
    const parsed = skillPresetApprovalPayloadSchema.safeParse(approval.payload);
    return parsed.success ? parsed.data : null;
  });
  const skillCompatKeys: Record<SkillImportApprovalPayload['scan']['compatibility'], MessageKey> = {
    compatible: 'skills.compat.compatible',
    partial: 'skills.compat.partial',
    incompatible: 'skills.compat.incompatible',
  };

  const agentToolTitle = $derived(
    agentTool === null
      ? t('approvals.agentToolTitle')
      : agentTool.kind === 'config'
        ? t('approvals.agentToolConfigTitle')
        : agentTool.kind === 'read'
          ? t('approvals.agentToolReadTitle')
          : agentTool.kind === 'write'
            ? t('approvals.agentToolWriteTitle')
            : agentTool.kind === 'execute'
              ? t('approvals.agentToolExecuteTitle')
              : t('approvals.agentToolTitle'),
  );
  const agentToolAgentName = $derived(
    agentTool !== null ? agentTool.agentName || agentTool.agentId : '',
  );

  const title = $derived(
    approval.kind === 'ssh_exec' || approval.kind === 'ssh_sftp'
      ? t(sshApprovalTitleKey(approval.kind))
      : approval.kind === 'mail_send'
        ? t('approvals.mailSendTitle')
        : approval.kind === 'egress'
          ? t('approvals.egress.title')
          : approval.kind === 'access'
            ? t('approvals.accessTitle')
            : approval.kind === 'unsandboxed'
              ? t('approvals.unsandboxedTitle')
              : approval.kind === 'git_remote'
                ? t('approvals.gitRemoteTitle')
                : approval.kind === 'computer_control'
                  ? t('approvals.computerControlTitle')
                  : approval.kind === 'environment'
                    ? t('approvals.environmentTitle')
                    : approval.kind === 'skill_import'
                      ? t('approvals.skillImportTitle')
                      : approval.kind === 'skill_preset'
                        ? t('approvals.skillPresetTitle')
                        : approval.kind === 'mcp_tool'
                          ? appIdentity !== null
                            ? t('approvals.appToolTitle')
                            : t('approvals.mcpToolTitle')
                          : approval.kind === 'agent_tool'
                            ? agentToolTitle
                            : approval.kind === 'butler_proposal'
                              ? butlerProposal?.proposalType === 'project'
                                ? t('approvals.butlerProjectTitle')
                                : butlerProposal?.proposalType === 'bot'
                                  ? t('approvals.butlerBotTitle')
                                  : t('approvals.butlerTeamTitle')
                              : approval.kind === 'worktree_apply'
                                ? t('approvals.worktreeApplyTitle')
                                : approval.kind === 'group_leader_action'
                                  ? t('approvals.groupLeaderTitle')
                                  : approval.kind === 'profile_change'
                                    ? t('approvals.profileChangeTitle')
                                    : t('approvals.commandTitle'),
  );
</script>

{#if approval.kind === 'bot_handover'}
  <!-- D88 移交卡：逐项勾选、执行进度与结果都在专用组件里 -->
  <HandoverCard {approval} {autofocus} {variant} />
{:else if variant === 'folded' || !pending}
  <!-- 处理后折叠为一行记录（docs/design/12-ui-layout.md 焦点三） -->
  <div
    class="mx-auto flex w-full max-w-3xl items-center gap-2 overflow-hidden px-3 py-1 text-xs text-muted-foreground"
    data-testid={`approval-record-${approval.id}`}
    data-approval-status={approval.status}
  >
    {#if approval.status === 'approved'}
      <ShieldCheck class="size-3.5 shrink-0 text-emerald-600" aria-hidden="true" />
      {#if approval.autoApproved}
        <span class="min-w-0 truncate whitespace-nowrap"
          >{title} · {t('approvals.foldedAutoApproved')}</span
        >
      {:else if approval.kind === 'mcp_tool' && approval.decision?.duration !== undefined && approval.decision.duration !== 'once'}
        <span class="min-w-0 truncate whitespace-nowrap"
          >{title} · {t(foldedApprovedKey(approval.decision.duration))}</span
        >
      {:else if choosesDuration && approval.decision?.duration === 'conversation'}
        <span class="min-w-0 truncate whitespace-nowrap"
          >{title} · {t('approvals.foldedApprovedConversation')}</span
        >
      {:else if choosesDuration && approval.decision?.duration === 'task'}
        <span class="min-w-0 truncate whitespace-nowrap"
          >{title} · {t('approvals.foldedApprovedTask')}</span
        >
      {:else if choosesDuration && approval.decision?.duration === 'bot'}
        <span class="min-w-0 truncate whitespace-nowrap"
          >{title} · {t('approvals.foldedApprovedBot')}</span
        >
      {:else if choosesDuration && approval.decision?.duration === 'command'}
        <span class="min-w-0 truncate whitespace-nowrap"
          >{title} · {t('approvals.foldedApprovedCommand')}</span
        >
      {:else}
        <span class="min-w-0 truncate whitespace-nowrap"
          >{title} · {t('approvals.foldedApprovedOnce')}</span
        >
      {/if}
    {:else if approval.status === 'denied'}
      <ShieldX class="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
      <span class="min-w-0 truncate whitespace-nowrap">{title} · {t('approvals.foldedDenied')}</span
      >
    {:else if approval.status === 'failed'}
      <!-- BR-P08-004: 批准后的落位动作失败，卡片终态如实呈现 -->
      <AlertTriangle class="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
      <!-- 失败原因可能很长：单行显示，放不下时截断而不是换行撑变形 -->
      <span class="min-w-0 truncate whitespace-nowrap" data-testid="approval-failed-reason">
        {title} · {t('approvals.foldedFailed')}
        {#if approval.decision?.error}{t('common.parenthesized', {
            text: approval.decision.error,
          })}{/if}
      </span>
    {:else}
      <Clock class="size-3.5 shrink-0" aria-hidden="true" />
      <span class="min-w-0 truncate whitespace-nowrap"
        >{title} · {t('approvals.foldedCancelled')}</span
      >
    {/if}
    {#if access !== null}
      <Badge variant="outline" class="shrink-0 text-[10px]"
        >{t(access === 'write' ? 'approvals.accessWrite' : 'approvals.accessRead')}</Badge
      >
      {#if accessPaths.length <= 1 && path.length > 0}
        <code class="min-w-0 shrink grow basis-24 truncate"
          ><FilePathButton path={accessPaths.length === 1 ? accessPaths[0]!.path : path} /></code
        >
      {:else}
        <code class="min-w-0 shrink grow basis-24 truncate">{path}</code>
      {/if}
    {:else}
      {#if mcpTool?.risk !== undefined}
        <McpRiskBadge risk={mcpTool.risk} />
      {/if}
      <code class="min-w-0 shrink grow basis-24 truncate">
        {approval.kind === 'egress'
          ? `${egress !== null ? t(`approvals.egress.channel.${egress.channel}` as MessageKey) : ''} · ${egress?.target ?? ''}`
          : approval.kind === 'git_remote'
            ? `git ${gitRemoteOp} ${gitRemoteArgs}`.trim()
            : approval.kind === 'environment'
              ? `${envDisplayName} ${envVersion}`.trim()
              : approval.kind === 'skill_import'
                ? `${skillImport?.name ?? ''} ${skillImport?.sourceUrl ?? ''}`.trim()
                : approval.kind === 'skill_preset'
                  ? skillPreset === null
                    ? ''
                    : presetSkillText(skillPreset.presetId, 'name', skillPreset.displayName)
                  : approval.kind === 'mcp_tool'
                    ? appIdentity !== null
                      ? t(
                          appIdentity.account !== null
                            ? 'approvals.appToolOnBehalf'
                            : 'approvals.appToolOnBehalfNoAccount',
                          {
                            account: appIdentity.account ?? '',
                            app: appIdentity.app,
                            tool: appIdentity.tool,
                          },
                        )
                      : `${mcpTool?.serverName ?? ''} · ${mcpTool?.toolName ?? ''}`.trim()
                    : approval.kind === 'agent_tool'
                      ? `${agentToolAgentName} · ${agentTool?.command ?? (agentTool?.locations.join(listSeparator()) || agentTool?.title) ?? ''}`
                      : approval.kind === 'butler_proposal'
                        ? butlerProposal?.proposalType === 'project'
                          ? butlerProposal.title
                          : (butlerProposal?.bots
                              .filter(
                                (_, index) =>
                                  approval.decision?.selection === undefined ||
                                  approval.decision.selection.includes(index),
                              )
                              .map((bot) => bot.name)
                              .join(listSeparator()) ?? '')
                        : approval.kind === 'worktree_apply'
                          ? `${t('approvals.worktreeApplyStats', {
                              insertions: worktreeApply?.insertions ?? 0,
                              deletions: worktreeApply?.deletions ?? 0,
                              count: worktreeApply?.fileCount ?? 0,
                            })} · ${worktreeApply?.worktreePath ?? ''}`
                          : approval.kind === 'ssh_exec' && sshExec !== null
                            ? `${sshExec.hostLabel} · ${sshApprovalAddress(sshExec)} · ${sshExec.command}`
                            : approval.kind === 'ssh_sftp' && sshSftp !== null
                              ? `${sshSftp.hostLabel} · ${sshApprovalAddress(sshSftp)} · ${t(sshSftpOperationShortKey(sshSftp.operation))} ${sshSftp.remotePath}`
                              : command}
      </code>
    {/if}
    {#if effectLine !== null}
      <span
        class={`shrink-0 whitespace-nowrap ${
          effectLine === 'completed'
            ? 'text-emerald-700 dark:text-emerald-400'
            : effectLine === 'uncertain'
              ? 'text-amber-700 dark:text-amber-400'
              : effectLine === 'failed'
                ? 'text-destructive'
                : ''
        }`}
        data-testid="approval-effect-status"
        data-effect-status={effectLine}
        title={effectReceipt ?? undefined}
        >{t(`approvals.effect.${effectLine}`)}{#if effectReceiptShort !== null}<span
            class="ml-1 text-muted-foreground"
            data-testid="approval-effect-receipt"
            aria-hidden="true">{effectReceiptShort}</span
          ><span class="sr-only" data-testid="approval-effect-receipt-full">{effectReceipt}</span
          >{/if}</span
      >
    {/if}
    {#if decidedBy !== null}
      <span class="ml-auto min-w-0 truncate whitespace-nowrap" data-testid="approval-decided-by"
        >{t('collab.approvalDecidedBy', { name: decidedBy.name })}</span
      >
    {/if}
  </div>
{:else}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
  <!-- 有意为之：审批卡片是一个可聚焦的 group，键盘快捷键（P02 审批键盘流）
       绑定在卡片上；DOM 与语义保持不变。 -->
  <div
    bind:this={cardEl}
    onkeydown={onKeydown}
    tabindex="0"
    role="group"
    class="mx-auto w-full max-w-3xl rounded-lg border-2 border-amber-500/70 bg-amber-50/60 p-3 text-sm shadow-sm backdrop-blur outline-none focus-visible:ring-2 focus-visible:ring-amber-500 dark:bg-amber-950/30"
    data-testid={`approval-card-${approval.id}`}
    data-approval-kind={approval.kind}
    data-approval-status={approval.status}
  >
    <div class="mb-2 flex items-center gap-2 font-medium">
      {#if approval.kind === 'access'}
        {#if sensitive}<FileWarning class="size-4 text-destructive" aria-hidden="true" />
        {:else}<ShieldAlert class="size-4 text-amber-600" aria-hidden="true" />{/if}
      {:else if approval.kind === 'environment'}
        <Package class="size-4 text-amber-600" aria-hidden="true" />
      {:else if approval.kind === 'skill_import' || approval.kind === 'skill_preset'}
        <Puzzle class="size-4 text-amber-600" aria-hidden="true" />
      {:else if approval.kind === 'egress'}
        <Globe class="size-4 text-amber-600" aria-hidden="true" />
      {:else if approval.kind === 'mcp_tool'}
        <Plug class="size-4 text-amber-600" aria-hidden="true" />
      {:else if approval.kind === 'butler_proposal'}
        <Users class="size-4 text-amber-600" aria-hidden="true" />
      {:else if approval.kind === 'agent_tool'}
        {#if agentTool?.sensitive}<FileWarning class="size-4 text-destructive" aria-hidden="true" />
        {:else}<Bot class="size-4 text-amber-600" aria-hidden="true" />{/if}
      {:else if approval.kind === 'worktree_apply'}
        <ShieldAlert class="size-4 text-amber-600" aria-hidden="true" />
      {:else if approval.kind === 'group_leader_action'}
        <Crown class="size-4 text-amber-600" aria-hidden="true" />
      {:else if approval.kind === 'profile_change'}
        <Bot class="size-4 text-amber-600" aria-hidden="true" />
      {:else}
        <TerminalSquare class="size-4 text-amber-600" aria-hidden="true" />
      {/if}
      <span>{title}</span>
      {#if mcpTool?.risk !== undefined}
        <McpRiskBadge risk={mcpTool.risk} testid="approval-mcp-risk" />
      {/if}
      <span class="ml-auto text-[11px] font-normal text-muted-foreground"
        >{t('approvals.focusHint')}</span
      >
    </div>

    {#if sourceConversationLabel !== null}
      <p
        class="mb-2 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
        data-testid="approval-source-conversation"
        title={sourceConversationLabel}
      >
        <MessagesSquare class="size-3.5 shrink-0" aria-hidden="true" />
        <span class="min-w-0 truncate">{sourceConversationLabel}</span>
      </p>
    {/if}

    {#if priorFlag !== null}
      <p
        class="mb-2 flex items-start gap-1.5 rounded bg-amber-500/15 px-2 py-1 text-xs text-amber-800 dark:text-amber-300"
        data-testid={priorFlag === 'uncertain'
          ? 'approval-prior-uncertain'
          : 'approval-prior-completed'}
      >
        <AlertTriangle class="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        <span class="min-w-0 break-all"
          >{priorFlag === 'uncertain'
            ? t('approvals.priorUncertain')
            : t('approvals.priorCompleted', {
                receipt: priorReceipt ?? t('approvals.priorCompletedNoReceipt'),
              })}</span
        >
      </p>
    {/if}

    {#if access !== null}
      <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <span class="text-muted-foreground">{t('approvals.path')}</span>
        {#if accessPaths.length > 1}
          <!-- D140 §1.2：一条命令拦多个路径 → 一张卡逐路径列出（各带访问方式） -->
          <span class="grid gap-0.5" data-testid="approval-paths">
            {#each accessPaths as entry, index (index)}
              <span class="flex items-baseline gap-1.5">
                <code class="min-w-0 flex-1 break-all"><FilePathButton path={entry.path} /></code>
                <Badge variant="outline" class="shrink-0 text-[10px]"
                  >{t(
                    entry.access === 'write' ? 'approvals.accessWrite' : 'approvals.accessRead',
                  )}</Badge
                >
              </span>
            {/each}
          </span>
        {:else}
          <code class="break-all" data-testid="approval-path"
            >{#if path.length > 0}<FilePathButton {path} />{:else}{path}{/if}</code
          >
        {/if}
        <span class="text-muted-foreground">{t('approvals.botPrefix')}</span>
        <span>{t(access === 'write' ? 'approvals.accessWrite' : 'approvals.accessRead')}</span>
        {#if reason.length > 0}
          <span class="text-muted-foreground">{t('approvals.reason')}</span>
          <span class="break-all">{reason}</span>
        {/if}
      </div>
      {#if sensitive}
        <p
          class="mt-2 rounded bg-destructive/10 px-2 py-1 text-xs text-destructive"
          data-testid="approval-sensitive-warning"
        >
          {t('approvals.sensitiveWarning')}
        </p>
      {/if}
      {#if accessChoosesDur}
        <div class="mt-2 flex flex-wrap items-center gap-2 text-xs" data-testid="approval-duration">
          {#each accessDurations as option, index (option)}
            <button
              type="button"
              class="rounded-md border px-2 py-1 {duration === option
                ? 'border-amber-500 bg-amber-100 dark:bg-amber-900/50'
                : ''}"
              onclick={() => (duration = option)}
              data-testid={`duration-${option}`}
            >
              {index + 1} · {t(APPROVAL_DURATION_LABEL_KEYS[option])}
            </button>
          {/each}
          <span class="text-muted-foreground">{t('approvals.durationHint')}</span>
        </div>
      {/if}
    {:else if approval.kind === 'environment'}
      <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1" data-testid="approval-environment">
        <span class="text-muted-foreground">{t('approvals.environmentItem')}</span>
        <span data-testid="approval-environment-item">{envDisplayName} {envVersion}</span>
        {#if envSizeBytes > 0}
          <span class="text-muted-foreground">{t('approvals.environmentSize')}</span>
          <span data-testid="approval-environment-size">{envSizeText(envSizeBytes)}</span>
        {/if}
        {#if envSource.length > 0}
          <span class="text-muted-foreground">{t('approvals.environmentSource')}</span>
          <span class="break-all" data-testid="approval-environment-source">{envSource}</span>
        {/if}
        {#if envLicense.length > 0}
          <span class="text-muted-foreground">{t('approvals.environmentLicense')}</span>
          <span data-testid="approval-environment-license">{envLicense}</span>
        {/if}
        {#if reason.length > 0}
          <span class="text-muted-foreground">{t('approvals.reason')}</span>
          <span class="break-all">{reason}</span>
        {/if}
      </div>
      {#if envTermsText.length > 0}
        <p
          class="mt-2 text-xs text-amber-600 dark:text-amber-400"
          data-testid="approval-environment-terms"
        >
          {envTermsText}
        </p>
      {/if}
      {#if envObtain === 'system'}
        {#if envSystemCommand.length > 0}
          <p
            class="mt-2 rounded bg-muted px-2 py-1 text-xs"
            data-testid="approval-environment-system-command"
          >
            {t('approvals.environmentSystemHint')}
            <code class="mt-1 block break-all">{envSystemCommand}</code>
          </p>
        {:else}
          <p
            class="mt-2 rounded bg-muted px-2 py-1 text-xs"
            data-testid="approval-environment-system-hint"
          >
            {t('approvals.environmentMacHint')}
          </p>
        {/if}
      {:else}
        <p class="mt-2 text-xs text-muted-foreground">{t('approvals.environmentNote')}</p>
      {/if}
      {#if envProgress !== undefined}
        <div class="mt-2" data-testid="approval-environment-progress">
          {#if envProgress.status === 'installing'}
            <div class="mb-1 flex items-center justify-between text-xs text-muted-foreground">
              <span
                >{envProgressEvent === null
                  ? t('approvals.environmentPreparing')
                  : t(`approvals.envStage.${envProgressEvent.stage}`)}</span
              >
              {#if envPercent !== null}<span>{envPercent}%</span>{/if}
            </div>
            <div class="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                class="h-full rounded-full bg-amber-500 transition-all"
                style="width: {envPercent ?? 8}%"
                data-testid="approval-environment-progress-bar"
              ></div>
            </div>
          {:else if envProgress.status === 'failed'}
            <p
              class="rounded bg-destructive/10 px-2 py-1 text-xs text-destructive"
              data-testid="approval-environment-failed"
            >
              {t('approvals.environmentFailed')}
            </p>
          {:else if envProgress.status === 'installed'}
            <p
              class="rounded bg-emerald-500/10 px-2 py-1 text-xs text-emerald-700"
              data-testid="approval-environment-done"
            >
              {t('approvals.environmentDone')}
            </p>
          {/if}
        </div>
      {/if}
    {:else if approval.kind === 'skill_import' && skillImport !== null}
      <!-- 导入审批卡片：扫描结果（来源、commit、兼容性、依赖、风险，P08 任务 3） -->
      <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1" data-testid="approval-skill-import">
        <span class="text-muted-foreground">{t('approvals.skillImportName')}</span>
        <span data-testid="approval-skill-name">{skillImport.name}</span>
        {#if skillImport.description.length > 0}
          <span class="text-muted-foreground">{t('approvals.skillImportDescription')}</span>
          <span class="break-all" data-testid="approval-skill-description"
            >{skillImport.description}</span
          >
        {/if}
        <span class="text-muted-foreground">{t('approvals.skillImportSource')}</span>
        <code class="break-all" data-testid="approval-skill-source">{skillImport.sourceUrl}</code>
        <span class="text-muted-foreground">{t('approvals.skillImportCommit')}</span>
        <code data-testid="approval-skill-commit">{skillImport.commitOid.slice(0, 10)}</code>
        {#if skillImport.ref.length > 0}
          <span class="text-muted-foreground">{t('approvals.skillImportRef')}</span>
          <span data-testid="approval-skill-ref">{skillImport.ref}</span>
        {/if}
        {#if skillImport.subdirectory.length > 0}
          <span class="text-muted-foreground">{t('approvals.skillImportSubdirectory')}</span>
          <code data-testid="approval-skill-subdirectory">{skillImport.subdirectory}</code>
        {/if}
        <span class="text-muted-foreground">{t('approvals.skillImportCompat')}</span>
        <span class="flex flex-wrap items-center gap-1.5" data-testid="approval-skill-compat">
          <Badge
            variant={skillImport.scan.compatibility === 'compatible' ? 'secondary' : 'destructive'}
          >
            {t(skillCompatKeys[skillImport.scan.compatibility])}
          </Badge>
          {#each skillImport.scan.compatibilityReasons as reason (reason)}
            <span class="text-xs text-muted-foreground">{reason}</span>
          {/each}
        </span>
        <span class="text-muted-foreground">{t('approvals.skillImportDeps')}</span>
        <span data-testid="approval-skill-deps">
          {skillImport.scan.runtimeDeps.length > 0
            ? skillImport.scan.runtimeDeps.join(listSeparator())
            : t('approvals.skillImportDepsNone')}
        </span>
        {#if skillImport.missingDeps.length > 0}
          <span class="text-amber-700 dark:text-amber-400">{t('approvals.skillImportMissing')}</span
          >
          <span class="text-amber-700 dark:text-amber-400" data-testid="approval-skill-missing">
            {skillImport.missingDeps.join(listSeparator())}
            <span class="text-xs">{t('approvals.skillImportMissingHint')}</span>
          </span>
        {/if}
        <span class="text-muted-foreground">{t('approvals.skillImportPermissions')}</span>
        <span data-testid="approval-skill-permissions">
          {skillImport.scan.declaredPermissions.network ||
          skillImport.scan.declaredPermissions.credentials
            ? skillImport.scan.declaredPermissions.notes.join(listSeparator())
            : t('approvals.skillImportPermissionsNone')}
        </span>
      </div>
      {#if skillImport.scan.risks.length > 0}
        <div
          class="mt-2 rounded bg-amber-500/10 px-2 py-1 text-xs text-amber-800 dark:text-amber-300"
          data-testid="approval-skill-risks"
        >
          <p class="font-medium">{t('approvals.skillImportRisks')}</p>
          <ul class="mt-0.5 list-inside list-disc">
            {#each skillImport.scan.risks as risk (risk)}
              <li>{risk}</li>
            {/each}
          </ul>
        </div>
      {/if}
      <p class="mt-2 text-xs text-muted-foreground" data-testid="approval-skill-note">
        {t('approvals.skillImportNote')}
      </p>
    {:else if approval.kind === 'skill_preset' && skillPreset !== null}
      <!-- 预置技能安装卡（docs/design/22-file-skill-routing.md）：应用内置推荐，
           发布前经同一静态扫描——轻授权，确认即安装为公共技能 -->
      <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1" data-testid="approval-skill-preset">
        <span class="text-muted-foreground">{t('approvals.skillPresetName')}</span>
        <span data-testid="approval-skill-preset-name">
          {presetSkillText(skillPreset.presetId, 'name', skillPreset.displayName)}
          <span class="text-xs text-muted-foreground"
            >({skillPreset.name} · v{skillPreset.version})</span
          >
        </span>
        <span class="text-muted-foreground">{t('approvals.skillPresetSummary')}</span>
        <span class="break-all" data-testid="approval-skill-preset-summary"
          >{presetSkillText(skillPreset.presetId, 'summary', skillPreset.summary)}</span
        >
        <span class="text-muted-foreground">{t('approvals.skillPresetSource')}</span>
        <span data-testid="approval-skill-preset-source"
          >{t('approvals.skillPresetSourceValue')}</span
        >
        {#if skillPreset.missingDeps.length > 0}
          <span class="text-amber-700 dark:text-amber-400">{t('approvals.skillImportMissing')}</span
          >
          <span
            class="text-amber-700 dark:text-amber-400"
            data-testid="approval-skill-preset-missing"
          >
            {skillPreset.missingDeps.join(listSeparator())}
            <span class="text-xs">{t('approvals.skillImportMissingHint')}</span>
          </span>
        {/if}
      </div>
      <p class="mt-2 text-xs text-muted-foreground" data-testid="approval-skill-preset-note">
        {t('approvals.skillPresetNote')}
      </p>
    {:else if approval.kind === 'butler_proposal' && butlerProposal !== null}
      <!-- 管家提议卡（D70）：组队 / 建 Bot 的条目可勾选，确认后由系统确定性创建 -->
      {#if butlerProposal.proposalType === 'project'}
        <!-- 建项目组提议（D92 WP8）：负责人可在批准前改选（下拉 = 提议成员）。 -->
        <div
          class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1"
          data-testid="approval-butler-project"
        >
          <span class="text-muted-foreground">{t('approvals.butlerProjectName')}</span>
          <span data-testid="approval-butler-project-title">{butlerProposal.title}</span>
          {#if butlerProposal.goal.length > 0}
            <span class="text-muted-foreground">{t('approvals.butlerProjectGoal')}</span>
            <span class="break-all">{butlerProposal.goal}</span>
          {/if}
          <span class="text-muted-foreground">{t('approvals.butlerProjectLead')}</span>
          {#if pending}
            <select
              class="h-8 w-full max-w-56 rounded-md border border-input bg-background px-2 text-sm"
              value={projectLeadId}
              onchange={(event) =>
                (projectLeadPick = (event.currentTarget as HTMLSelectElement).value)}
              data-testid="approval-butler-project-lead"
            >
              {#each butlerProposal.memberBotIds as botId (botId)}
                <option value={botId}>{butlerBotName(botId)}</option>
              {/each}
            </select>
          {:else}
            <span data-testid="approval-butler-project-lead"
              >{butlerBotName(projectLeadId ?? '')}</span
            >
          {/if}
          <span class="text-muted-foreground">{t('approvals.butlerProjectMembers')}</span>
          <span
            class="flex flex-wrap gap-x-2 gap-y-0.5"
            data-testid="approval-butler-project-members"
          >
            {#each butlerProposal.memberBotIds as botId (botId)}
              <span>
                {butlerBotName(botId)}{#if botId === projectLeadId}
                  <span class="ml-0.5 text-xs text-amber-600 dark:text-amber-400">
                    {t('common.parenthesized', { text: t('approvals.butlerProjectLead') })}
                  </span>
                {/if}
              </span>
            {/each}
          </span>
          {#if butlerProposal.reason.length > 0}
            <span class="text-muted-foreground">{t('approvals.reason')}</span>
            <span class="break-all">{butlerProposal.reason}</span>
          {/if}
        </div>
      {:else}
        {#if butlerProposal.note.length > 0}
          <p class="mb-2 text-xs text-muted-foreground">{butlerProposal.note}</p>
        {/if}
        <ul class="grid gap-1.5" data-testid="approval-butler-bots">
          {#each butlerProposal.bots as bot, index (index)}
            <li>
              <label
                class="flex cursor-pointer items-start gap-2 rounded-md border bg-background/60 p-2"
                data-testid={`approval-butler-bot-${index}`}
              >
                <input
                  type="checkbox"
                  class="mt-0.5"
                  checked={!butlerDropped.includes(index)}
                  onchange={() => toggleButlerItem(index)}
                  data-testid={`approval-butler-bot-check-${index}`}
                />
                <span class="grid min-w-0 gap-0.5">
                  <span class="font-medium">{bot.name}</span>
                  {#if bot.bio.length > 0}<span class="text-xs">{bot.bio}</span>{/if}
                  <span class="text-xs text-muted-foreground"
                    >{t('common.labelValue', {
                      label: t('approvals.butlerResponsibilities'),
                      value: bot.responsibilities,
                    })}</span
                  >
                  {#if bot.model.length > 0}
                    <!-- D88：提议里指定的模型（与 Bot 详情下拉同源的显示名；不可用时标出） -->
                    <span
                      class="text-xs text-muted-foreground"
                      data-testid={`approval-butler-bot-model-${index}`}
                      >{t('approvals.butlerModel', { model: proposedModelLabel(bot.model) })}</span
                    >
                  {/if}
                  {#if bot.reason.length > 0}
                    <span class="text-xs text-muted-foreground"
                      >{t('common.labelValue', {
                        label: t('approvals.reason'),
                        value: bot.reason,
                      })}</span
                    >
                  {/if}
                </span>
              </label>
              {#if bot.routines.length > 0}
                <!-- D80 例行事项：确认后建到这个 Bot 的私聊里，可单独勾掉 -->
                <ul class="mt-1 ml-6 grid gap-1" data-testid={`approval-butler-routines-${index}`}>
                  {#each bot.routines as routine, routineIndex (routineIndex)}
                    {@const key = `${index}:${routineIndex}`}
                    <li>
                      <label
                        class="flex cursor-pointer items-center gap-2 text-xs {butlerDropped.includes(
                          index,
                        )
                          ? 'opacity-50'
                          : ''}"
                      >
                        <input
                          type="checkbox"
                          checked={routineChecked(index, key)}
                          disabled={!pending || butlerDropped.includes(index)}
                          onchange={() => toggleRoutine(key)}
                          data-testid={`approval-butler-routine-check-${key}`}
                        />
                        <span
                          >{t('approvals.butlerRoutine', {
                            when: routineWhen(routine),
                            title: routine.title,
                          })}</span
                        >
                      </label>
                    </li>
                  {/each}
                </ul>
              {/if}
            </li>
          {/each}
        </ul>
        <p class="mt-2 text-xs text-muted-foreground">{t('approvals.butlerNote')}</p>
      {/if}
    {:else if approval.kind === 'agent_tool' && agentTool !== null}
      <!-- 外部智能体工具权限卡（D72 P3，design 28 §6）：Agent 标识、工具标题、
           类别、路径 / 命令原文；路径类可选「本对话内」（记为访问授权） -->
      <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1" data-testid="approval-agent-tool">
        <span class="text-muted-foreground">{t('approvals.agentToolAgent')}</span>
        <span data-testid="approval-agent-tool-agent">{agentToolAgentName}</span>
        {#if agentTool.kind !== 'config'}
          {#if agentTool.title.length > 0}
            <span class="text-muted-foreground">{t('approvals.agentToolTool')}</span>
            <span class="break-all" data-testid="approval-agent-tool-title">{agentTool.title}</span>
          {/if}
          <span class="text-muted-foreground">{t('approvals.agentToolCategory')}</span>
          <span data-testid="approval-agent-tool-category"
            >{t(`approvals.agentToolCategory.${agentTool.kind}` as MessageKey)}</span
          >
        {/if}
        {#if agentTool.command !== undefined}
          <span class="text-muted-foreground">{t('approvals.command')}</span>
          <code class="break-all whitespace-pre-wrap" data-testid="approval-agent-tool-command"
            >{agentTool.command}</code
          >
          {#if agentTool.cwd.length > 0}
            <span class="text-muted-foreground">{t('approvals.cwd')}</span>
            <code class="break-all"><FilePathButton path={agentTool.cwd} kind="directory" /></code>
          {/if}
        {/if}
        {#if agentTool.locations.length > 0}
          <span class="text-muted-foreground"
            >{agentTool.kind === 'config'
              ? t('approvals.agentToolConfigFiles')
              : t('approvals.agentToolPaths')}</span
          >
          <span class="grid gap-0.5" data-testid="approval-agent-tool-paths">
            {#each agentTool.locations as location, index (index)}
              <code class="break-all"><FilePathButton path={location} /></code>
            {/each}
          </span>
        {/if}
        {#if agentTool.kind === 'config' && agentTool.workdirPath !== undefined}
          <span class="text-muted-foreground">{t('approvals.cwd')}</span>
          <code class="break-all"
            ><FilePathButton path={agentTool.workdirPath} kind="directory" /></code
          >
        {/if}
        {#if agentTool.reason.length > 0}
          <span class="text-muted-foreground">{t('approvals.reason')}</span>
          <span class="break-all">{agentTool.reason}</span>
        {/if}
      </div>
      {#if agentTool.sensitive}
        <p
          class="mt-2 rounded bg-destructive/10 px-2 py-1 text-xs text-destructive"
          data-testid="approval-sensitive-warning"
        >
          {t('approvals.sensitiveWarning')}
        </p>
      {/if}
      {#if agentTool.targetUncertain === true}
        <p
          class="mt-2 rounded bg-destructive/10 px-2 py-1 text-xs text-destructive"
          data-testid="approval-agent-tool-target-uncertain"
        >
          {t('approvals.agentToolTargetUncertain')}
        </p>
      {/if}
      <p
        class="mt-2 rounded bg-amber-500/10 px-2 py-1 text-xs text-amber-800 dark:text-amber-300"
        data-testid="approval-agent-tool-note"
      >
        {agentTool.kind === 'config'
          ? t('approvals.agentToolConfigNote')
          : t('approvals.agentToolRisk')}
      </p>
      {#if agentToolDurations}
        <div class="mt-2 flex flex-wrap items-center gap-2 text-xs" data-testid="approval-duration">
          {#each agentToolDurOptions as option, index (option)}
            <button
              type="button"
              class="rounded-md border px-2 py-1 {duration === option
                ? 'border-amber-500 bg-amber-100 dark:bg-amber-900/50'
                : ''}"
              onclick={() => (duration = option)}
              data-testid={`duration-${option}`}
            >
              {index + 1} · {t(APPROVAL_DURATION_LABEL_KEYS[option])}
            </button>
          {/each}
          <span class="text-muted-foreground">{t('approvals.durationHint')}</span>
        </div>
      {/if}
    {:else if approval.kind === 'mcp_tool' && mcpTool !== null}
      <!-- W5：MCP 工具卡——服务器 / 工具 / 参数摘要 + 风险档（破坏性用警示色）。
           D73：连接应用的工具卡显示账号身份、按 durations 选时长、破坏性档给完整参数。 -->
      <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        {#if appIdentity !== null}
          <span class="text-muted-foreground">{t('approvals.mcpTool')}</span>
          <span class="break-all" data-testid="approval-mcp-tool">
            {t(
              appIdentity.account !== null
                ? 'approvals.appToolOnBehalf'
                : 'approvals.appToolOnBehalfNoAccount',
              { account: appIdentity.account ?? '', app: appIdentity.app, tool: appIdentity.tool },
            )}
          </span>
        {:else}
          <span class="text-muted-foreground">{t('approvals.mcpTool')}</span>
          <span class="break-all" data-testid="approval-mcp-tool"
            >{mcpTool.serverName} · <code>{mcpTool.toolName}</code></span
          >
        {/if}
        {#each mcpTool.recipients ?? [] as recipient, index (index)}
          <!-- W4 精确卡片：收件方完整列出，不随参数摘要截断。 -->
          <span class="text-muted-foreground"
            >{t('approvals.mcpRecipient')} <code class="text-[11px]">{recipient.key}</code></span
          >
          <code
            class="font-semibold break-all whitespace-pre-wrap"
            data-testid="approval-mcp-recipient">{recipient.value}</code
          >
        {/each}
        {#if appArgs !== null && appArgs.text.length > 0}
          <span class="text-muted-foreground"
            >{appArgs.full ? t('approvals.appFullArgs') : t('approvals.mcpArgs')}</span
          >
          <code
            class="break-all whitespace-pre-wrap {appArgs.full ? 'max-h-60 overflow-auto' : ''}"
            data-testid="approval-mcp-args">{appArgs.text}</code
          >
        {/if}
      </div>
      {#if appArgs?.irreversible}
        <p
          class="mt-2 rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-xs font-medium text-destructive"
          data-testid="approval-risk-note"
        >
          {t('approvals.appIrreversible')}
        </p>
      {:else if mcpTool.risk === 'destructive'}
        <p
          class="mt-2 rounded bg-destructive/10 px-2 py-1 text-xs text-destructive"
          data-testid="approval-risk-note"
        >
          {t('approvals.mcpDestructiveRisk')}
        </p>
      {/if}
      {#if fromAppUi}
        <p
          class="mt-2 rounded bg-sky-500/10 px-2 py-1 text-xs text-sky-800 dark:text-sky-300"
          data-testid="approval-app-ui-note"
        >
          {t('approvals.fromAppUi')}
        </p>
      {/if}
      {#if taintedHint}
        <p
          class="mt-2 rounded bg-amber-500/10 px-2 py-1 text-xs text-amber-800 dark:text-amber-300"
          data-testid="approval-tainted-hint"
        >
          {t('approvals.egress.taintedHint')}
        </p>
      {/if}
      {#if mcpChoosesDur}
        <div class="mt-2 flex flex-wrap items-center gap-2 text-xs" data-testid="approval-duration">
          {#each mcpDurations as option, index (option)}
            <button
              type="button"
              class="rounded-md border px-2 py-1 {duration === option
                ? 'border-amber-500 bg-amber-100 dark:bg-amber-900/50'
                : ''}"
              onclick={() => (duration = option)}
              data-testid={`duration-${option}`}
            >
              {index + 1} · {t(APPROVAL_DURATION_LABEL_KEYS[option])}
            </button>
          {/each}
        </div>
      {/if}
    {:else if approval.kind === 'egress' && egress !== null}
      <!-- D73 P2 污点外发确认（design 29 §8.3）：通道 + 外发内容全文（不摘要），只有「允许一次 / 拒绝」 -->
      <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1" data-testid="approval-egress">
        <span class="text-muted-foreground">{t('approvals.egress.channel')}</span>
        <span data-testid="approval-egress-channel"
          >{t(`approvals.egress.channel.${egress.channel}` as MessageKey)}</span
        >
        {#if egress.summary.length > 0}
          <span class="text-muted-foreground">{t('approvals.reason')}</span>
          <span class="break-all">{egress.summary}</span>
        {/if}
        <span class="text-muted-foreground">{t('approvals.egress.target')}</span>
        <code
          class="max-h-60 overflow-auto break-all whitespace-pre-wrap"
          data-testid="approval-egress-target">{egress.target}</code
        >
        {#if egress.taintedSince !== undefined}
          <span class="text-muted-foreground">{t('approvals.egress.since')}</span>
          <span data-testid="approval-egress-since"
            >{new Date(egress.taintedSince).toLocaleString()}</span
          >
        {/if}
      </div>
      <p
        class="mt-2 rounded bg-amber-500/10 px-2 py-1 text-xs text-amber-800 dark:text-amber-300"
        data-testid="approval-egress-note"
      >
        {t('approvals.egress.explain')}
      </p>
      {#if egressChoosesDur}
        <div class="mt-2 flex flex-wrap items-center gap-2 text-xs" data-testid="approval-duration">
          {#each egressDurations as option, index (option)}
            <button
              type="button"
              class="rounded-md border px-2 py-1 {duration === option
                ? 'border-amber-500 bg-amber-100 dark:bg-amber-900/50'
                : ''}"
              onclick={() => (duration = option)}
              data-testid={`duration-${option}`}
            >
              {index + 1} · {t(APPROVAL_DURATION_LABEL_KEYS[option])}
            </button>
          {/each}
        </div>
      {/if}
    {:else if approval.kind === 'git_remote'}
      <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <span class="text-muted-foreground">{t('approvals.gitRemoteOperation')}</span>
        <code data-testid="approval-git-operation">git {gitRemoteOp}</code>
        {#if gitRemoteArgs.length > 0}
          <span class="text-muted-foreground">{t('approvals.gitRemoteArgs')}</span>
          <code class="break-all" data-testid="approval-git-args">{gitRemoteArgs}</code>
        {/if}
        {#if cwd.length > 0}
          <span class="text-muted-foreground">{t('approvals.cwd')}</span>
          <code class="break-all">{cwd}</code>
        {/if}
        {#if reason.length > 0}
          <span class="text-muted-foreground">{t('approvals.reason')}</span>
          <span class="break-all">{reason}</span>
        {/if}
      </div>
      <p
        class="mt-2 rounded bg-destructive/10 px-2 py-1 text-xs text-destructive"
        data-testid="approval-risk-note"
      >
        {t('approvals.gitRemoteRisk')}
      </p>
      {#if gitRemoteChoosesDur}
        <div class="mt-2 flex flex-wrap items-center gap-2 text-xs" data-testid="approval-duration">
          {#each gitRemoteDurations as option, index (option)}
            <button
              type="button"
              class="rounded-md border px-2 py-1 {duration === option
                ? 'border-amber-500 bg-amber-100 dark:bg-amber-900/50'
                : ''}"
              onclick={() => (duration = option)}
              data-testid={`duration-${option}`}
            >
              {index + 1} · {t(APPROVAL_DURATION_LABEL_KEYS[option])}
            </button>
          {/each}
        </div>
      {/if}
      {#if taintedHint}
        <p
          class="mt-2 rounded bg-amber-500/10 px-2 py-1 text-xs text-amber-800 dark:text-amber-300"
          data-testid="approval-tainted-hint"
        >
          {t('approvals.egress.taintedHint')}
        </p>
      {/if}
    {:else if approval.kind === 'computer_control'}
      <!-- D105 计算机操控卡：目标应用 + 首个动作摘要（敏感文本不进卡面），三档时长默认
           「本对话内」；正文摘要取 describe 的 payload（app / summary）。 -->
      <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <span class="text-muted-foreground">{t('approvals.computerControlApp')}</span>
        <code class="break-all" data-testid="approval-computer-app">
          {computerControl?.app || approval.payload['app'] || '-'}
        </code>
        <span class="text-muted-foreground">{t('approvals.computerControlAction')}</span>
        <span class="break-all" data-testid="approval-computer-action">
          {computerControl?.summary || approval.payload['summary'] || '-'}
        </span>
      </div>
      <p
        class="mt-2 rounded bg-destructive/10 px-2 py-1 text-xs text-destructive"
        data-testid="approval-computer-risk"
      >
        {t('approvals.computerControlRisk')}
      </p>
      {#if computerChoosesDur}
        <div class="mt-2 flex flex-wrap items-center gap-2 text-xs" data-testid="approval-duration">
          {#each computerDurations as option, index (option)}
            <button
              type="button"
              class="rounded-md border px-2 py-1 {duration === option
                ? 'border-amber-500 bg-amber-100 dark:bg-amber-900/50'
                : ''}"
              onclick={() => (duration = option)}
              data-testid={`duration-${option}`}
            >
              {index + 1} · {t(APPROVAL_DURATION_LABEL_KEYS[option])}
            </button>
          {/each}
        </div>
      {/if}
    {:else if approval.kind === 'worktree_apply' && worktreeApply !== null}
      <!-- D140-4：把隔离目录的改动三方合并回工作目录（冲突时保留隔离目录） -->
      <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1" data-testid="approval-worktree-apply">
        <span class="text-muted-foreground">{t('approvals.worktreeApplyWorktree')}</span>
        <code class="break-all" data-testid="approval-worktree-path"
          ><FilePathButton path={worktreeApply.worktreePath} kind="directory" /></code
        >
        <span class="text-muted-foreground">{t('approvals.worktreeApplyTarget')}</span>
        <code class="break-all" data-testid="approval-worktree-workdir"
          ><FilePathButton path={worktreeApply.workdirPath} kind="directory" /></code
        >
        <span class="text-muted-foreground">{t('approvals.worktreeApplyFiles')}</span>
        <span data-testid="approval-worktree-stats"
          >{t('approvals.worktreeApplyStats', {
            insertions: worktreeApply.insertions,
            deletions: worktreeApply.deletions,
            count: worktreeApply.fileCount,
          })}</span
        >
      </div>
      {#if worktreeApply.files.length > 0}
        <ul
          class="mt-2 max-h-40 list-inside list-disc overflow-auto rounded bg-muted/50 px-2 py-1 font-mono text-xs"
          data-testid="approval-worktree-files"
        >
          {#each worktreeApply.files as file (file)}
            <li class="truncate">
              <FilePathButton path={joinDisplayPath(worktreeApply.worktreePath, file)}
                >{file}</FilePathButton
              >
            </li>
          {/each}
          {#if worktreeApply.fileCount > worktreeApply.files.length}
            <li class="text-muted-foreground">
              {t('task.run.changesMore', {
                count: worktreeApply.fileCount - worktreeApply.files.length,
              })}
            </li>
          {/if}
        </ul>
      {/if}
      <p
        class="mt-2 rounded bg-amber-500/10 px-2 py-1 text-xs text-amber-800 dark:text-amber-300"
        data-testid="approval-worktree-hint"
      >
        {t('approvals.worktreeApplyHint')}
      </p>
    {:else if approval.kind === 'ssh_exec' && sshExec !== null}
      <!-- D152 ssh_exec（design 65 §9.1）：Bot / 主机 / 跳板链 / 完整命令 / reason。
           命令按纯文本渲染（不解析 Markdown、不做终端转义）；超长只截前缀并标注。
           不展示指纹、密钥或 hostUpdatedAt（后者只用于 core 决策后复检）。 -->
      <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1" data-testid="approval-ssh">
        {#if approval.botId !== null}
          <span class="text-muted-foreground">{t('approvals.botPrefix')}</span>
          <span data-testid="approval-ssh-bot">{sshBotName || approval.botId}</span>
        {/if}
        <span class="text-muted-foreground">{t('ssh.approval.host')}</span>
        <span class="break-all" data-testid="approval-ssh-host">
          <span class="font-medium">{sshExec.hostLabel}</span>
          <code class="ml-1.5 text-xs">{sshApprovalAddress(sshExec)}</code>
        </span>
        {#if sshExec.chain.length > 0}
          <span class="text-muted-foreground">{t('ssh.approval.chain')}</span>
          <span class="grid gap-0.5" data-testid="approval-ssh-chain">
            {#each sshExec.chain as hop, index (index)}
              <code class="text-xs break-all">
                {index + 1}. {hop.label} · {sshApprovalAddress(hop)}
              </code>
            {/each}
          </span>
        {/if}
        {#if sshExec.cwd !== undefined}
          <span class="text-muted-foreground">{t('approvals.cwd')}</span>
          <code class="break-all" data-testid="approval-ssh-cwd"
            ><FilePathButton path={sshExec.cwd} kind="remote" /></code
          >
        {/if}
        <span class="text-muted-foreground">{t('ssh.approval.reason')}</span>
        <span class="break-all" data-testid="approval-ssh-reason">{sshExec.reason}</span>
      </div>
      <p class="mt-2 text-xs font-medium text-muted-foreground">{t('ssh.approval.command')}</p>
      <!-- 纯文本：`<pre>` 只负责保留换行与滚动，不做任何解释 / 执行。 -->
      <pre
        class="mt-0.5 max-h-60 overflow-auto rounded bg-muted p-2 font-mono text-xs break-all whitespace-pre-wrap"
        data-testid="approval-ssh-command">{sshCommand?.text ?? sshExec.command}</pre>
      {#if sshCommand?.truncated === true}
        <p class="mt-1 text-xs text-muted-foreground" data-testid="approval-ssh-command-truncated">
          {t('ssh.approval.commandTruncated', {
            shown: sshCommand.shownChars,
            total: sshCommand.totalChars,
          })}
        </p>
      {/if}
      {#if sshTainted}
        <p
          class="mt-2 rounded bg-amber-500/10 px-2 py-1 text-xs text-amber-800 dark:text-amber-300"
          data-testid="approval-ssh-tainted"
        >
          {t('ssh.approval.tainted')}
        </p>
      {/if}
      <p
        class="mt-2 rounded bg-destructive/10 px-2 py-1 text-xs text-destructive"
        data-testid="approval-ssh-risk"
      >
        {t('ssh.approval.risk')}
      </p>
      {#if sshChoosesDur}
        <div class="mt-2 flex flex-wrap items-center gap-2 text-xs" data-testid="approval-duration">
          {#each sshDurations as option, index (option)}
            <button
              type="button"
              class="rounded-md border px-2 py-1 {duration === option
                ? 'border-amber-500 bg-amber-100 dark:bg-amber-900/50'
                : ''}"
              onclick={() => (duration = option)}
              data-testid={`duration-${option}`}
            >
              {index + 1} · {t(sshApprovalDurationLabelKey(option))}
            </button>
          {/each}
          <span class="text-muted-foreground">{t('approvals.durationHint')}</span>
        </div>
        {#if duration === 'bot'}
          <!-- bot 档 = 该 Bot 在任何对话里对这条精确命令都不再询问：高风险 -->
          <p
            class="mt-1 rounded bg-destructive/10 px-2 py-1 text-xs text-destructive"
            data-testid="approval-ssh-bot-risk"
          >
            {t('ssh.approval.durations.botRisk')}
          </p>
        {/if}
      {/if}
    {:else if approval.kind === 'ssh_sftp' && sshSftp !== null}
      <!-- D152 Phase 5B ssh_sftp（design 65 §9.1 / §15 P1）：Bot / 主机 / 跳板链 /
           操作方向 / 远端与本地路径 / 大小 / reason。路径按纯文本渲染，不解析；
           不展示指纹、密钥或 hostUpdatedAt。 -->
      <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1" data-testid="approval-ssh-sftp">
        {#if approval.botId !== null}
          <span class="text-muted-foreground">{t('approvals.botPrefix')}</span>
          <span data-testid="approval-ssh-sftp-bot">{sshBotName || approval.botId}</span>
        {/if}
        <span class="text-muted-foreground">{t('ssh.approval.host')}</span>
        <span class="break-all" data-testid="approval-ssh-sftp-host">
          <span class="font-medium">{sshSftp.hostLabel}</span>
          <code class="ml-1.5 text-xs">{sshApprovalAddress(sshSftp)}</code>
        </span>
        {#if sshSftp.chain.length > 0}
          <span class="text-muted-foreground">{t('ssh.approval.chain')}</span>
          <span class="grid gap-0.5" data-testid="approval-ssh-sftp-chain">
            {#each sshSftp.chain as hop, index (index)}
              <code class="text-xs break-all">
                {index + 1}. {hop.label} · {sshApprovalAddress(hop)}
              </code>
            {/each}
          </span>
        {/if}
        <span class="text-muted-foreground">{t('ssh.approval.operation')}</span>
        <span data-testid="approval-ssh-sftp-operation">
          {t(sshSftpOperationLabelKey(sshSftp.operation))}
        </span>
        <span class="text-muted-foreground">{t('ssh.approval.remotePath')}</span>
        <code class="break-all" data-testid="approval-ssh-sftp-remote-path"
          ><FilePathButton path={sshSftp.remotePath} kind="remote" /></code
        >
        {#if sshSftp.operation === 'write'}
          <span class="text-muted-foreground">{t('ssh.approval.overwrite')}</span>
          <span data-testid="approval-ssh-sftp-overwrite">
            {t(sshSftpOverwriteLabelKey(sshSftp.overwrite))}
          </span>
        {/if}
        {#if sshSftp.localPath !== undefined}
          <span class="text-muted-foreground">{t('ssh.approval.localPath')}</span>
          <code class="break-all" data-testid="approval-ssh-sftp-local-path"
            ><FilePathButton path={sshSftp.localPath} /></code
          >
        {/if}
        {#if sshSftpSize.length > 0}
          <span class="text-muted-foreground">{t('ssh.approval.size')}</span>
          <span data-testid="approval-ssh-sftp-size">{sshSftpSize}</span>
        {/if}
        <span class="text-muted-foreground">{t('ssh.approval.reason')}</span>
        <span class="break-all" data-testid="approval-ssh-sftp-reason">{sshSftp.reason}</span>
      </div>
      {#if sshTainted}
        <p
          class="mt-2 rounded bg-amber-500/10 px-2 py-1 text-xs text-amber-800 dark:text-amber-300"
          data-testid="approval-ssh-sftp-tainted"
        >
          {t('ssh.approval.tainted')}
        </p>
      {/if}
      <p
        class="mt-2 rounded bg-destructive/10 px-2 py-1 text-xs text-destructive"
        data-testid="approval-ssh-sftp-risk"
      >
        {t('ssh.approval.sftpRisk')}
      </p>
      {#if sshSftp.operation === 'write' && sshSftp.overwrite}
        <p
          class="mt-1 rounded bg-destructive/10 px-2 py-1 text-xs text-destructive"
          data-testid="approval-ssh-sftp-overwrite-risk"
        >
          {t('ssh.approval.sftpOverwriteRisk')}
        </p>
      {/if}
      {#if sshChoosesDur}
        <div class="mt-2 flex flex-wrap items-center gap-2 text-xs" data-testid="approval-duration">
          {#each sshDurations as option, index (option)}
            <button
              type="button"
              class="rounded-md border px-2 py-1 {duration === option
                ? 'border-amber-500 bg-amber-100 dark:bg-amber-900/50'
                : ''}"
              onclick={() => (duration = option)}
              data-testid={`duration-${option}`}
            >
              {index + 1} · {t(sshApprovalDurationLabelKey(option))}
            </button>
          {/each}
          <span class="text-muted-foreground">{t('approvals.durationHint')}</span>
        </div>
        {#if duration === 'bot'}
          <p
            class="mt-1 rounded bg-destructive/10 px-2 py-1 text-xs text-destructive"
            data-testid="approval-ssh-sftp-bot-risk"
          >
            {t('ssh.approval.durations.botRisk')}
          </p>
        {/if}
      {/if}
    {:else if approval.kind === 'ssh_sftp'}
      <!-- payload 契约漂移 / 旧卡：不退回通用卡片，避免让人误以为是本机文件操作。 -->
      <p
        class="rounded bg-amber-500/10 px-2 py-1 text-xs text-amber-800 dark:text-amber-300"
        data-testid="approval-ssh-sftp-pending"
      >
        {t('ssh.approval.sftpPending')}
      </p>
    {:else if approval.kind === 'profile_change' && profileChange !== null}
      <!-- Profile 修改建议：缺省改自己；分组负责人 / 管家代成员提议时展示目标成员。 -->
      <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1" data-testid="approval-profile-change">
        <span class="text-muted-foreground">{t('approvals.profileChangeTarget')}</span>
        <span class="break-all" data-testid="approval-profile-change-target">
          {#if profileChange.crossBot}
            {profileChange.targetBotName}{#if profileChange.targetBotId !== null && profileChange.targetBotId !== profileChange.targetBotName}
              （{profileChange.targetBotId}）{/if}
          {:else}
            {t('approvals.profileChangeSelf')}
          {/if}
        </span>
        <span class="text-muted-foreground">{t('approvals.profileChangeFields')}</span>
        <ul class="list-inside list-disc" data-testid="approval-profile-change-fields">
          {#each profileChange.changes as change (change.field)}
            <li class="break-all">
              <code>{change.field}</code>：{change.value}
            </li>
          {/each}
        </ul>
        {#if profileChange.reason.length > 0}
          <span class="text-muted-foreground">{t('approvals.profileChangeReason')}</span>
          <span class="break-all">{profileChange.reason}</span>
        {/if}
      </div>
    {:else if approval.kind === 'group_leader_action' && groupLeaderAction !== null}
      <!-- 分组负责人跨成员写操作（建 / 删成员、改工作目录 / 插件）：仅展示载荷摘要，
           批准后由 core 确定性执行。 -->
      <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1" data-testid="approval-group-leader">
        <span class="text-muted-foreground">{t('approvals.groupLeaderAction')}</span>
        <span class="break-all" data-testid="approval-group-leader-summary">
          {groupLeaderAction.summary}
        </span>
        {#if groupLeaderAction.targetBotName.length > 0}
          <span class="text-muted-foreground">{t('approvals.groupLeaderTarget')}</span>
          <span class="break-all" data-testid="approval-group-leader-target">
            {groupLeaderAction.targetBotName}{#if groupLeaderAction.targetBotId !== null}
              （{groupLeaderAction.targetBotId}）{/if}
          </span>
        {/if}
      </div>
      {#if groupLeaderAction.details.length > 0}
        <ul
          class="mt-2 max-h-40 list-inside list-disc overflow-auto rounded bg-muted/50 px-2 py-1 text-xs"
          data-testid="approval-group-leader-details"
        >
          {#each groupLeaderAction.details as line (line)}
            <li class="break-all">{line}</li>
          {/each}
        </ul>
      {/if}
    {:else}
      <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <span class="text-muted-foreground">{t('approvals.command')}</span>
        <code class="break-all whitespace-pre-wrap" data-testid="approval-command">{command}</code>
        {#if cwd.length > 0}
          <span class="text-muted-foreground">{t('approvals.cwd')}</span>
          <code class="break-all">{cwd}</code>
        {/if}
        {#if reason.length > 0}
          <span class="text-muted-foreground">{t('approvals.reason')}</span>
          <span class="break-all">{reason}</span>
        {/if}
      </div>
      {#if approval.kind === 'unsandboxed'}
        <p
          class="mt-2 rounded bg-destructive/10 px-2 py-1 text-xs text-destructive"
          data-testid="approval-risk-note"
        >
          {t('approvals.unsandboxedRisk')}
        </p>
      {/if}
      {#if taintedHint}
        <p
          class="mt-2 rounded bg-amber-500/10 px-2 py-1 text-xs text-amber-800 dark:text-amber-300"
          data-testid="approval-tainted-hint"
        >
          {t('approvals.egress.taintedHint')}
        </p>
      {/if}
    {/if}

    {#if mailSend !== null}
      <div class="mt-2 space-y-1 text-sm" data-testid="approval-mail-send">
        <p><span class="text-muted-foreground">From</span> {mailSend.from}</p>
        <p data-testid="approval-mail-to">
          <span class="text-muted-foreground">To</span>
          {mailSend.to.join(', ')}
        </p>
        {#if mailSend.cc.length > 0}
          <p data-testid="approval-mail-cc">
            <span class="text-muted-foreground">Cc</span>
            {mailSend.cc.join(', ')}
          </p>
        {/if}
        {#if mailSend.bcc.length > 0}
          <p data-testid="approval-mail-bcc">
            <span class="text-muted-foreground">Bcc</span>
            {mailSend.bcc.join(', ')}
          </p>
        {/if}
        <p data-testid="approval-mail-subject">{mailSend.subject}</p>
        <pre
          class="max-h-48 overflow-auto rounded bg-muted p-2 text-xs whitespace-pre-wrap"
          data-testid="approval-mail-body">{mailSend.text}</pre>
        {#if mailSend.tainted}
          <p class="text-xs text-amber-700 dark:text-amber-400">
            {t('approvals.egress.taintedHint')}
          </p>
        {/if}
      </div>
    {/if}

    {#if canAddAllowlist && allowlistOpen}
      <div
        class="mt-3 space-y-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-2"
        data-testid="approval-allowlist-editor"
      >
        <p class="text-xs text-muted-foreground">{t('allowlist.addFromCardHint')}</p>
        {#if allowlistSuggestionBlocked !== null && allowlistPattern.trim().length === 0}
          <p
            class="text-xs text-amber-700 dark:text-amber-400"
            data-testid="approval-allowlist-refused"
          >
            {t('allowlist.addFromCardRefused', { reason: allowlistSuggestionBlocked })}
          </p>
        {/if}
        <Input
          class="font-mono text-sm"
          bind:value={allowlistPattern}
          placeholder={t('allowlist.addPlaceholder')}
          data-testid="approval-allowlist-pattern"
        />
        {#if allowlistPatternProblem !== null}
          <p class="text-xs text-destructive" data-testid="approval-allowlist-problem">
            {allowlistPatternProblem}
          </p>
        {/if}
        <p class="text-xs text-amber-700 dark:text-amber-400">{t('allowlist.addWarning')}</p>
        <div class="flex items-center gap-2">
          <Button
            size="sm"
            onclick={() => void addAllowlistAndApprove()}
            disabled={approvalOffline ||
              allowlistBusy ||
              allowlistPattern.trim().length === 0 ||
              allowlistPatternProblem !== null}
            data-testid="approval-allowlist-confirm">{t('allowlist.addAndApprove')}</Button
          >
          <Button
            size="sm"
            variant="ghost"
            onclick={cancelAllowlist}
            disabled={allowlistBusy}
            data-testid="approval-allowlist-cancel">{t('allowlist.addFromCardCancel')}</Button
          >
        </div>
      </div>
    {:else}
      <div class="mt-3 flex flex-wrap items-center gap-2">
        <!-- T8 离线只读：团队来源断线 → 决定按钮置灰（permissions.approvalSourceOffline）。 -->
        <Button
          size="sm"
          onclick={approve}
          disabled={approvalOffline ||
            (approval.kind === 'butler_proposal' &&
              butlerProposal !== null &&
              butlerProposal.proposalType !== 'project' &&
              butlerKept.length === 0)}
          data-testid="approval-approve"
          >{approval.kind === 'butler_proposal'
            ? t('approvals.butlerConfirm')
            : approval.kind === 'worktree_apply'
              ? t('approvals.worktreeApplyApprove')
              : approval.kind === 'egress'
                ? egressChoosesDur
                  ? t('approvals.approve')
                  : t('approvals.egress.allowOnce')
                : t('approvals.approve')}</Button
        >
        <Button
          size="sm"
          variant="outline"
          onclick={deny}
          disabled={approvalOffline}
          data-testid="approval-deny">{t('approvals.deny')}</Button
        >
        {#if canAddAllowlist}
          <Button
            size="sm"
            variant="outline"
            onclick={openAllowlist}
            data-testid="approval-allowlist-open">{t('allowlist.addFromCard')}</Button
          >
        {/if}
      </div>
    {/if}
  </div>
{/if}
