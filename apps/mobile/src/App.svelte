<script lang="ts">
  import {
    buildConnectUrl,
    normalizeTeamServerUrl,
    resolveConnectTarget,
    targetId,
    targetLabel,
    type ConnectTarget,
  } from '$lib/connect';
  import { probeReachable, scanOnce, type ScanFailure } from '$lib/scan';
  import { recentTargets } from '$lib/targets.svelte';
  import type { RecentTarget } from '$lib/target-model';
  import { clearServerCookies, nativeFetch } from '$lib/native-http';
  import {
    changeServerPassword,
    loginServer,
    logoutServer,
    probeAuth,
    probeWebClient,
    type TeamMember,
  } from '$lib/team-auth';

  /**
   * 原生首页(D122 §2.1 / 团队服务器扩展):设备连接(扫码 / 地址 / 最近连接)与
   * 团队服务器原生登录两个入口。团队登录走 CapacitorHttp(原生 URLSession /
   * HttpURLConnection),成功后的会话 Cookie 由原生层写入系统 Cookie 存储并同步
   * 进 WebView——随后整页导航到 `<团队服务器>/?shell=native&shellBack=…`,托管
   * web 客户端探测 whoami 直接进入 App,不再展示登录页。
   */

  // 迷你 i18n:首页只有十几条文案,不值得引入 renderer 的 i18n 基建;跟随系统
  // 语言一次定型(web-main.ts 同款兜底逻辑)。
  const zh = navigator.language.startsWith('zh');
  const t = {
    scan: zh ? '扫码连接' : 'Scan to Connect',
    scanHint: zh
      ? '扫桌面端「连接手机」二维码,或 headless 终端里的二维码'
      : "Scan the desktop's pairing QR or a headless server QR",
    address: zh ? '服务地址' : 'Server Address',
    addressPlaceholder: zh ? '192.168.1.5:8642' : '192.168.1.5:8642',
    connect: zh ? '连接' : 'Connect',
    recent: zh ? '最近连接' : 'Recent',
    empty: zh ? '还没有连接记录' : 'No connections yet',
    badCode: zh ? '不是 KepCup 配对码或服务地址' : 'Not a KepCup pairing code or server URL',
    scanUnsupported: zh
      ? '此环境不支持扫码,请手动输入地址'
      : 'Scanning is unavailable here — enter the address instead',
    scanDenied: zh ? '相机权限被拒绝,请在系统设置里开启' : 'Camera permission denied',
    scanFailed: zh ? '扫码失败,请重试或手动输入地址' : 'Scan failed — retry or enter the address',
    offline: zh
      ? (input: string) => `连不上 ${input}——服务可能没开机,仍要试试吗?`
      : (input: string) => `Cannot reach ${input}. Try anyway?`,
    confirm: zh ? '仍然连接' : 'Connect Anyway',
    cancel: zh ? '取消' : 'Cancel',
    connecting: zh ? '连接中…' : 'Connecting…',
    confirmTarget: zh ? '连接到以下设备/服务?' : 'Connect to this device/server?',
    clearAll: zh ? '清空' : 'Clear',
    footer: zh
      ? '设备连接进入所连设备托管的遥控界面;团队服务器用成员账号登录。'
      : 'Device connections open the host-managed remote UI; team servers sign in with a member account.',
    // --- 团队服务器 ---
    modeDevice: zh ? '设备连接' : 'Device',
    modeTeam: zh ? '团队服务器' : 'Team Server',
    teamTitle: zh ? '登录团队服务器' : 'Sign in to Team Server',
    teamHint: zh
      ? '输入管理员提供的地址,用成员账号登录。登录后直接进入团队工作区。'
      : 'Enter the server address from your admin and sign in with your member account.',
    teamAddress: zh ? '服务器地址' : 'Server Address',
    teamAddressPlaceholder: zh ? 'https://team.example.com' : 'https://team.example.com',
    teamUsername: zh ? '用户名' : 'Username',
    teamUsernamePlaceholder: zh ? '成员用户名' : 'Member username',
    teamPassword: zh ? '密码' : 'Password',
    teamLogin: zh ? '登录' : 'Sign In',
    teamLoggingIn: zh ? '登录中…' : 'Signing in…',
    teamChecking: zh ? '检查中…' : 'Checking…',
    teamScanAddress: zh ? '扫码填入地址' : 'Scan address',
    teamBadAddress: zh ? '请输入合法的服务器地址' : 'Enter a valid server address',
    teamNotTeam: zh
      ? '该地址不是团队服务器(它可能是配对模式的服务端)。'
      : 'This address is not a team server (it may use pairing).',
    teamPersonal: zh
      ? '该地址是个人版密码服务器,不是团队服务器。'
      : 'This address is a personal password server, not a team server.',
    teamInvalid: zh ? '用户名或密码不正确' : 'Incorrect username or password',
    teamRateLimited: zh ? '尝试次数过多,请稍后再试' : 'Too many attempts — try again later',
    teamUnreachable: zh
      ? (input: string) => `连不上 ${input},请确认服务器已启动、地址与端口正确`
      : (input: string) => `Cannot reach ${input}. Check the server, address and port.`,
    teamAts: zh
      ? 'iOS 已拦截该明文 HTTP 地址:公网请使用 https;局域网地址已放行,请确认地址在私网网段'
      : 'iOS blocked this plaintext HTTP address: use https on public networks; LAN ranges are allowed',
    teamUnknown: zh ? '服务器响应异常,请确认地址是否正确' : 'Unexpected server response — check the address',
    teamWebMissing: zh
      ? '服务器没有托管 web 客户端(启动时用 --web-dir 指向渲染层构建产物)'
      : 'This server does not host the web client (start it with --web-dir pointing at the renderer build)',
    teamExpired: zh ? '登录已过期,请重新输入密码' : 'Session expired — enter your password again',
    teamSessionLost: zh
      ? '登录成功但会话未能保存,请重试'
      : 'Signed in but the session was not saved — please retry',
    teamAlreadyLoggedIn: zh
      ? (name: string) => `该服务器已登录为 ${name}`
      : (name: string) => `Already signed in as ${name}`,
    teamContinue: zh ? '直接进入' : 'Continue',
    teamSwitchAccount: zh ? '切换账号' : 'Switch Account',
    teamLogout: zh ? '退出' : 'Sign Out',
    teamLogoutConfirm: zh ? '退出团队服务器登录?' : 'Sign out of the team server?',
    teamLoggedOut: zh ? '已退出团队服务器登录' : 'Signed out of the team server',
    teamUseDevice: zh ? '改用设备连接' : 'Use device connection',
    teamOpenPersonal: zh ? '进入个人版服务器' : 'Open personal server',
    teamMustChange: zh ? '首次登录需要先修改密码' : 'Change your password before continuing',
    teamChangeTitle: zh ? '修改登录密码' : 'Change Password',
    teamChangeCurrent: zh ? '当前密码' : 'Current password',
    teamChangeNext: zh ? '新密码(至少 8 位)' : 'New password (min 8 characters)',
    teamChangeConfirm: zh ? '确认新密码' : 'Confirm new password',
    teamChangeSubmit: zh ? '保存并进入' : 'Save and Continue',
    teamChangePending: zh ? '保存中…' : 'Saving…',
    teamChangeInvalid: zh ? '当前密码不正确' : 'Current password is incorrect',
    teamChangeWeak: zh ? '新密码强度不足(至少 8 位)' : 'New password is too weak (min 8 characters)',
    teamChangeMismatch: zh ? '两次输入的新密码不一致' : 'New passwords do not match',
    back: zh ? '返回' : 'Back',
  };

  type HomeMode = 'device' | 'team';
  type TeamStage = 'login' | 'change-password';
  type TeamErrorCode =
    | 'bad-address'
    | 'not-team'
    | 'personal'
    | 'invalid'
    | 'rate-limited'
    | 'unreachable'
    | 'unknown'
    | 'session'
    | 'bad-response'
    | 'invalid-current'
    | 'weak'
    | 'mismatch'
    | 'scan'
    | 'web-missing'
    | 'expired';
  interface TeamError {
    code: TeamErrorCode;
    detail?: string;
  }

  let addressInput = $state('');
  let inputError = $state<null | 'bad-code'>(null);
  let scanMessage = $state<string | null>(null);
  let connecting = $state(false);
  let pendingProbe = $state(false);

  let mode = $state<HomeMode>('device');
  let teamStage = $state<TeamStage>('login');
  let teamAddress = $state('');
  let teamUsername = $state('');
  let teamPassword = $state('');
  let teamError = $state<TeamError | null>(null);
  let teamNotice = $state<string | null>(null);
  let teamPending = $state(false);
  let teamExisting = $state<{ url: string; username?: string; member: TeamMember } | null>(null);
  let teamChangeCurrent = $state('');
  let teamChangeNext = $state('');
  let teamChangeConfirm = $state('');
  /** 团队模式扫到的原文：配对码 / 非团队码时，「改用设备连接」带回设备入口。 */
  let teamScanRaw = $state<string | null>(null);

  const SCAN_MESSAGE: Record<Exclude<ScanFailure, 'cancelled'>, string> = {
    unsupported: t.scanUnsupported,
    denied: t.scanDenied,
    failed: t.scanFailed,
  };

  /**
   * 交接导航:先构建 URL 再置位(构建不会抛,但抛错会永久禁用按钮);首页留在
   * history 首项,返回语义由壳与客户端共同保证(D122 §3)。
   */
  function connect(target: ConnectTarget): void {
    const homeUrl = `${window.location.origin}${window.location.pathname}`;
    const url = buildConnectUrl(target, homeUrl);
    connecting = true;
    window.location.href = url;
  }

  /** 记录到最近连接:持久化失败不阻塞导航(下次冷启动只是没有这条记录)。 */
  async function recordTargetQuietly(target: ConnectTarget): Promise<void> {
    try {
      await recentTargets.recordTarget(target);
    } catch {
      // Preferences 写失败(存储满等):忽略。
    }
  }

  /**
   * 首次目标确认(审查修复):壳内 WebView 无地址栏,恶意二维码可把无防备的用户
   * 导去仿冒的登录页。不在最近连接里的目标,连接前展示 host 让用户确认;已知目标
   * (点最近连接/重复扫)不打扰。团队原生登录把密码交给该 host,确认同样必要。
   */
  function confirmNewTarget(target: ConnectTarget): boolean {
    if (recentTargets.list.some((item) => item.id === targetId(target))) return true;
    return window.confirm(`${t.confirmTarget}\n${targetLabel(target)}`);
  }

  function scanErrorMessage(reason: Exclude<ScanFailure, 'cancelled'>): string {
    return SCAN_MESSAGE[reason];
  }

  async function handleScan(): Promise<void> {
    if (connecting) return;
    scanMessage = null;
    inputError = null;
    const result = await scanOnce();
    if (!result.ok) {
      if (result.reason !== 'cancelled') scanMessage = scanErrorMessage(result.reason);
      return;
    }
    const target = resolveConnectTarget(result.text);
    if (target === null) {
      scanMessage = t.badCode;
      return;
    }
    if (target.kind === 'pairing') {
      if (!confirmNewTarget(target)) return;
      await recordTargetQuietly(target);
      connect(target);
      return;
    }
    if (!confirmNewTarget(target)) return;
    await recordTargetQuietly(target);
    connect(target);
  }

  async function handleManual(): Promise<void> {
    if (connecting) return;
    scanMessage = null;
    inputError = null;
    const target = resolveConnectTarget(addressInput);
    if (target === null) {
      inputError = 'bad-code';
      return;
    }
    if (!confirmNewTarget(target)) return;
    await recordTargetQuietly(target);
    if (target.kind === 'server') {
      pendingProbe = true;
      const reachable = await probeReachable(target.url);
      pendingProbe = false;
      if (!reachable) {
        // 不通给一次明确确认:服务可能没开机,防手滑连错地址(仍然允许连)。
        if (!window.confirm(t.offline(target.url))) return;
      }
    }
    connect(target);
  }

  // --- 团队服务器原生登录 -------------------------------------------------

  function openTeamMode(prefill?: { url?: string; username?: string }): void {
    if (connecting) return;
    mode = 'team';
    teamStage = 'login';
    teamError = null;
    teamNotice = null;
    teamExisting = null;
    teamScanRaw = null;
    if (prefill?.url !== undefined) teamAddress = prefill.url;
    if (prefill?.username !== undefined) teamUsername = prefill.username;
  }

  function switchToDeviceMode(): void {
    mode = 'device';
    if (teamScanRaw !== null) {
      addressInput = teamScanRaw;
      teamScanRaw = null;
      return;
    }
    if (teamAddress.trim().length > 0) addressInput = teamAddress;
  }

  function teamErrorMessage(error: TeamError): string {
    switch (error.code) {
      case 'bad-address':
        return t.teamBadAddress;
      case 'not-team':
        return t.teamNotTeam;
      case 'personal':
        return t.teamPersonal;
      case 'invalid':
        return t.teamInvalid;
      case 'rate-limited':
        return t.teamRateLimited;
      case 'unreachable':
        return /app transport security|nsurlerrorapptransportsecurity/i.test(error.detail ?? '')
          ? t.teamAts
          : t.teamUnreachable(
              teamAddress.trim().length > 0 ? teamAddress.trim() : t.teamAddress,
            );
      case 'unknown':
      case 'bad-response':
        return error.detail !== undefined && error.detail.length > 0
          ? `${t.teamUnknown}(${error.detail})`
          : t.teamUnknown;
      case 'session':
        return t.teamSessionLost;
      case 'invalid-current':
        return t.teamChangeInvalid;
      case 'weak':
        return t.teamChangeWeak;
      case 'mismatch':
        return t.teamChangeMismatch;
      case 'scan':
        return error.detail !== undefined && error.detail.length > 0 ? error.detail : t.scanFailed;
      case 'web-missing':
        return t.teamWebMissing;
      case 'expired':
        return t.teamExpired;
    }
  }

  async function handleTeamScan(): Promise<void> {
    if (teamPending || connecting) return;
    teamNotice = null;
    teamScanRaw = null;
    const result = await scanOnce();
    if (!result.ok) {
      if (result.reason !== 'cancelled') {
        teamError = { code: 'scan', detail: scanErrorMessage(result.reason) };
      }
      return;
    }
    const target = resolveConnectTarget(result.text);
    if (target === null) {
      teamError = { code: 'bad-address' };
      return;
    }
    if (target.kind !== 'server') {
      teamScanRaw = result.text;
      teamError = { code: 'not-team' };
      return;
    }
    teamAddress = target.url;
    teamError = null;
  }

  async function finishTeamLogin(url: string, username: string | undefined): Promise<void> {
    const web = await probeWebClient(url, nativeFetch);
    if (web === 'missing') {
      teamStage = 'login';
      teamError = { code: 'web-missing' };
      return;
    }
    const target: ConnectTarget = { kind: 'team', url, username };
    await recordTargetQuietly(target);
    connect(target);
  }

  async function enterExistingTeam(): Promise<void> {
    if (teamExisting === null || teamPending) return;
    teamPending = true;
    try {
      await finishTeamLogin(teamExisting.url, teamExisting.username);
    } finally {
      teamPending = false;
    }
  }

  async function handleTeamLogin(): Promise<void> {
    if (teamPending || connecting) return;
    teamError = null;
    teamNotice = null;
    teamExisting = null;
    const url = normalizeTeamServerUrl(teamAddress);
    if (url === null) {
      teamError = { code: 'bad-address' };
      return;
    }
    const username = teamUsername.trim();
    const password = teamPassword;
    if (username.length === 0 || password.length === 0) {
      teamError = { code: 'invalid' };
      return;
    }
    const target: ConnectTarget = { kind: 'team', url };
    if (!confirmNewTarget(target)) return;
    teamPending = true;
    try {
      const probe = await probeAuth(url, nativeFetch);
      if (probe.kind === 'unreachable') {
        teamError = { code: 'unreachable', detail: probe.detail };
        return;
      }
      if (probe.kind === 'pairing') {
        teamError = { code: 'not-team' };
        return;
      }
      if (probe.kind === 'unknown') {
        teamError = { code: 'unknown', detail: probe.detail };
        return;
      }
      if (probe.kind === 'personal') {
        teamError = { code: 'personal' };
        return;
      }
      if (probe.kind === 'team') {
        // 已有有效成员会话：显式让用户选择直接进入还是切换账号，避免拿着
        // 上一个账号的会话却以为刚登录的是新账号。
        teamExisting = { url, member: probe.member };
        return;
      }
      const outcome = await loginServer(url, username, password, nativeFetch);
      if (!outcome.ok) {
        switch (outcome.reason) {
          case 'invalid':
            teamError = { code: 'invalid' };
            break;
          case 'rate-limited':
            teamError = { code: 'rate-limited' };
            break;
          case 'pairing':
            teamError = { code: 'not-team' };
            break;
          case 'unreachable':
            teamError = { code: 'unreachable', detail: outcome.detail };
            break;
          case 'bad-response':
            teamError = { code: 'bad-response', detail: outcome.detail };
            break;
        }
        return;
      }
      if (outcome.kind === 'personal') {
        teamError = { code: 'personal' };
        return;
      }
      if (outcome.mustChangePassword) {
        teamStage = 'change-password';
        teamChangeCurrent = password;
        teamChangeNext = '';
        teamChangeConfirm = '';
        teamPassword = '';
        return;
      }
      const verify = await probeAuth(url, nativeFetch);
      if (verify.kind !== 'team') {
        teamError = { code: 'session' };
        return;
      }
      teamPassword = '';
      await finishTeamLogin(url, username);
    } catch (error) {
      teamError = {
        code: 'unreachable',
        detail: error instanceof Error ? error.message : String(error),
      };
    } finally {
      teamPending = false;
    }
  }

  async function handleTeamChangePassword(): Promise<void> {
    if (teamPending || connecting) return;
    teamError = null;
    const url = normalizeTeamServerUrl(teamAddress);
    if (url === null) {
      teamStage = 'login';
      teamError = { code: 'bad-address' };
      return;
    }
    const next = teamChangeNext;
    if (next.length < 8) {
      teamError = { code: 'weak' };
      return;
    }
    if (next !== teamChangeConfirm) {
      teamError = { code: 'mismatch' };
      return;
    }
    teamPending = true;
    try {
      const outcome = await changeServerPassword(url, teamChangeCurrent, next, nativeFetch);
      if (!outcome.ok) {
        switch (outcome.reason) {
          case 'invalid':
            teamError = { code: 'invalid-current' };
            break;
          case 'weak':
            teamError = { code: 'weak' };
            break;
          case 'rate-limited':
            teamError = { code: 'rate-limited' };
            break;
          case 'unreachable':
            teamError = { code: 'unreachable', detail: outcome.detail };
            break;
          case 'bad-response':
            teamError = { code: 'bad-response', detail: outcome.detail };
            break;
        }
        return;
      }
      const verify = await probeAuth(url, nativeFetch);
      if (verify.kind !== 'team') {
        teamError = { code: 'session' };
        return;
      }
      const username = teamUsername.trim();
      teamChangeCurrent = '';
      teamChangeNext = '';
      teamChangeConfirm = '';
      await finishTeamLogin(url, username.length > 0 ? username : undefined);
    } catch (error) {
      teamError = {
        code: 'unreachable',
        detail: error instanceof Error ? error.message : String(error),
      };
    } finally {
      teamPending = false;
    }
  }

  /** 最近连接里的团队服务器：先静默探活，登录态有效就一键进入，过期回登录表单。 */
  async function resumeTeamTarget(item: RecentTarget): Promise<void> {
    if (teamPending || connecting) return;
    const url = normalizeTeamServerUrl(item.raw);
    if (url === null) {
      await recentTargets.remove(item.id);
      return;
    }
    openTeamMode({ url, username: item.username ?? '' });
    teamPending = true;
    try {
      const probe = await probeAuth(url, nativeFetch);
      if (probe.kind === 'team' && !probe.mustChangePassword) {
        await recordTargetQuietly({
          kind: 'team',
          url,
          username: item.username,
        });
        connect({ kind: 'team', url, username: item.username });
        return;
      }
      if (probe.kind === 'team' && probe.mustChangePassword) {
        teamStage = 'change-password';
        teamChangeCurrent = '';
        teamChangeNext = '';
        teamChangeConfirm = '';
        teamNotice = t.teamMustChange;
        return;
      }
      switch (probe.kind) {
        case 'unauthenticated':
          teamNotice = t.teamExpired;
          break;
        case 'personal':
          teamError = { code: 'personal' };
          break;
        case 'pairing':
          teamError = { code: 'not-team' };
          break;
        case 'unknown':
          teamError = { code: 'unknown', detail: probe.detail };
          break;
        case 'unreachable':
          teamError = { code: 'unreachable', detail: probe.detail };
          break;
      }
    } finally {
      teamPending = false;
    }
  }

  async function handleTeamLogout(item: RecentTarget): Promise<void> {
    if (teamPending || connecting) return;
    if (!window.confirm(t.teamLogoutConfirm)) return;
    teamPending = true;
    try {
      await logoutServer(item.raw, nativeFetch);
      await clearServerCookies(item.raw);
      teamNotice = t.teamLoggedOut;
      teamError = null;
      teamExisting = null;
      if (teamAddress.trim().length > 0 && normalizeTeamServerUrl(teamAddress) === normalizeTeamServerUrl(item.raw)) {
        teamPassword = '';
        teamStage = 'login';
      }
    } finally {
      teamPending = false;
    }
  }

  async function switchTeamAccount(): Promise<void> {
    if (teamExisting === null || teamPending) return;
    const url = teamExisting.url;
    teamPending = true;
    try {
      await logoutServer(url, nativeFetch);
      await clearServerCookies(url);
      teamExisting = null;
      teamPassword = '';
      teamStage = 'login';
      teamNotice = t.teamLoggedOut;
      teamError = null;
    } finally {
      teamPending = false;
    }
  }

  async function handleRecent(item: RecentTarget): Promise<void> {
    if (connecting) return;
    scanMessage = null;
    inputError = null;
    if (item.kind === 'team') {
      await resumeTeamTarget(item);
      return;
    }
    // raw 已在 init 逐项校验为 string,resolveConnectTarget 不会抛;null = 数据被篡改
    // 成了可解析但失效的形态:移除坏条目,不给入口。
    const target = resolveConnectTarget(item.raw);
    if (target === null) {
      await recentTargets.remove(item.id);
      return;
    }
    await recordTargetQuietly(target);
    connect(target);
  }

  function recentKindLabel(item: RecentTarget): string {
    if (item.kind === 'team') {
      return item.username !== undefined && item.username.length > 0
        ? `${t.modeTeam} · ${item.username}`
        : t.modeTeam;
    }
    return item.kind === 'pairing' ? (zh ? '配对' : 'Pairing') : zh ? '服务' : 'Server';
  }
</script>

<div
  class="flex h-full flex-col items-center overflow-y-auto px-6 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))]"
>
  <!-- iPad / 横屏：内容按表单列宽居中（max-w-2xl），不再整屏拉宽；手机竖屏宽度小于该值，行为不变。 -->
  <div class="flex w-full max-w-2xl flex-1 shrink-0 flex-col gap-6">
  <header class="flex items-center justify-between pt-2">
    <h1 class="text-xl font-semibold tracking-tight">KepCup</h1>
    <span class="text-xs text-zinc-400">{__KEPCUP_MOBILE_VERSION__}</span>
  </header>

  <div class="grid grid-cols-2 gap-1 rounded-xl bg-zinc-100 p-1 dark:bg-zinc-900">
    <button
      type="button"
      class="h-9 rounded-lg text-sm font-medium transition-colors {mode === 'device'
        ? 'bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-zinc-100'
        : 'text-zinc-500'}"
      onclick={() => (mode = 'device')}
      disabled={connecting || teamPending}
      data-testid="home-mode-device"
    >
      {t.modeDevice}
    </button>
    <button
      type="button"
      class="h-9 rounded-lg text-sm font-medium transition-colors {mode === 'team'
        ? 'bg-white text-zinc-900 shadow-sm dark:bg-zinc-800 dark:text-zinc-100'
        : 'text-zinc-500'}"
      onclick={() => openTeamMode()}
      disabled={connecting || teamPending}
      data-testid="home-mode-team"
    >
      {t.modeTeam}
    </button>
  </div>

  <main class="flex flex-col gap-8">
    {#if mode === 'device'}
      <section class="flex flex-col items-center gap-3 text-center">
        <button
          type="button"
          class="flex h-16 w-full items-center justify-center gap-2 rounded-2xl bg-blue-600 text-base font-medium text-white shadow-lg shadow-blue-600/25 active:bg-blue-700 disabled:opacity-50"
          onclick={() => void handleScan()}
          disabled={connecting || pendingProbe}
          data-testid="home-scan"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            class="size-6"
            aria-hidden="true"
          >
            <path
              d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2"
            />
            <path d="M3 12h18" />
          </svg>
          {t.scan}
        </button>
        <p class="text-xs text-zinc-400">{t.scanHint}</p>
        {#if scanMessage !== null}
          <p class="text-xs text-red-500" data-testid="home-scan-message">{scanMessage}</p>
        {/if}
      </section>

      <section class="flex flex-col gap-2">
        <h2 class="text-sm font-medium text-zinc-500">{t.address}</h2>
        <form
          class="flex gap-2"
          onsubmit={(event) => {
            event.preventDefault();
            void handleManual();
          }}
        >
          <input
            class="h-11 min-w-0 flex-1 rounded-xl border border-zinc-200 bg-white px-3 text-sm outline-none focus:border-blue-500 dark:border-zinc-800 dark:bg-zinc-900"
            type="text"
            inputmode="url"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            placeholder={t.addressPlaceholder}
            bind:value={addressInput}
            data-testid="home-address"
          />
          <button
            type="submit"
            class="h-11 shrink-0 rounded-xl bg-zinc-900 px-5 text-sm font-medium text-white active:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:active:bg-zinc-300"
            disabled={connecting || pendingProbe || addressInput.trim().length === 0}
            data-testid="home-connect"
          >
            {pendingProbe ? t.connecting : t.connect}
          </button>
        </form>
        {#if inputError !== null}
          <p class="text-xs text-red-500" data-testid="home-address-error">{t.badCode}</p>
        {/if}
      </section>
    {:else}
      <section class="flex flex-col gap-3" data-testid="home-team">
        <div>
          <h2 class="text-sm font-medium text-zinc-500">{t.modeTeam}</h2>
          <p class="mt-1 text-xs leading-relaxed text-zinc-400">{t.teamHint}</p>
        </div>

        {#if teamStage === 'change-password'}
          <form
            class="flex flex-col gap-3 rounded-2xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900"
            onsubmit={(event) => {
              event.preventDefault();
              void handleTeamChangePassword();
            }}
          >
            <h3 class="text-sm font-semibold">{t.teamChangeTitle}</h3>
            <p class="text-xs text-zinc-400">{t.teamMustChange}</p>
            <input
              class="h-11 rounded-xl border border-zinc-200 bg-white px-3 text-sm outline-none focus:border-blue-500 dark:border-zinc-800 dark:bg-zinc-950"
              type="password"
              autocomplete="current-password"
              placeholder={t.teamChangeCurrent}
              bind:value={teamChangeCurrent}
              data-testid="home-team-change-current"
            />
            <input
              class="h-11 rounded-xl border border-zinc-200 bg-white px-3 text-sm outline-none focus:border-blue-500 dark:border-zinc-800 dark:bg-zinc-950"
              type="password"
              autocomplete="new-password"
              placeholder={t.teamChangeNext}
              bind:value={teamChangeNext}
              data-testid="home-team-change-next"
            />
            <input
              class="h-11 rounded-xl border border-zinc-200 bg-white px-3 text-sm outline-none focus:border-blue-500 dark:border-zinc-800 dark:bg-zinc-950"
              type="password"
              autocomplete="new-password"
              placeholder={t.teamChangeConfirm}
              bind:value={teamChangeConfirm}
              data-testid="home-team-change-confirm"
            />
            {#if teamError !== null}
              <p class="text-xs text-red-500" data-testid="home-team-error">
                {teamErrorMessage(teamError)}
              </p>
            {/if}
            <div class="flex gap-2">
              <button
                type="button"
                class="h-11 flex-1 rounded-xl border border-zinc-200 text-sm font-medium active:bg-zinc-50 disabled:opacity-50 dark:border-zinc-800 dark:active:bg-zinc-800"
                onclick={() => {
                  teamStage = 'login';
                  teamError = null;
                }}
                disabled={teamPending}
              >
                {t.back}
              </button>
              <button
                type="submit"
                class="h-11 flex-[2] rounded-xl bg-blue-600 text-sm font-medium text-white active:bg-blue-700 disabled:opacity-50"
                disabled={teamPending || teamChangeCurrent.length === 0 || teamChangeNext.length < 8}
                data-testid="home-team-change-submit"
              >
                {teamPending ? t.teamChangePending : t.teamChangeSubmit}
              </button>
            </div>
          </form>
        {:else}
          <form
            class="flex flex-col gap-3 rounded-2xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900"
            onsubmit={(event) => {
              event.preventDefault();
              void handleTeamLogin();
            }}
          >
            <input
              class="h-11 rounded-xl border border-zinc-200 bg-white px-3 text-sm outline-none focus:border-blue-500 dark:border-zinc-800 dark:bg-zinc-950"
              type="text"
              inputmode="url"
              autocapitalize="off"
              autocorrect="off"
              spellcheck="false"
              placeholder={t.teamAddressPlaceholder}
              bind:value={teamAddress}
              data-testid="home-team-address"
            />
            <input
              class="h-11 rounded-xl border border-zinc-200 bg-white px-3 text-sm outline-none focus:border-blue-500 dark:border-zinc-800 dark:bg-zinc-950"
              type="text"
              autocomplete="username"
              autocapitalize="off"
              autocorrect="off"
              spellcheck="false"
              placeholder={t.teamUsernamePlaceholder}
              bind:value={teamUsername}
              data-testid="home-team-username"
            />
            <input
              class="h-11 rounded-xl border border-zinc-200 bg-white px-3 text-sm outline-none focus:border-blue-500 dark:border-zinc-800 dark:bg-zinc-950"
              type="password"
              autocomplete="current-password"
              placeholder={t.teamPassword}
              bind:value={teamPassword}
              data-testid="home-team-password"
            />
            {#if teamExisting !== null}
              <div class="rounded-xl bg-zinc-50 p-3 text-xs dark:bg-zinc-800/60">
                <p class="font-medium text-zinc-700 dark:text-zinc-200">
                  {t.teamAlreadyLoggedIn(teamExisting.member.displayName)}
                </p>
                <div class="mt-2 flex gap-2">
                  <button
                    type="button"
                    class="h-9 flex-1 rounded-lg bg-zinc-900 text-xs font-medium text-white active:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900"
                    onclick={() => void enterExistingTeam()}
                    disabled={teamPending || connecting}
                    data-testid="home-team-continue"
                  >
                    {t.teamContinue}
                  </button>
                  <button
                    type="button"
                    class="h-9 flex-1 rounded-lg border border-zinc-200 text-xs font-medium active:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:active:bg-zinc-700"
                    onclick={() => void switchTeamAccount()}
                    disabled={teamPending || connecting}
                    data-testid="home-team-switch"
                  >
                    {t.teamSwitchAccount}
                  </button>
                </div>
              </div>
            {/if}
            {#if teamError !== null}
              <p class="text-xs text-red-500" data-testid="home-team-error">
                {teamErrorMessage(teamError)}
              </p>
              {#if teamError.code === 'not-team'}
                <button
                  type="button"
                  class="h-9 rounded-lg border border-zinc-200 text-xs font-medium active:bg-zinc-50 dark:border-zinc-800 dark:active:bg-zinc-800"
                  onclick={switchToDeviceMode}
                  data-testid="home-team-use-device"
                >
                  {t.teamUseDevice}
                </button>
              {:else if teamError.code === 'personal'}
                <button
                  type="button"
                  class="h-9 rounded-lg border border-zinc-200 text-xs font-medium active:bg-zinc-50 dark:border-zinc-800 dark:active:bg-zinc-800"
                  onclick={() => {
                    const url = normalizeTeamServerUrl(teamAddress);
                    if (url !== null) {
                      mode = 'device';
                      addressInput = url;
                      void recordTargetQuietly({ kind: 'server', url });
                      connect({ kind: 'server', url });
                    }
                  }}
                  data-testid="home-team-open-personal"
                >
                  {t.teamOpenPersonal}
                </button>
              {/if}
            {:else if teamNotice !== null}
              <p class="text-xs text-emerald-600 dark:text-emerald-400" data-testid="home-team-notice">
                {teamNotice}
              </p>
            {/if}
            <div class="flex gap-2">
              <button
                type="button"
                class="h-11 flex-1 rounded-xl border border-zinc-200 text-sm font-medium active:bg-zinc-50 disabled:opacity-50 dark:border-zinc-800 dark:active:bg-zinc-800"
                onclick={() => void handleTeamScan()}
                disabled={teamPending || connecting}
                data-testid="home-team-scan"
              >
                {t.teamScanAddress}
              </button>
              <button
                type="submit"
                class="h-11 flex-[2] rounded-xl bg-blue-600 text-sm font-medium text-white active:bg-blue-700 disabled:opacity-50"
                disabled={teamPending ||
                  connecting ||
                  teamAddress.trim().length === 0 ||
                  teamUsername.trim().length === 0 ||
                  teamPassword.length === 0}
                data-testid="home-team-login"
              >
                {teamPending ? t.teamLoggingIn : t.teamLogin}
              </button>
            </div>
          </form>
        {/if}
      </section>
    {/if}

    <section class="flex flex-col gap-2">
      <div class="flex items-center justify-between">
        <h2 class="text-sm font-medium text-zinc-500">{t.recent}</h2>
        {#if recentTargets.list.length > 0}
          <button
            type="button"
            class="text-xs text-zinc-400 hover:text-zinc-600"
            onclick={() => void recentTargets.clear()}
            data-testid="home-recent-clear"
          >
            {t.clearAll}
          </button>
        {/if}
      </div>
      {#if recentTargets.list.length === 0}
        <p
          class="rounded-xl border border-dashed border-zinc-200 p-4 text-center text-xs text-zinc-400 dark:border-zinc-800"
        >
          {t.empty}
        </p>
      {:else}
        <ul class="flex flex-col gap-2">
          {#each recentTargets.list as item (item.id)}
            <li
              class="flex items-center gap-2 rounded-xl border border-zinc-200 bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900"
            >
              <button
                type="button"
                class="min-w-0 flex-1 text-left"
                onclick={() => void handleRecent(item)}
                disabled={teamPending || connecting}
                data-testid={`home-recent-${item.kind}`}
              >
                <span class="block truncate text-sm font-medium">{item.label}</span>
                <span class="block truncate text-xs text-zinc-400">{recentKindLabel(item)}</span>
              </button>
              {#if item.kind === 'team'}
                <button
                  type="button"
                  class="shrink-0 rounded-lg px-2 py-1.5 text-xs text-zinc-400 hover:text-zinc-700 disabled:opacity-50 dark:hover:text-zinc-200"
                  onclick={() => void handleTeamLogout(item)}
                  disabled={teamPending || connecting}
                  data-testid={`home-recent-team-logout-${item.id}`}
                >
                  {t.teamLogout}
                </button>
              {/if}
              <button
                type="button"
                class="shrink-0 rounded-lg p-1.5 text-zinc-400 hover:text-red-500"
                aria-label="remove"
                onclick={() => void recentTargets.remove(item.id)}
                disabled={connecting}
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  class="size-4"
                  aria-hidden="true"
                >
                  <path d="M18 6 6 18M6 6l12 12" />
                </svg>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  </main>

  <footer class="mt-auto pt-4">
    <p class="text-center text-[11px] leading-relaxed text-zinc-400">{t.footer}</p>
  </footer>
  </div>
</div>
