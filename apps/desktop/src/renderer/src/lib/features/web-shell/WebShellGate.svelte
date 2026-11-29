<script lang="ts">
  import type { Snippet } from 'svelte';
  import { ModeWatcher } from 'mode-watcher';
  import { t, type MessageKey } from '$lib/i18n';
  import { webGate, type RejectReason } from './gate.svelte';
  import { ENDPOINT_KIND } from './endpoint';
  import { NATIVE_SHELL, NATIVE_SHELL_HOME } from './shell';
  import { bindWebBackNavigation } from './back-navigation.svelte';

  /**
   * web 构建（手机 PWA）的门（D96 WP5，design 46 §3.2）：App 模板整体作为 children
   * 传进来——已连接才渲染正常 App UI；未配对 / 配对中 / 桌面离线等状态渲染本组件
   * 的状态页（纯遥控器：不做任何本地缓存式浏览）。
   *
   * Electron 端点恒走 connected 分支，children 原样渲染，其余模板不进 DOM、
   * 副作用不执行——桌面路径零行为变化。
   */
  let { children }: { children?: Snippet } = $props();

  const view = $derived(ENDPOINT_KIND === 'remote' ? webGate.view : 'connected');

  /**
   * 断开回首页(D122):首页是 WebView history 第 0 项,go 直达、不产生新栈项——
   * 压栈导航(location.href)会让 Android 返回键退回客户端页、撤销断开(审查修复)。
   * shellBack(已校验为本地源)只在 history 不可用(length ≤ 1)时兜底;伪造参数
   * 的场景退化 history.back(),不导去非本地页。
   */
  function disconnectToHome(): void {
    if (ENDPOINT_KIND !== 'remote' || !NATIVE_SHELL) return;
    if (history.length > 1) {
      history.go(-(history.length - 1));
      return;
    }
    if (NATIVE_SHELL_HOME !== null) {
      window.location.href = NATIVE_SHELL_HOME;
      return;
    }
    history.back();
  }

  // 横滑返回（popstate → 关最上层）：只在 web 端点接管，见 back-navigation.svelte.ts。
  $effect(() => {
    if (ENDPOINT_KIND !== 'remote') return;
    return bindWebBackNavigation();
  });

  const REJECT_KEYS: Record<RejectReason, MessageKey> = {
    expired: 'web.rejected.expired',
    declined: 'web.rejected.declined',
    bad_code: 'web.rejected.bad_code',
    busy: 'web.rejected.busy',
    error: 'web.rejected.error',
  };
  const rejectKey = $derived(REJECT_KEYS[webGate.rejectReason]);

  // --- 账号密码登录（D102 修订）：headless 直连模式的门。表单状态是纯局部 UI
  // 态（不进 gate store 的响应式面），提交走 webGate.login。
  let loginUser = $state('');
  let loginPass = $state('');

  const LOGIN_ERROR_KEYS = {
    invalid: 'web.login.invalid',
    ratelimited: 'web.login.ratelimited',
    error: 'web.login.error',
  } as const;
  const loginErrorKey = $derived(
    webGate.loginError !== null ? LOGIN_ERROR_KEYS[webGate.loginError] : null,
  );

  function submitLogin(): void {
    if (loginUser.trim().length === 0 || loginPass.length === 0) return;
    void webGate.login(loginUser.trim(), loginPass);
  }

  // --- 团队端点改密（T5）：管理员重置过密码，登录门先进改密视图。
  let changeCurrent = $state('');
  let changeNext = $state('');
  let changeConfirm = $state('');

  const CHANGE_ERROR_KEYS = {
    invalid: 'web.changePassword.invalid',
    weak: 'web.changePassword.weak',
    ratelimited: 'web.changePassword.ratelimited',
    error: 'web.changePassword.error',
  } as const;
  const changeErrorKey = $derived(
    webGate.changePasswordError !== null ? CHANGE_ERROR_KEYS[webGate.changePasswordError] : null,
  );
  const changeMismatch = $derived(
    changeNext.length > 0 && changeConfirm.length > 0 && changeNext !== changeConfirm,
  );
  const changeReady = $derived(
    changeCurrent.length > 0 &&
      changeNext.length >= 8 &&
      changeNext === changeConfirm &&
      !webGate.changePasswordPending,
  );

  function submitPasswordChange(): void {
    if (!changeReady) return;
    void webGate.submitPasswordChange(changeCurrent, changeNext);
  }

  // --- 页内扫码（D96 配对体验）：系统相机扫完一关浏览器地址就找不回来（微信内置
  // 浏览器尤甚），页内扫码让配对链接全程不离开本页。iOS Safari 没有 BarcodeDetector，
  // 直接用 jsQR 全平台一条路径；getUserMedia 需 HTTPS（PWA 部署域满足）。
  // jsQR 走动态 import（审查建议）：桌面 Electron 端点永不进本分支，静态 import
  // 会把这份 web 专属体积塞进桌面 renderer 包。
  let scanning = $state(false);
  let scanError = $state<'denied' | 'busy' | 'failed' | 'bad-code' | null>(null);
  let videoEl = $state<HTMLVideoElement | null>(null);
  let stream: MediaStream | null = null;
  let rafId = 0;
  let lastDecodeAt = 0;

  async function startScan(): Promise<void> {
    // 重入守卫（审查修复）：getUserMedia 带权限弹窗、耗时数百 ms，期间按钮仍可
    // 点——双击会发起两次调用，后一次覆盖 stream 引用，前一条流的 track 永不
    // stop（取消扫码后相机指示灯还亮着）。
    if (scanning || stream !== null) return;
    scanError = null;
    if (navigator.mediaDevices?.getUserMedia === undefined) {
      scanError = 'failed';
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false,
      });
    } catch (error) {
      // NotReadableError / TrackStartError：相机被其他应用占用，与权限无关——
      // 提示用户关掉占用的应用，而不是让他去翻浏览器权限（审查修复）。
      const name = (error as { name?: string } | null)?.name ?? '';
      scanError = name === 'NotReadableError' || name === 'TrackStartError' ? 'busy' : 'denied';
      return;
    }
    // 拍屏幕亮二维码的补偿（真机反馈：暗色主题下屏幕很亮，自动曝光把二维码区域
    // 打成一片白）：连续对焦/连续曝光 + 轻微压低曝光。advanced 逐项尽量满足，
    // iOS Safari 等不支持的平台整段拒绝——吞掉，基础扫码不受影响。
    try {
      // ImageCapture 风格的非标准键（focusMode / exposureMode /…）：DOM lib 与
      // eslint globals 都没有对应类型名——用 never 断言，避免 no-undef。
      await stream.getVideoTracks()[0]?.applyConstraints({
        advanced: [
          { focusMode: 'continuous' },
          { exposureMode: 'continuous' },
          { exposureCompensation: -1 },
        ],
      } as never);
    } catch {
      // 平台不支持相机微调：忽略。
    }
    scanning = true;
  }

  function stopScan(): void {
    if (rafId !== 0) cancelAnimationFrame(rafId);
    rafId = 0;
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
    if (videoEl !== null) videoEl.srcObject = null;
    scanning = false;
  }

  // video 元素就绪（scanning 为真 + bind:this 到位）后接流并开始解码循环；
  // 清理只停 rAF（停流归 stopScan / 卸载 effect），避免与取消按钮双停竞态。
  $effect(() => {
    if (!scanning || videoEl === null || stream === null) return;
    const video = videoEl;
    video.srcObject = stream;
    void video.play().catch(() => {});
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    // 解码器按需加载（动态 import）：加载完成前的帧直接跳过，不阻塞取流。
    let decode:
      | ((data: Uint8ClampedArray, w: number, h: number, o: object) => { data: string } | null)
      | null = null;
    let disposed = false;
    void import('jsqr')
      .then((mod) => {
        if (!disposed) decode = mod.default;
      })
      .catch(() => {
        if (!disposed) scanError = 'failed';
      });
    const tick = (): void => {
      rafId = requestAnimationFrame(tick);
      if (ctx === null || video.readyState < 2 || decode === null) return;
      const now = performance.now();
      if (now - lastDecodeAt < 150) return; // ~6.7fps 解码：720p 帧较重，扫码足够
      lastDecodeAt = now;
      // 720 而不是 480：屏幕二维码在画面里占比小，降采样会抹掉模块边界。
      const width = 720;
      const height =
        video.videoHeight > 0 ? Math.round((video.videoHeight / video.videoWidth) * width) : 405;
      canvas.width = width;
      canvas.height = height;
      ctx.drawImage(video, 0, 0, width, height);
      // attemptBoth：暗色主题下若二维码以反色（亮模块暗底）出现也能解。
      const code = decode(ctx.getImageData(0, 0, width, height).data, width, height, {
        inversionAttempts: 'attemptBoth',
      });
      if (code === null) return;
      stopScan();
      // 扫到但不是配对链接：回到粘贴页给出错误，不空转继续扫。
      if (!webGate.acceptScannedCode(code.data)) scanError = 'bad-code';
    };
    tick();
    return () => {
      disposed = true;
      if (rafId !== 0) cancelAnimationFrame(rafId);
      rafId = 0;
    };
  });
  // 组件卸载（配对成功进 App / 刷新）必须停流释放摄像头。
  $effect(() => () => stopScan());

  const SCAN_ERROR_KEYS = {
    'bad-code': 'web.scan.badCode',
    denied: 'web.scan.denied',
    busy: 'web.scan.busy',
    failed: 'web.scan.failed',
  } as const;
</script>

{#if view === 'connected'}
  {@render children?.()}
  <!-- 原生壳的常驻断开出口(D122):fixed 悬浮在安全区内,z-50 压过 App 层;
       半透明避免遮挡观感。浏览器路径(NATIVE_SHELL=false)不渲染。 -->
  {#if NATIVE_SHELL && ENDPOINT_KIND === 'remote'}
    <button
      type="button"
      class="fixed top-[max(0.5rem,env(safe-area-inset-top))] right-[max(0.75rem,env(safe-area-inset-right))] z-50 rounded-full border border-border/60 bg-background/70 px-3 py-1.5 text-xs text-muted-foreground backdrop-blur-sm hover:bg-muted"
      title={t('web.shell.disconnectHint')}
      onclick={disconnectToHome}
      data-testid="web-shell-disconnect"
    >
      {t('web.shell.disconnect')}
    </button>
  {/if}
{:else}
  <!-- children（App UI）未渲染，主题监听由门自己带一份。 -->
  <ModeWatcher />
  <div class="flex h-dvh flex-col bg-background text-foreground" data-testid="web-gate">
    <!-- 原生壳在登录 / 改密视图的退出出口（D122 扩展）：这两个视图刻意不渲染
         壳头（品牌区直接长在卡片上），没有这条 fixed 按钮时 iOS 无地址栏、无返回
         键，用户会被困在团队 / 个人版登录页。 -->
    {#if NATIVE_SHELL && ENDPOINT_KIND === 'remote' && view === 'login'}
      <button
        type="button"
        class="fixed top-[max(0.5rem,env(safe-area-inset-top))] right-[max(0.75rem,env(safe-area-inset-right))] z-50 rounded-full border border-border/60 bg-background/70 px-3 py-1.5 text-xs text-muted-foreground backdrop-blur-sm hover:bg-muted"
        title={t('web.shell.disconnectHint')}
        onclick={disconnectToHome}
        data-testid="web-shell-disconnect"
      >
        {t('web.shell.disconnect')}
      </button>
    {/if}
    <!-- 自定义标题栏：远程模式的壳没有原生标题栏（macOS hiddenInset / win-linux hidden），
         窗口拖拽由这条 drag 区域承担。logo + 标题居中，天然避开左上角的 mac 红绿灯与
         右上角的 Windows 原生 caption 三键，三平台无需分别留白；浏览器里
         -webkit-app-region 不生效，退化成普通页头。
         登录视图例外：它是独立认证页（login-card 模板），品牌区（logo + 产品名）
         直接长在卡片上方，壳头会重复——整个隐藏。桌面 Electron 是 desktop 端点
         不进登录视图，原生壳无窗口拖拽需求，无副作用。 -->
    {#if view !== 'login'}
      <header
        class="app-drag relative flex h-12 shrink-0 items-center justify-center gap-2 select-none"
      >
        <img src="/icon.svg" alt="" class="size-6 rounded-md" />
        <span class="text-sm font-medium">{t('web.gate.title')}</span>
        <!-- 原生壳:门状态页的断开出口(D122),右上角避开居中的 logo/标题。 -->
        {#if NATIVE_SHELL && ENDPOINT_KIND === 'remote'}
          <button
            type="button"
            class="absolute top-1/2 right-3 -translate-y-1/2 rounded-full border border-border px-3 py-1 text-xs text-muted-foreground hover:bg-muted"
            title={t('web.shell.disconnectHint')}
            onclick={disconnectToHome}
            data-testid="web-shell-disconnect"
          >
            {t('web.shell.disconnect')}
          </button>
        {/if}
      </header>
    {/if}

    <main class="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 px-6 pb-10">
      {#if scanning}
        <div class="w-full max-w-sm space-y-3 text-center" data-testid="web-gate-scan">
          <h1 class="text-lg font-semibold">{t('web.scan.title')}</h1>
          <div
            class="relative aspect-square w-full overflow-hidden rounded-lg border border-border bg-black"
          >
            <video bind:this={videoEl} class="size-full object-cover" muted autoplay playsinline
            ></video>
          </div>
          <p class="text-xs text-muted-foreground">{t('web.scan.hint')}</p>
          <button
            type="button"
            class="h-10 w-full rounded-md border border-border text-sm hover:bg-muted"
            onclick={stopScan}
            data-testid="web-scan-stop"
          >
            {t('web.scan.stop')}
          </button>
        </div>
      {:else if view === 'login'}
        <!-- login-card 模板（astryx templates?preview=login-card）的 Svelte/Tailwind
             对应实现：品牌区（logo + 产品名）→ 登录卡（居中标题 + 副标题、大号输入、
             通栏主按钮）→ 卡下法务行。模板里「Or continue with」分隔、第三方登录与
             注册入口不渲染——headless 直连只支持账号密码，无第三方登录与自主注册。
             法务行两个链接开新标签（服务条款 / 隐私政策，public/ 静态页）。 -->
        <div class="flex w-full max-w-sm flex-col items-center gap-5" data-testid="web-gate-login">
          <div class="flex flex-col items-center gap-2">
            <img src="/icon.svg" alt="" class="size-9 rounded-xl" />
            <span class="text-xl font-bold">KepCup</span>
          </div>
          <div class="w-full rounded-xl border border-border bg-card p-8">
            <div class="flex flex-col items-center gap-1 text-center">
              <h1 class="text-2xl font-semibold">{t('web.login.title')}</h1>
              <p class="text-sm text-muted-foreground">{t('web.login.body')}</p>
            </div>
            <form
              class="mt-6 space-y-3"
              onsubmit={(event) => {
                event.preventDefault();
                submitLogin();
              }}
            >
              <input
                class="h-11 w-full rounded-lg border border-input bg-transparent px-3 text-sm outline-none placeholder:text-muted-foreground focus-visible:border-ring"
                type="text"
                autocomplete="username"
                spellcheck="false"
                placeholder={t('web.login.user')}
                bind:value={loginUser}
                data-testid="web-login-user"
              />
              <input
                class="h-11 w-full rounded-lg border border-input bg-transparent px-3 text-sm outline-none placeholder:text-muted-foreground focus-visible:border-ring"
                type="password"
                autocomplete="current-password"
                placeholder={t('web.login.password')}
                bind:value={loginPass}
                data-testid="web-login-password"
              />
              {#if loginErrorKey !== null}
                <p class="text-xs text-destructive" data-testid="web-login-error">
                  {t(loginErrorKey)}
                </p>
              {/if}
              <button
                type="submit"
                class="h-11 w-full rounded-lg bg-primary text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                disabled={webGate.loginPending ||
                  loginUser.trim().length === 0 ||
                  loginPass.length === 0}
                data-testid="web-login-submit"
              >
                {webGate.loginPending ? t('web.login.pending') : t('web.login.submit')}
              </button>
            </form>
          </div>
          <p class="text-center text-sm text-muted-foreground">
            {t('web.login.legal.pre')}
            <a
              href="/terms.html"
              target="_blank"
              rel="noopener noreferrer"
              class="text-foreground underline-offset-2 hover:underline"
            >
              {t('web.login.legal.terms')}
            </a>
            {t('web.login.legal.and')}
            <a
              href="/privacy.html"
              target="_blank"
              rel="noopener noreferrer"
              class="text-foreground underline-offset-2 hover:underline"
            >
              {t('web.login.legal.privacy')}
            </a>
            {t('web.login.legal.suffix')}
          </p>
        </div>
      {:else if view === 'change-password'}
        <div class="w-full max-w-sm space-y-4" data-testid="web-gate-change-password">
          <h1 class="text-lg font-semibold">{t('web.changePassword.title')}</h1>
          <p class="text-sm text-muted-foreground">{t('web.changePassword.body')}</p>
          <form
            class="space-y-3"
            onsubmit={(event) => {
              event.preventDefault();
              submitPasswordChange();
            }}
          >
            <label class="grid gap-1.5">
              <span class="text-xs text-muted-foreground">{t('web.changePassword.current')}</span>
              <input
                class="h-10 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:border-ring"
                type="password"
                autocomplete="current-password"
                bind:value={changeCurrent}
                data-testid="web-change-current"
              />
            </label>
            <label class="grid gap-1.5">
              <span class="text-xs text-muted-foreground">{t('web.changePassword.next')}</span>
              <input
                class="h-10 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:border-ring"
                type="password"
                autocomplete="new-password"
                bind:value={changeNext}
                data-testid="web-change-next"
              />
            </label>
            <label class="grid gap-1.5">
              <span class="text-xs text-muted-foreground">{t('web.changePassword.confirm')}</span>
              <input
                class="h-10 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:border-ring"
                type="password"
                autocomplete="new-password"
                bind:value={changeConfirm}
                data-testid="web-change-confirm"
              />
            </label>
            {#if changeMismatch}
              <p class="text-xs text-destructive" data-testid="web-change-mismatch">
                {t('web.changePassword.mismatch')}
              </p>
            {:else if changeErrorKey !== null}
              <p class="text-xs text-destructive" data-testid="web-change-error">
                {t(changeErrorKey)}
              </p>
            {/if}
            <button
              type="submit"
              class="h-10 w-full rounded-md bg-primary text-sm font-medium text-primary-foreground hover:bg-primary/80 disabled:opacity-50"
              disabled={!changeReady}
              data-testid="web-change-submit"
            >
              {webGate.changePasswordPending
                ? t('web.changePassword.pending')
                : t('web.changePassword.submit')}
            </button>
          </form>
        </div>
      {:else if view === 'unpaired'}
        <div class="w-full max-w-sm space-y-4" data-testid="web-gate-unpaired">
          <h1 class="text-lg font-semibold">{t('web.unpaired.title')}</h1>
          <p class="text-sm text-muted-foreground">{t('web.unpaired.body')}</p>
          <input
            class="h-10 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:border-ring"
            type="text"
            placeholder={t('web.unpaired.placeholder')}
            bind:value={webGate.linkInput}
            onkeydown={(event) => {
              if (event.key === 'Enter') webGate.submitLink();
            }}
            data-testid="web-pair-input"
          />
          {#if webGate.inputError !== null}
            <p class="text-xs text-destructive" data-testid="web-pair-invalid">
              {t('web.unpaired.invalid')}
            </p>
          {/if}
          {#if scanError !== null}
            <p class="text-xs text-destructive" data-testid="web-scan-error">
              {t(SCAN_ERROR_KEYS[scanError])}
            </p>
          {/if}
          <button
            type="button"
            class="h-10 w-full rounded-md bg-primary text-sm font-medium text-primary-foreground hover:bg-primary/80"
            onclick={() => webGate.submitLink()}
            data-testid="web-pair-submit"
          >
            {t('web.unpaired.submit')}
          </button>
          <button
            type="button"
            class="h-10 w-full rounded-md border border-border text-sm hover:bg-muted"
            onclick={() => void startScan()}
            data-testid="web-scan-start"
          >
            {t('web.scan.action')}
          </button>
        </div>
      {:else if view === 'enter-name'}
        <div class="w-full max-w-sm space-y-4" data-testid="web-gate-enter-name">
          <h1 class="text-lg font-semibold">{t('web.name.title')}</h1>
          <p class="text-sm text-muted-foreground">
            {t('web.name.body', {
              host: new URL(webGate.pendingLink?.relayUrl ?? 'wss://relay').host,
            })}
          </p>
          <label class="grid gap-1.5">
            <span class="text-xs text-muted-foreground">{t('web.name.label')}</span>
            <!-- spellcheck off：设备名常含机型词，输入法联想无意义。 -->
            <input
              class="h-10 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:border-ring"
              type="text"
              maxlength="60"
              spellcheck="false"
              bind:value={webGate.deviceName}
              data-testid="web-device-name"
            />
          </label>
          <div class="flex gap-2">
            <button
              type="button"
              class="h-10 flex-1 rounded-md border border-border text-sm hover:bg-muted"
              onclick={() => webGate.backToUnpaired()}
            >
              {t('web.name.back')}
            </button>
            <button
              type="button"
              class="h-10 flex-1 rounded-md bg-primary text-sm font-medium text-primary-foreground hover:bg-primary/80"
              onclick={() => webGate.submitDeviceName()}
              data-testid="web-pair-confirm"
            >
              {t('web.name.submit')}
            </button>
          </div>
        </div>
      {:else if view === 'joining' || view === 'awaiting-confirm' || view === 'booting'}
        <div class="w-full max-w-sm space-y-2 text-center" data-testid="web-gate-status">
          <div
            class="mx-auto size-6 animate-spin rounded-full border-2 border-muted-foreground border-t-transparent"
            aria-hidden="true"
          ></div>
          <p class="text-sm text-muted-foreground">
            {view === 'joining'
              ? t('web.joining')
              : view === 'awaiting-confirm'
                ? t('web.awaiting')
                : t('web.booting')}
          </p>
        </div>
      {:else if view === 'rejected'}
        <div class="w-full max-w-sm space-y-3 text-center" data-testid="web-gate-rejected">
          <h1 class="text-lg font-semibold">{t('web.rejected.title')}</h1>
          <p class="text-sm text-muted-foreground">{t(rejectKey)}</p>
          <button
            type="button"
            class="h-10 w-full rounded-md bg-primary text-sm font-medium text-primary-foreground hover:bg-primary/80"
            onclick={() => webGate.resetPairing()}
            data-testid="web-pair-retry"
          >
            {t('web.rejected.retry')}
          </button>
        </div>
      {:else if view === 'failed'}
        <div class="w-full max-w-sm space-y-3 text-center" data-testid="web-gate-failed">
          <h1 class="text-lg font-semibold">{t('web.failed.title')}</h1>
          <p class="text-sm text-muted-foreground">{t('web.failed.body')}</p>
          <button
            type="button"
            class="h-10 w-full rounded-md bg-primary text-sm font-medium text-primary-foreground hover:bg-primary/80"
            onclick={() => webGate.retryConnection()}
            data-testid="web-failed-retry"
          >
            {t('web.retry')}
          </button>
          <button
            type="button"
            class="text-xs text-muted-foreground underline-offset-2 hover:underline"
            onclick={() => webGate.resetPairing()}
          >
            {t('web.rejected.retry')}
          </button>
        </div>
      {:else if view === 'kicked'}
        <div class="w-full max-w-sm space-y-3 text-center" data-testid="web-gate-kicked">
          <h1 class="text-lg font-semibold">{t('web.kicked.title')}</h1>
          <p class="text-sm text-muted-foreground">
            {webGate.kickReason === 'revoked'
              ? t('web.kicked.revoked')
              : t('web.kicked.auth_failed')}
          </p>
          <button
            type="button"
            class="h-10 w-full rounded-md bg-primary text-sm font-medium text-primary-foreground hover:bg-primary/80"
            onclick={() => webGate.resetPairing()}
          >
            {t('web.kicked.action')}
          </button>
        </div>
      {:else if view === 'offline'}
        <div class="w-full max-w-sm space-y-3 text-center" data-testid="web-gate-offline">
          <h1 class="text-lg font-semibold">{t('web.offline.title')}</h1>
          <p class="text-sm text-muted-foreground">{t('web.offline.body')}</p>
          {#if webGate.keyFingerprint !== null && webGate.keyFingerprint !== ''}
            <p class="font-mono text-xs break-all text-muted-foreground">
              {t('web.connected.fingerprint')}: {webGate.keyFingerprint}
            </p>
          {/if}
          <button
            type="button"
            class="h-10 w-full rounded-md border border-border text-sm hover:bg-muted"
            onclick={() => webGate.retryConnection()}
            data-testid="web-offline-retry"
          >
            {t('web.retry')}
          </button>
        </div>
      {:else if view === 'disconnected'}
        <div class="w-full max-w-sm space-y-3 text-center" data-testid="web-gate-disconnected">
          <h1 class="text-lg font-semibold">{t('web.disconnected.title')}</h1>
          <p class="text-sm text-muted-foreground">{t('web.disconnected.body')}</p>
          <button
            type="button"
            class="h-10 w-full rounded-md border border-border text-sm hover:bg-muted"
            onclick={() => webGate.retryConnection()}
            data-testid="web-disconnected-retry"
          >
            {t('web.retry')}
          </button>
        </div>
      {/if}

      <!-- 安装引导（web-main.ts 捕获 beforeinstallprompt 后 webGate.available 才为真）。 -->
      {#if webGate.installAvailable}
        <div class="w-full max-w-sm space-y-2 rounded-lg border border-border p-3 text-center">
          <p class="text-xs text-muted-foreground">{t('web.install.hint')}</p>
          <button
            type="button"
            class="h-9 w-full rounded-md border border-border text-sm hover:bg-muted"
            onclick={() => void webGate.promptInstall()}
            data-testid="web-install"
          >
            {t('web.install.action')}
          </button>
        </div>
      {/if}
    </main>
  </div>
{/if}
