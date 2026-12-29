<script lang="ts">
  /**
   * 个人资料 → KepCup Connect：手机验证码登录（已有账号直接登录；首次使用的手机号
   * 由 Connect 后端自动创建账号后登录）。仅桌面端点渲染（父组件按 ENDPOINT_KIND
   * 与 platform.connectAccount 可用性决定是否显示入口）。
   *
   * 所有网络请求与令牌都由主进程代持（CSP 不放宽 connect-src），这里只经
   * `platform.connectAccount.*` 拿到安全的展示信息。
   */
  import { onDestroy, onMount } from 'svelte';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import {
    getConnectAccountApi,
    parseConnectAccountError,
    type ConnectAccountStatus,
    type ConnectAccountUser,
  } from '$lib/features/connect-account/platform-connect-account';
  import { isValidE164Phone, normalizePhoneInput } from '$lib/features/connect-account/phone';
  import { connectIm } from '$lib/features/connect-im/connect-im.svelte';

  const api = getConnectAccountApi();

  let loading = $state(true);
  let loadError = $state<string | null>(null);
  let status = $state<ConnectAccountStatus | null>(null);

  let phone = $state('');
  let phoneError = $state<string | null>(null);
  let requestId = $state<string | null>(null);
  let code = $state('');
  let codeError = $state<string | null>(null);

  let sending = $state(false);
  let loggingIn = $state(false);
  let loggingOut = $state(false);
  let resendRemaining = $state(0);
  let countdownTimer: ReturnType<typeof setInterval> | null = null;

  const account = $derived(
    status !== null && status.authenticated ? (status.user as ConnectAccountUser) : null,
  );

  onDestroy(stopCountdown);

  onMount(() => {
    void loadStatus();
  });

  function stopCountdown(): void {
    if (countdownTimer !== null) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  }

  function startCountdown(seconds: number): void {
    stopCountdown();
    const initial = Number.isFinite(seconds) ? Math.max(0, Math.ceil(seconds)) : 0;
    resendRemaining = initial;
    if (initial <= 0) return;
    countdownTimer = setInterval(() => {
      resendRemaining = Math.max(0, resendRemaining - 1);
      if (resendRemaining <= 0) stopCountdown();
    }, 1000);
  }

  /** 错误码 → 本地化文案；未覆盖的 code 透出主进程 / 服务端 message。 */
  function errorMessage(error: unknown): string {
    const info = parseConnectAccountError(error);
    switch (info.code) {
      case 'INVALID_CODE':
        return t('settings.profileConnectErrorInvalidCode');
      case 'CODE_EXPIRED':
        return t('settings.profileConnectErrorCodeExpired');
      case 'TOO_MANY_ATTEMPTS':
        return t('settings.profileConnectErrorTooManyAttempts');
      case 'ACCOUNT_SUSPENDED':
        return t('settings.profileConnectErrorAccountSuspended');
      case 'SMS_RESEND_TOO_SOON':
        return info.retryAfterSec !== null
          ? t('settings.profileConnectErrorResendTooSoon', { seconds: info.retryAfterSec })
          : t('settings.profileConnectErrorRateLimited');
      case 'SMS_RATE_LIMITED':
        return t('settings.profileConnectErrorRateLimited');
      default:
        return info.message !== '' ? info.message : t('common.actionFailed');
    }
  }

  async function loadStatus(): Promise<void> {
    loading = true;
    loadError = null;
    if (api === null) {
      status = { authenticated: false, user: null };
      loading = false;
      return;
    }
    try {
      status = await api.status();
    } catch (error) {
      loadError = errorMessage(error);
      status = null;
    } finally {
      loading = false;
    }
  }

  function validatePhone(): string | null {
    const normalized = normalizePhoneInput(phone);
    if (!isValidE164Phone(normalized)) {
      phoneError = t('settings.profileConnectPhoneInvalid');
      return null;
    }
    phoneError = null;
    phone = normalized;
    return normalized;
  }

  async function sendCode(): Promise<void> {
    if (api === null || sending || resendRemaining > 0) return;
    const normalized = validatePhone();
    if (normalized === null) return;
    sending = true;
    try {
      const result = await api.sendCode({ phone: normalized });
      requestId = result.requestId;
      startCountdown(result.resendAfterSec);
      toast.success(t('settings.profileConnectCodeSent'));
    } catch (error) {
      const info = parseConnectAccountError(error);
      if (info.retryAfterSec !== null) startCountdown(info.retryAfterSec);
      toast.error(errorMessage(error));
    } finally {
      sending = false;
    }
  }

  async function login(): Promise<void> {
    if (api === null || loggingIn) return;
    const normalized = validatePhone();
    if (normalized === null) return;
    const trimmedCode = code.trim();
    if (!/^[0-9]{6}$/.test(trimmedCode)) {
      codeError = t('settings.profileConnectCodeInvalid');
      return;
    }
    codeError = null;
    loggingIn = true;
    try {
      const result = await api.login({
        phone: normalized,
        code: trimmedCode,
        ...(requestId !== null ? { requestId } : {}),
      });
      status = { authenticated: true, user: result.user };
      requestId = null;
      code = '';
      stopCountdown();
      resendRemaining = 0;
      // 登录后让常驻的 Connect 状态（左栏混排 / 聊天页）切到新账号。
      void connectIm.restart();
      toast.success(
        result.isNewUser
          ? t('settings.profileConnectNewUser')
          : t('settings.profileConnectLoggedIn'),
      );
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      loggingIn = false;
    }
  }

  async function logout(): Promise<void> {
    if (api === null || loggingOut) return;
    loggingOut = true;
    try {
      await api.logout();
      status = { authenticated: false, user: null };
      void connectIm.restart();
      phone = '';
      code = '';
      requestId = null;
      phoneError = null;
      codeError = null;
      stopCountdown();
      resendRemaining = 0;
      toast.success(t('settings.profileConnectLoggedOut'));
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      loggingOut = false;
    }
  }
</script>

<div class="space-y-4" data-testid="profile-connect">
  {#if loading}
    <p class="text-sm text-muted-foreground" data-testid="profile-connect-loading">
      {t('common.loading')}
    </p>
  {:else if loadError !== null && status === null}
    <div class="space-y-2 rounded-md border p-3" data-testid="profile-connect-load-error">
      <p class="text-sm text-destructive">{loadError}</p>
      <Button
        size="sm"
        variant="outline"
        onclick={() => void loadStatus()}
        data-testid="profile-connect-retry"
      >
        {t('settings.profileConnectRetry')}
      </Button>
    </div>
  {:else if account !== null}
    <div class="space-y-3 rounded-md border p-3" data-testid="profile-connect-account">
      <p class="text-xs text-muted-foreground">{t('settings.profileConnectAccountTitle')}</p>
      <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-sm">
        <span class="text-muted-foreground">{t('settings.profileConnectDisplayName')}</span>
        <span class="min-w-0 break-words" data-testid="profile-connect-display-name">
          {account.displayName}
        </span>
        {#if account.phoneMasked !== null}
          <span class="text-muted-foreground">{t('settings.profileConnectPhone')}</span>
          <span class="min-w-0 break-words" data-testid="profile-connect-phone-masked">
            {account.phoneMasked}
          </span>
        {/if}
        <span class="text-muted-foreground">{t('settings.profileConnectUserId')}</span>
        <span
          class="min-w-0 font-mono text-xs break-all text-muted-foreground"
          data-testid="profile-connect-user-id"
        >
          {account.userId}
        </span>
      </div>
      <Button
        size="sm"
        variant="outline"
        disabled={loggingOut}
        onclick={() => void logout()}
        data-testid="profile-connect-logout"
      >
        {loggingOut ? t('settings.profileConnectLoggingOut') : t('settings.profileConnectLogout')}
      </Button>
    </div>
  {:else}
    <p class="text-xs text-muted-foreground">{t('settings.profileConnectHint')}</p>
    <form
      class="space-y-3"
      onsubmit={(event) => {
        event.preventDefault();
        void login();
      }}
      data-testid="profile-connect-login-form"
    >
      <div class="space-y-1.5">
        <label class="text-xs font-medium" for="profile-connect-phone">
          {t('settings.profileConnectPhoneLabel')}
        </label>
        <input
          id="profile-connect-phone"
          class="h-9 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:border-ring"
          type="tel"
          autocomplete="tel"
          spellcheck="false"
          placeholder={t('settings.profileConnectPhonePlaceholder')}
          bind:value={phone}
          oninput={() => {
            if (phoneError !== null) phoneError = null;
          }}
          data-testid="profile-connect-phone"
        />
        {#if phoneError !== null}
          <p class="text-xs text-destructive" data-testid="profile-connect-phone-error">
            {phoneError}
          </p>
        {/if}
      </div>
      <div class="space-y-1.5">
        <label class="text-xs font-medium" for="profile-connect-code">
          {t('settings.profileConnectCodeLabel')}
        </label>
        <div class="flex items-start gap-2">
          <input
            id="profile-connect-code"
            class="h-9 min-w-0 flex-1 rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:border-ring"
            type="text"
            inputmode="numeric"
            autocomplete="one-time-code"
            maxlength="6"
            placeholder={t('settings.profileConnectCodePlaceholder')}
            bind:value={code}
            oninput={() => {
              if (codeError !== null) codeError = null;
            }}
            data-testid="profile-connect-code"
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            class="h-9 shrink-0"
            disabled={sending || resendRemaining > 0}
            onclick={() => void sendCode()}
            data-testid="profile-connect-send-code"
          >
            {sending
              ? t('settings.profileConnectSendingCode')
              : resendRemaining > 0
                ? t('settings.profileConnectResendIn', { seconds: resendRemaining })
                : t('settings.profileConnectSendCode')}
          </Button>
        </div>
        {#if codeError !== null}
          <p class="text-xs text-destructive" data-testid="profile-connect-code-error">
            {codeError}
          </p>
        {/if}
      </div>
      <Button
        type="submit"
        size="sm"
        class="w-full"
        disabled={loggingIn}
        data-testid="profile-connect-submit"
      >
        {loggingIn ? t('settings.profileConnectSubmitting') : t('settings.profileConnectSubmit')}
      </Button>
    </form>
  {/if}
</div>
