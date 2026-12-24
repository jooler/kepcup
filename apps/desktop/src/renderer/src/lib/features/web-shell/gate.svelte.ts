import {
  getWebTransport,
  parsePairingLink,
  type PairingLink,
  type PairingPhase,
  type WebLinkState,
  type WsTransport,
} from '$lib/rpc/ws-transport';
import {
  getAuthedTransport,
  probeServerAuthUntilSettled,
  watchForPasswordServer,
  type AuthedLinkState,
} from '$lib/rpc/authed-transport';
import { ENDPOINT_KIND, defaultDeviceName } from './endpoint';
import { teamContext } from '$lib/features/team/team-context.svelte';

/**
 * WebShellGate 的响应式状态（web 构建 = 手机 PWA 的「门」）：把 WsTransport 的
 * 连接状态（粗）与配对阶段（细）镜像成 runes 状态，供 Gate 按状态机渲染——
 * 未配对（粘贴配对链接）→ 确认设备名 → 连接中转/配对中 → 等待桌面确认 →
 * 已连接（渲染正常 App UI）/ 被拒 / 被撤销 / 桌面离线 / 断线重连。
 *
 * Electron 路径（ENDPOINT_KIND === 'desktop'）恒 connected 且不订阅任何东西：
 * Gate 在桌面只是把 children 原样渲染出来，零行为变化。
 *
 * 团队端点（T5）：探测 / 登录响应带 `member` 即团队服务器——登录表单（用户名
 * + 密码）沿用既有视图；`mustChangePassword` 时先进改密视图（/api/auth/password），
 * 改成后才放行进 App；团队上下文（teamContext.begin）随识别立即拉起。
 */

export type GateView =
  | 'login'
  | 'change-password'
  | 'unpaired'
  | 'enter-name'
  | 'joining'
  | 'awaiting-confirm'
  | 'booting'
  | 'connected'
  | 'rejected'
  | 'kicked'
  | 'failed'
  | 'offline'
  | 'disconnected';

export type RejectReason = 'expired' | 'declined' | 'bad_code' | 'busy' | 'error';

/** beforeinstallprompt 事件的最小形状（Chromium 安装引导；捕获后由 Gate 出按钮）。 */
interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
}

export type LoginError = 'invalid' | 'ratelimited' | 'error' | null;
/** 改密视图的错误分类：400 = 新密码强度不足；401 = 当前密码不对。 */
export type ChangePasswordError = 'invalid' | 'weak' | 'ratelimited' | 'error' | null;

class WebGateState {
  view = $state<GateView>('unpaired');
  /** D102 修订：服务器认证模型（probing 期间停在 booting 视图）。 */
  authMode = $state<'probing' | 'password' | 'pairing'>('probing');
  loginError = $state<LoginError>(null);
  loginPending = $state(false);
  /** 登出请求进行中（设置卡按钮防重入）。 */
  logoutPending = $state(false);
  /** T5 团队端点：管理员重置过密码，改密完成前不放行进 App。 */
  mustChangePassword = $state(false);
  changePasswordError = $state<ChangePasswordError>(null);
  changePasswordPending = $state(false);
  /** 配对链接输入框内容（也承接 #pair=… 深链的预填）。 */
  linkInput = $state('');
  inputError = $state<string | null>(null);
  /** 已解析待确认的链接（enter-name 步骤展示中转地址用）。 */
  pendingLink = $state<PairingLink | null>(null);
  deviceName = $state(defaultDeviceName());
  rejectReason = $state<RejectReason>('error');
  kickReason = $state<'revoked' | 'auth_failed'>('revoked');
  installAvailable = $state(false);
  /** 已配对设备的密钥指纹（连接页展示，帮助用户核对连到的是哪台桌面）。 */
  keyFingerprint = $state('');

  #transport: WsTransport | null = null;
  #installEvent: InstallPromptEvent | null = null;

  constructor() {
    if (ENDPOINT_KIND !== 'remote') {
      this.view = 'connected';
      return;
    }
    this.view = 'booting';
    void this.#boot();
  }

  /**
   * 认证模型探测 → 配对路径（原构造器逻辑）或账号密码路径。探测持续到有确定
   * 答案（审查 P2：原先两次失败就永久回退配对页，要手动刷新）；30s 仍不可达
   * 才回退配对呈现，并后台重探自愈——一旦确定是密码服务器就刷新页面进正路。
   */
  async #boot(): Promise<void> {
    const probe = await probeServerAuthUntilSettled();
    if (probe === null || probe.mode === 'pairing') {
      this.authMode = 'pairing';
      this.#initPairing();
      if (probe === null) watchForPasswordServer();
      return;
    }
    this.authMode = 'password';
    const transport = getAuthedTransport();
    transport.onLinkState((state) => this.#syncPassword(state));
    if (probe.authenticated) {
      // 团队端点（探测 body 带 member）：团队上下文立即拉起（bootstrap 等连接
      // 建立后自动完成），改密要求优先于进 App。
      if (probe.member !== undefined) {
        // 探测已给出当前成员 id：同步交给团队上下文，dm 对端首帧即可区分
        // 「自己 / 对方」（换账号后也立即覆盖旧 viewer id）。
        teamContext.begin(probe.member.id);
        if (probe.mustChangePassword === true) {
          this.mustChangePassword = true;
          this.view = 'change-password';
          transport.connect();
          return;
        }
      }
      this.view = 'booting';
      transport.connect();
    } else {
      this.view = 'login';
    }
  }

  /** 账号密码模式：会话状态 → Gate 视图。 */
  #syncPassword(state: AuthedLinkState): void {
    if (this.authMode !== 'password') return;
    if (state === 'connected') {
      // 改密要求未完成时不放行（会话本身有效，连接照常建立）。
      if (!this.mustChangePassword) this.view = 'connected';
      return;
    }
    if (state === 'unauthenticated') {
      this.loginError = null;
      this.#clearTeamSession();
      this.view = 'login';
      return;
    }
    // connecting / reconnecting：已登录过会话则等待重连，否则停在登录页。
    if (this.view !== 'login' && this.view !== 'change-password') this.view = 'booting';
  }

  /** 会话失效 / 登出：团队上下文回到休眠（团队面全部消失）。 */
  #clearTeamSession(): void {
    this.mustChangePassword = false;
    this.changePasswordError = null;
    teamContext.reset();
  }

  /** 登录（表单提交）：成功立即拨号，失败按错误码展示。 */
  async login(username: string, password: string): Promise<void> {
    if (this.authMode !== 'password' || this.loginPending) return;
    this.loginPending = true;
    this.loginError = null;
    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      if (response.ok) {
        // 团队端点：登录响应带 member（个人版为 {mode, username}，不带 member）。
        const body = (await response.json().catch(() => null)) as {
          member?: { id: string; displayName: string };
          mustChangePassword?: boolean;
        } | null;
        if (body?.member !== undefined && typeof body.member.id === 'string') {
          // 登录响应已给出当前成员 id：同步交给团队上下文，避免用上一个账号的
          // viewer id 猜 dm 对端（冷启动探测未认证时不会覆盖旧值）。
          teamContext.begin(body.member.id);
          if (body.mustChangePassword === true) {
            // 先改密再进 App：会话 Cookie 已就位，但拨号推迟到改密成功后。
            this.mustChangePassword = true;
            this.view = 'change-password';
            return;
          }
        }
        this.view = 'booting';
        getAuthedTransport().connectNow();
        return;
      }
      this.loginError = response.status === 429 ? 'ratelimited' : 'invalid';
    } catch {
      this.loginError = 'error';
    } finally {
      this.loginPending = false;
    }
  }

  /**
   * 改密（团队端点 mustChangePassword）：POST /api/auth/password。成功后服务端
   * 已换发新会话 Cookie（旧 token 全部失效），立即重新拨号进正常路径；401 =
   * 当前密码不对，400 = 新密码强度不足。
   */
  async submitPasswordChange(currentPassword: string, newPassword: string): Promise<boolean> {
    if (this.authMode !== 'password' || this.changePasswordPending) return false;
    this.changePasswordPending = true;
    this.changePasswordError = null;
    try {
      const response = await fetch('/api/auth/password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      if (response.ok) {
        this.mustChangePassword = false;
        // 服务端已换发新会话 Cookie（改密使旧 token 全部失效）。旧连接若还在
        // （服务端尚未按版本号踢线）直接放行；否则立即重新拨号（跳过退避）。
        const transport = getAuthedTransport();
        if (transport.linkState === 'connected') {
          this.view = 'connected';
        } else {
          this.view = 'booting';
          transport.connectNow();
        }
        return true;
      }
      this.changePasswordError =
        response.status === 401
          ? 'invalid'
          : response.status === 400
            ? 'weak'
            : response.status === 429
              ? 'ratelimited'
              : 'error';
      return false;
    } catch {
      this.changePasswordError = 'error';
      return false;
    } finally {
      this.changePasswordPending = false;
    }
  }

  /**
   * 登出（团队端点）：POST /api/auth/logout 清 Cookie，然后必须由客户端断开当前
   * WS——服务端只清 Cookie、不会失效已建立的会话。断开后回到登录页；会话失效
   * （unauthenticated）的既有路径同款收口，因此控件状态不需要整页重载。
   * 失败返回 false 且不改任何状态（由调用方 toast）。
   */
  async logout(): Promise<boolean> {
    if (this.authMode !== 'password' || this.logoutPending) return false;
    this.logoutPending = true;
    try {
      const response = await fetch('/api/auth/logout', { method: 'POST' });
      if (!response.ok) return false;
      getAuthedTransport().resetSession();
      this.loginError = null;
      this.#clearTeamSession();
      this.view = 'login';
      return true;
    } catch {
      return false;
    } finally {
      this.logoutPending = false;
    }
  }

  #initPairing(): void {
    const transport = getWebTransport();
    this.#transport = transport;
    this.keyFingerprint = transport.keyFingerprint;
    transport.onLinkState((state) => {
      this.#sync(state, transport.pairing);
    });
    transport.onPairing((phase) => {
      this.#sync(transport.linkState, phase);
    });
    this.#sync(transport.linkState, transport.pairing);
    // 带着凭证冷启动：让 transport 自动重连自举（CoreConnection 不负责这件事）。
    if (transport.hasCredentials()) transport.resume();
    this.#captureHashPairLink();
  }

  #sync(link: WebLinkState, pairing: PairingPhase): void {
    if (pairing.kind === 'rejected') {
      this.rejectReason = pairing.reason;
      this.view = 'rejected';
      return;
    }
    if (pairing.kind === 'kicked') {
      this.kickReason = pairing.reason;
      this.view = 'kicked';
      return;
    }
    if (pairing.kind === 'failed') {
      this.view = 'failed';
      return;
    }
    if (pairing.kind === 'joining' || pairing.kind === 'awaiting-confirm') {
      this.view = pairing.kind;
      return;
    }
    if (pairing.kind === 'connecting') {
      // 已发 hello、等桌面 ack：离线信号（中转无 anchor）直接展示离线页，其余停在
      // 「正在连接桌面…」；收到 ack 后转 connected。
      this.view = link === 'offline' ? 'offline' : 'booting';
      return;
    }
    // 连接状态是唯一判据：pairing.kind === 'connected' 在首次配对成功后永久
    // 保持，不能拿它直接判 connected（否则 anchor_offline / reconnecting 时仍
    // 残留主界面，用户只看到功能失灵，离线/断线页永远不可达）。
    if (link === 'connected') {
      this.view = 'connected';
      this.pendingLink = null;
      this.keyFingerprint = this.#transport?.keyFingerprint ?? '';
      return;
    }
    // pairing === 'idle'（或已配对的 connected）：没有进行中的配对流程，看连接状态。
    if (this.pendingLink !== null) {
      this.view = 'enter-name';
      return;
    }
    if (this.#transport?.hasCredentials() === true) {
      this.view =
        link === 'offline' ? 'offline' : link === 'reconnecting' ? 'disconnected' : 'booting';
      return;
    }
    this.view = 'unpaired';
  }

  /** 进 入-name 步骤：解析输入框里的链接（二维码扫描器通常给出整条 URL）。 */
  submitLink(): void {
    if (this.#transport === null) return;
    const link = parsePairingLink(this.linkInput);
    if (link === null) {
      this.inputError = 'invalid';
      return;
    }
    this.inputError = null;
    this.pendingLink = link;
    this.view = 'enter-name';
  }

  /** enter-name → 发起配对（pairing.request 携带确认过的设备名）。 */
  submitDeviceName(): void {
    if (this.#transport === null) return;
    const name = this.deviceName.trim().slice(0, 60) || defaultDeviceName();
    this.deviceName = name;
    // 已在等待确认（用户回去改名再提交）：只更新设备名并重发，不重开配对——
    // 重开会被传输层的同会话防抖忽略，UI 则永远停在「配对中」（审查修复）。
    if (this.#transport.renamePendingPairing(name)) {
      this.pendingLink = null;
      this.view = 'awaiting-confirm';
      history.replaceState(null, '', location.pathname + location.search);
      return;
    }
    if (this.pendingLink === null) return;
    // 防抖（真机反馈：连点产生多张确认卡）：进入配对流程后忽略重复提交；
    // 传输层还有同会话幂等兜底（startPairing）。
    if (this.view === 'joining' || this.view === 'awaiting-confirm') return;
    const link = this.pendingLink;
    this.pendingLink = null;
    this.view = 'joining';
    void this.#transport.startPairing(link, name);
    // 配对开始即清掉深链：刷新页面不再自动回到配对（凭证建立后走重连）。
    history.replaceState(null, '', location.pathname + location.search);
  }

  /**
   * 页内扫码成功的入口（相机与解码循环在 Gate 组件里）：解析二维码文本并直接进
   * 设备名步骤。手机系统相机扫码后一关浏览器地址就找不回来了（尤其微信内置浏览器），
   * 页内扫码让链接全程不离开本页。解析失败返回 false（组件显示错误并继续扫）。
   */
  acceptScannedCode(raw: string): boolean {
    const link = parsePairingLink(raw);
    if (link === null) return false;
    this.linkInput = raw;
    this.inputError = null;
    this.pendingLink = link;
    this.view = 'enter-name';
    return true;
  }

  /** enter-name 返回粘贴步（链接写错了等）。 */
  backToUnpaired(): void {
    this.pendingLink = null;
    this.inputError = null;
    this.view = 'unpaired';
  }

  /** 离线 / 断线页的手动重试。 */
  retryConnection(): void {
    if (this.authMode === 'password') {
      getAuthedTransport().connectNow();
      return;
    }
    this.#transport?.reconnect();
  }

  /** 被撤销 / 认证失败 / 重新配对：清本地凭证回配对态。 */
  resetPairing(): void {
    this.linkInput = '';
    this.inputError = null;
    this.keyFingerprint = '';
    this.#transport?.resetPairing();
  }

  // --- 安装引导（web-main.ts 捕获 beforeinstallprompt 后转交这里）-----------------

  captureInstallPrompt(event: Event): void {
    this.#installEvent = event as InstallPromptEvent;
    this.installAvailable = true;
  }

  async promptInstall(): Promise<void> {
    const event = this.#installEvent;
    if (event === null) return;
    this.#installEvent = null;
    this.installAvailable = false;
    await event.prompt().catch(() => {});
  }

  /** appinstalled（用户完成安装）后收起引导。 */
  markInstalled(): void {
    this.#installEvent = null;
    this.installAvailable = false;
  }

  /** 首次加载若 hash 里带着配对链接（扫码直达），预填并直接进设备名步骤。 */
  #captureHashPairLink(): void {
    if (!location.hash.startsWith('#pair=')) return;
    const link = parsePairingLink(location.hash);
    if (link === null) return;
    this.linkInput = location.hash;
    this.pendingLink = link;
    this.view = 'enter-name';
  }
}

export const webGate = new WebGateState();
