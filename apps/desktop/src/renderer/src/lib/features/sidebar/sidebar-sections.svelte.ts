import {
  sidebarChangedPayloadSchema,
  sidebarSetBotLeaderOutputSchema,
  type RpcMethodName,
  type SidebarLayout,
} from '@kepcup/shared';
import { toast } from 'svelte-sonner';
import { errorText, t } from '$lib/i18n';
import { core } from '$lib/rpc/client.svelte';
import {
  assignConnectConversation,
  assignConversation,
  clearLegacySidebarSections,
  createSection,
  deleteSection,
  emptySidebarSections,
  hasSidebarState,
  hiddenEntryIds,
  loadSidebarSections,
  moveSectionBefore,
  normalizeSidebarSections,
  renameSection,
  isConversationPinned,
  revealHiddenEntries,
  togglePinned,
  toggleSectionCollapsed,
  unassignConversation,
  UNASSIGNED_SECTION_ID,
  type SidebarSectionsState,
} from './sidebar-sections';

interface SidebarMutation {
  method: RpcMethodName;
  input: Record<string, unknown>;
}

function layoutOf(raw: unknown): SidebarLayout | null {
  const layout = (raw as { layout?: unknown } | null)?.layout;
  if (layout === null || layout === undefined) return null;
  // 统一归一（兼容旧 core / 旧载荷缺 `leaders` 等新字段）：保证 state 字段恒为完整
  // 形状，徽标 / 分组展示不会因只读字段缺失而抛错。
  return normalizeSidebarSections(layout);
}

/**
 * 左栏对话分组（响应式状态必须在 .svelte.ts 中，$state 才会被编译）。
 *
 * 数据存在 main.db（`sidebar.*` RPC），不再写 localStorage：开发版与发行版共享
 * 同一个数据目录，分组不会再按 origin 分成两份。交互仍先本地乐观更新，写入
 * 串行排队；任何一次写入失败就从服务端重读，界面不会停在假状态上。升级时
 * 旧键 `kepcup.sidebar.sections.v1` 读一次、`sidebar.import` 成功后删掉。
 */
export class SidebarSectionsStore {
  state = $state<SidebarSectionsState>(emptySidebarSections());

  #started = false;
  /** 乐观状态的版本号：迟到的写入响应不能盖掉更新的本地状态。 */
  #version = 0;
  /** 在途写入数：有本地乐观写入时忽略服务端广播，避免被旧事件回退一步。 */
  #pending = 0;
  /** 上一次成功发出的 Connect 侧栏同步载荷签名（相同则跳过重复写入）。 */
  #lastConnectSync = '';
  /** 写入串行化：保证服务端按用户操作顺序落库。 */
  #writes: Promise<void> = Promise.resolve();

  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    // 左栏布局的服务端广播（含移出分组 / 删 Bot / 删会话引起的内部清理）：
    // 没有本地写入在途时整体替换为最新完整投影。
    core.onEvent('sidebar.changed', (payload) => {
      if (this.#pending > 0) return;
      const parsed = sidebarChangedPayloadSchema.safeParse(payload);
      if (!parsed.success) return;
      this.#version += 1;
      this.state = normalizeSidebarSections(parsed.data.layout);
    });
    const storage = globalThis.localStorage ?? null;
    const startVersion = this.#version;
    try {
      const initial = layoutOf(await core.call('sidebar.get', {}));
      if (initial === null) return;
      let layout = initial;
      const legacy = loadSidebarSections(storage);
      if (!hasSidebarState(layout) && hasSidebarState(legacy)) {
        // 旧版 localStorage 分组一次性搬进 main.db；导入后删键，之后以库为准。
        const imported = await core.call('sidebar.import', { layout: legacy });
        layout = layoutOf(imported) ?? layout;
        clearLegacySidebarSections(storage);
      } else {
        clearLegacySidebarSections(storage);
      }
      // 启动读期间收到过 sidebar.changed（更新投影）时不回退。
      if (this.#version === startVersion) this.state = layout;
    } catch {
      // 读取失败保持缺省（全部「未指定」）；旧键留着，下次启动再试。
    }
  }

  assign(conversationId: string, sectionId: string): void {
    if (conversationId.length === 0) return;
    const target = sectionId === UNASSIGNED_SECTION_ID ? null : sectionId;
    this.#commit(assignConversation(this.state, conversationId, sectionId), {
      method: 'sidebar.assign',
      input: { conversationId, sectionId: target },
    });
  }

  /** 移回「未指定」且不展开它（后台清理用，不是用户的移动操作）。 */
  unassign(conversationId: string): void {
    if (this.state.assignments[conversationId] === undefined) return;
    this.#commit(unassignConversation(this.state, conversationId), {
      method: 'sidebar.unassign',
      input: { conversationId },
    });
  }

  /** 置顶 / 取消置顶；排序立即生效（只有消息驱动的重排需要去抖）。 */
  togglePin(conversationId: string): void {
    if (conversationId.length === 0) return;
    const pinned = !isConversationPinned(this.state, conversationId);
    this.#commit(togglePinned(this.state, conversationId), {
      method: 'sidebar.pin',
      input: { conversationId, pinned },
    });
  }

  /** 新建分组并把当前对话立刻放进去。名称无效时返回 null。 */
  createAndAssign(name: string, conversationId: string): string | null {
    const created = createSection(this.state, name);
    if (created === null) return null;
    const section = created.state.sections.find((entry) => entry.id === created.id);
    this.#commit(assignConversation(created.state, conversationId, created.id), {
      method: 'sidebar.sections.create',
      input: {
        id: created.id,
        name: section?.name ?? name,
        conversationId,
      },
    });
    return created.id;
  }

  rename(sectionId: string, name: string): void {
    const next = renameSection(this.state, sectionId, name);
    if (next === null) return;
    const section = next.sections.find((entry) => entry.id === sectionId);
    this.#commit(next, {
      method: 'sidebar.sections.rename',
      input: { id: sectionId, name: section?.name ?? name },
    });
  }

  remove(sectionId: string): void {
    this.#commit(deleteSection(this.state, sectionId), {
      method: 'sidebar.sections.delete',
      input: { id: sectionId },
    });
  }

  /**
   * 点击分组标题：按条折叠 / 展开。折叠时传入本次可隐藏的条目 id（`hideIds`）；
   * 已有隐藏条目时那么本次是展开。`presentIds` 为分组内当前实际存在的条目 id：
   * 折叠态按隐藏集合与它的交集判定（陈旧 id 不算折叠，折叠 / 展开时顺手清掉）。
   * `collapsed` 与 `hidden` 一并提交（同置同清）。
   */
  toggle(sectionId: string, hideIds: readonly string[] = [], presentIds?: readonly string[]): void {
    const before = this.state;
    const next = toggleSectionCollapsed(before, sectionId, hideIds, presentIds);
    const beforeHidden = hiddenEntryIds(before, sectionId);
    const afterHidden = hiddenEntryIds(next, sectionId);
    // 无变化（没有可隐藏条目、或陈旧 id 本来就不想保留但没有新隐藏）→ 不写库。
    if (
      beforeHidden.length === afterHidden.length &&
      beforeHidden.every((entryId, index) => entryId === afterHidden[index])
    ) {
      return;
    }
    this.#commit(next, {
      method: 'sidebar.sections.collapse',
      input: {
        id: sectionId,
        collapsed: afterHidden.length > 0,
        hidden: afterHidden,
      },
    });
  }

  /**
   * 把已隐藏的条目从折叠集合中移除（新消息 / 新任务 / 被打开）：立刻在分组里显示。
   * 无变化（集合里没有这些 id）时不发写入。
   */
  reveal(sectionId: string, ids: readonly string[]): void {
    const before = this.state;
    const next = revealHiddenEntries(before, sectionId, ids);
    if (next === before) return;
    this.#commit(next, {
      method: 'sidebar.sections.collapse',
      input: {
        id: sectionId,
        collapsed: hiddenEntryIds(next, sectionId).length > 0,
        hidden: hiddenEntryIds(next, sectionId),
      },
    });
  }

  move(sectionId: string, beforeId: string | null): void {
    const next = moveSectionBefore(this.state, sectionId, beforeId);
    if (
      next.order.length === this.state.order.length &&
      next.order.every((id, index) => id === this.state.order[index])
    ) {
      return;
    }
    this.#commit(next, {
      method: 'sidebar.sections.move',
      input: { id: sectionId, beforeId },
    });
  }

  /**
   * 设置 / 取消 Bot 的分组负责人（`sidebar.setBotLeader`）。负责人挂在 Bot 所在
   * 左栏命名分组上；返回新 layout 与可选被替换的旧负责人 id。成功后就地更新左栏状态。
   * 与其它左栏写入共用串行队列（计入 `#pending`），避免并发写入 / 广播被丢弃；
   * 失败时先从服务端重读再抛出，由调用方提示错误。
   */
  async setBotLeader(
    botId: string,
    enabled: boolean,
  ): Promise<{ layout: SidebarLayout; replacedBotId?: string }> {
    this.#pending += 1;
    const run = this.#writes.then(async () => {
      // 串行队尾即权威：在轮到本次写入时再取版本（入队前取值会让连续两次
      // setBotLeader 共享同一版本，第二次响应因版本已递增被丢弃、状态停在第一次）。
      const version = this.#version;
      try {
        const result = sidebarSetBotLeaderOutputSchema.parse(
          await core.call('sidebar.setBotLeader', { botId, enabled }),
        );
        const layout = normalizeSidebarSections(result.layout);
        if (version === this.#version) {
          this.#version += 1;
          this.state = layout;
        }
        return {
          layout,
          ...(result.replacedBotId !== undefined ? { replacedBotId: result.replacedBotId } : {}),
        };
      } catch (error) {
        await this.reload();
        throw error;
      } finally {
        this.#pending -= 1;
      }
    });
    this.#writes = run.then(
      () => undefined,
      () => undefined,
    );
    return await run;
  }

  /** 把 Connect 会话移进分组（`null` = 移回未指定）；与本地会话共用分组 / 折叠语义。 */
  assignConnect(conversationId: string, sectionId: string | null): void {
    if (conversationId.length === 0) return;
    const target = sectionId ?? UNASSIGNED_SECTION_ID;
    this.#commit(assignConnectConversation(this.state, conversationId, target), {
      method: 'sidebar.connect.assign',
      input: { conversationId, sectionId: sectionId ?? null },
    });
  }

  /** 新建分组并把 Connect 会话立刻放进去（右键「新建分组」就地归类）。 */
  createAndAssignConnect(name: string, conversationId: string): string | null {
    if (conversationId.length === 0) return null;
    const created = createSection(this.state, name);
    if (created === null) return null;
    const section = created.state.sections.find((entry) => entry.id === created.id);
    const next = assignConnectConversation(created.state, conversationId, created.id);
    this.#commitSequence(next, [
      {
        method: 'sidebar.sections.create',
        input: { id: created.id, name: section?.name ?? name },
      },
      {
        method: 'sidebar.connect.assign',
        input: { conversationId, sectionId: created.id },
      },
    ]);
    return created.id;
  }

  /**
   * 同步 Connect 会话的最小展示元数据（`sidebar.connect.sync`）到 main.db 映射表。
   * 与其它写入共用串行队列；相同签名不重复发；失败静默（下次数据变化再试），
   * 不弹 toast——Connect 未登录 / 旧 core 不认识该方法都不应打扰用户。
   */
  syncConnect(items: readonly object[]): void {
    if (items.length === 0) return;
    const signature = JSON.stringify(items);
    if (signature === this.#lastConnectSync) return;
    this.#lastConnectSync = signature;
    this.#pending += 1;
    const version = this.#version;
    this.#writes = this.#writes
      .then(async () => {
        try {
          const layout = layoutOf(await core.call('sidebar.connect.sync', { items }));
          if (layout !== null && version === this.#version) {
            this.#version += 1;
            this.state = layout;
          }
        } catch {
          // 允许下次数据变化重试同一份载荷。
          this.#lastConnectSync = '';
        } finally {
          this.#pending -= 1;
        }
      })
      .catch(() => undefined);
  }

  /** 写入失败后从服务端重读（期间没有更新的本地写入才应用）。 */
  async reload(): Promise<void> {
    const version = this.#version;
    try {
      const layout = layoutOf(await core.call('sidebar.get', {}));
      if (layout !== null && version === this.#version) this.state = layout;
    } catch {
      // 保持现状：下次启动或下一次写入会再对齐。
    }
  }

  #commit(next: SidebarSectionsState, mutation: SidebarMutation): void {
    this.#commitSequence(next, [mutation]);
  }

  #commitSequence(next: SidebarSectionsState, mutations: readonly SidebarMutation[]): void {
    this.state = next;
    const version = ++this.#version;
    this.#pending += 1;
    this.#writes = this.#writes
      .then(async () => {
        try {
          let layout: SidebarLayout | null = null;
          for (const mutation of mutations) {
            const result = layoutOf(await core.call(mutation.method, mutation.input));
            if (result !== null) layout = result;
          }
          if (layout !== null && version === this.#version) this.state = layout;
        } catch (error) {
          const code = (error as { code?: string } | null)?.code;
          toast.error(errorText(code, t('sidebar.sectionSaveFailed')));
          await this.reload();
        } finally {
          this.#pending -= 1;
        }
      })
      .catch(() => undefined);
  }
}

export const sidebarSections = new SidebarSectionsStore();
