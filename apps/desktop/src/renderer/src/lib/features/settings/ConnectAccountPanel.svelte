<script lang="ts">
  /**
   * 设置 → KepCup Connect → 账户：手机验证码登录（已有账号直接登录；首次使用的手机号
   * 由 Connect 后端自动创建账号后登录），登录后可修改头像、昵称与简介。
   * 仅桌面端点渲染（父组件按 ENDPOINT_KIND 与 platform.connectAccount 可用性决定是否显示入口）。
   *
   * 所有网络请求与令牌都由主进程代持（CSP 不放宽 connect-src），这里只经
   * `platform.connectAccount.*` 拿到安全的展示信息；头像上传前复用桌面端头像裁切组件。
   */
  import { onDestroy, onMount } from 'svelte';
  import { toast } from 'svelte-sonner';
  import { LoaderCircle, Pencil, User } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import AvatarCropper from '$lib/avatars/AvatarCropper.svelte';
  import type { AvatarPayload } from '$lib/avatars/upload-image';
  import {
    connectOAuthProviderLabel,
    getConnectAccountApi,
    parseConnectAccountError,
    type ConnectAccountStatus,
    type ConnectAccountUser,
    type ConnectOAuthProviderInfo,
  } from '$lib/features/connect-account/platform-connect-account';
  import { isValidE164Phone, normalizePhoneInput } from '$lib/features/connect-account/phone';
  import { connectIm } from '$lib/features/connect-im/connect-im.svelte';

  const MAX_DISPLAY_NAME_LENGTH = 60;
  const MAX_BIO_LENGTH = 500;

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
  let oauthProviders = $state<ConnectOAuthProviderInfo[]>([]);
  let oauthLoggingIn = $state(false);
  let oauthPendingProvider = $state<string | null>(null);
  let resendRemaining = $state(0);
  let countdownTimer: ReturnType<typeof setInterval> | null = null;

  // 资料编辑（登录后展示）
  let displayNameDraft = $state('');
  let bioDraft = $state('');
  let profileError = $state<string | null>(null);
  let savingProfile = $state(false);
  let cropFile = $state<File | null>(null);
  let avatarInput: HTMLInputElement | null = $state(null);
  let avatarUploading = $state(false);
  let failedAvatarUrl = $state<string | null>(null);

  const account = $derived(
    status !== null && status.authenticated ? (status.user as ConnectAccountUser) : null,
  );

  /** 仅服务端 enabled=true 的第三方登录方式渲染登录按钮；region_restricted 用服务端字段给出提示。 */
  const oauthEnabledProviders = $derived(oauthProviders.filter((provider) => provider.enabled));
  const oauthRegionRestricted = $derived(
    oauthProviders.filter(
      (provider) => !provider.enabled && provider.reason === 'region_restricted',
    ),
  );
  const oauthRegionRestrictedLabels = $derived(
    oauthRegionRestricted.map((provider) => connectOAuthProviderLabel(provider)).join('、'),
  );

  const hasAvatar = $derived(
    account !== null &&
      account.avatarUrl !== null &&
      account.avatarUrl !== '' &&
      failedAvatarUrl !== account.avatarUrl,
  );

  const profileDirty = $derived(
    account !== null &&
      (displayNameDraft.trim() !== account.displayName || bioDraft.trim() !== (account.bio ?? '')),
  );

  /** 仅在账号身份或服务端已保存资料变化时回填草稿，避免上传头像冲掉未保存的昵称 / 简介草稿。 */
  const accountProfileKey = $derived(
    account === null
      ? null
      : `${account.userId}\u0000${account.displayName}\u0000${account.bio ?? ''}`,
  );
  let syncedProfileKey: string | null = null;
  $effect(() => {
    const key = accountProfileKey;
    if (key === syncedProfileKey) return;
    syncedProfileKey = key;
    if (key === null) {
      displayNameDraft = '';
      bioDraft = '';
      profileError = null;
      cropFile = null;
      return;
    }
    const current = account;
    if (current !== null) {
      displayNameDraft = current.displayName;
      bioDraft = current.bio ?? '';
      profileError = null;
    }
  });

  onDestroy(stopCountdown);

  onMount(() => {
    void loadStatus();
    void loadOAuthProviders();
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
      case 'ACCOUNT_UNAVAILABLE':
        return t('settings.profileConnectErrorAccountUnavailable');
      case 'SMS_RESEND_TOO_SOON':
        return info.retryAfterSec !== null
          ? t('settings.profileConnectErrorResendTooSoon', { seconds: info.retryAfterSec })
          : t('settings.profileConnectErrorRateLimited');
      case 'SMS_RATE_LIMITED':
        return t('settings.profileConnectErrorRateLimited');
      case 'PROVIDER_NOT_AVAILABLE':
        return t('settings.profileConnectErrorProviderUnavailable');
      case 'OAUTH_RATE_LIMITED':
        return info.retryAfterSec !== null
          ? t('settings.profileConnectErrorOAuthRateLimited', { seconds: info.retryAfterSec })
          : t('settings.profileConnectErrorRateLimited');
      case 'OAUTH_EXCHANGE_FAILED':
      case 'OAUTH_ID_TOKEN_INVALID':
        return t('settings.profileConnectErrorOAuthExchangeFailed');
      case 'OAUTH_STATE_MISMATCH':
      case 'INVALID_STATE':
        return t('settings.profileConnectErrorOAuthState');
      case 'OAUTH_TIMEOUT':
        return t('settings.profileConnectErrorOAuthTimeout');
      case 'OAUTH_CANCELLED':
        return t('settings.profileConnectErrorOAuthCancelled');
      case 'OAUTH_PORT_IN_USE':
        return t('settings.profileConnectErrorOAuthPortInUse');
      case 'OAUTH_IN_PROGRESS':
        return t('settings.profileConnectErrorOAuthInProgress');
      case 'INVALID_EXCHANGE_CODE':
      case 'EXCHANGE_CODE_EXPIRED':
      case 'PKCE_VERIFICATION_FAILED':
        return t('settings.profileConnectErrorOAuthExchangeExpired');
      case 'SERVICE_UNAVAILABLE':
        return t('settings.profileConnectErrorServiceUnavailable');
      case 'OAUTH_OPEN_BROWSER_FAILED':
        return t('settings.profileConnectErrorOAuthOpenBrowser');
      case 'OAUTH_BLOCKED_URL':
        return t('settings.profileConnectErrorOAuthBlockedUrl');
      case 'AVATAR_TOO_LARGE':
        return t('settings.profileConnectErrorAvatarTooLarge');
      case 'AVATAR_TYPE_NOT_ALLOWED':
        return t('settings.profileConnectErrorAvatarType');
      case 'UNAUTHORIZED':
        return t('settings.profileConnectErrorUnauthorized');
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
      if (status.authenticated) connectIm.applyAccountProfile(status.user);
    } catch (error) {
      loadError = errorMessage(error);
      status = null;
    } finally {
      loading = false;
    }
  }

  /** 拉取可用的第三方登录方式；失败时静默降级为空列表，不影响手机验证码登录。 */
  async function loadOAuthProviders(): Promise<void> {
    // preload 未热更（旧窗口）时没有 listOAuthProviders：直接跳过，不渲染 OAuth 按钮。
    if (api === null || typeof api.listOAuthProviders !== 'function') {
      oauthProviders = [];
      return;
    }
    try {
      const result = await api.listOAuthProviders();
      oauthProviders = result.providers;
    } catch {
      oauthProviders = [];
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
    if (api === null || loggingIn || oauthLoggingIn) return;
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

  async function oauthLogin(provider: ConnectOAuthProviderInfo): Promise<void> {
    if (api === null || typeof api.oauthLogin !== 'function' || oauthLoggingIn || loggingIn) return;
    oauthLoggingIn = true;
    oauthPendingProvider = provider.provider;
    try {
      const result = await api.oauthLogin({ provider: provider.provider });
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
      oauthLoggingIn = false;
      oauthPendingProvider = null;
    }
  }

  async function cancelOAuth(): Promise<void> {
    if (api === null || typeof api.cancelOAuth !== 'function' || !oauthLoggingIn) return;
    try {
      await api.cancelOAuth();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }

  function validateProfile(): { displayName: string; bio: string } | null {
    const displayName = displayNameDraft.trim();
    const nameLength = Array.from(displayName).length;
    if (nameLength < 1 || nameLength > MAX_DISPLAY_NAME_LENGTH) {
      profileError = t('settings.profileConnectDisplayNameInvalid');
      return null;
    }
    const bio = bioDraft.trim();
    if (Array.from(bio).length > MAX_BIO_LENGTH) {
      profileError = t('settings.profileConnectBioTooLong');
      return null;
    }
    profileError = null;
    return { displayName, bio };
  }

  async function saveProfile(): Promise<void> {
    if (api === null || account === null || savingProfile) return;
    const values = validateProfile();
    if (values === null) return;
    savingProfile = true;
    try {
      const user = await api.updateProfile(values);
      status = { authenticated: true, user };
      connectIm.applyAccountProfile(user);
      toast.success(t('settings.profileConnectProfileSaved'));
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      savingProfile = false;
    }
  }

  function pickAvatar(): void {
    if (avatarUploading) return;
    avatarInput?.click();
  }

  function onPickAvatar(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/') && !/\.(png|jpe?g|webp|gif|svg)$/i.test(file.name)) {
      toast.error(t('settings.profileConnectErrorAvatarType'));
      return;
    }
    cropFile = file;
  }

  async function onCropConfirm(payload: AvatarPayload): Promise<void> {
    if (api === null) return;
    avatarUploading = true;
    try {
      const user = await api.uploadAvatar(payload);
      status = { authenticated: true, user };
      connectIm.applyAccountProfile(user);
      cropFile = null;
      toast.success(t('settings.profileConnectAvatarUpdated'));
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      avatarUploading = false;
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
    <div class="space-y-4 rounded-md border p-3" data-testid="profile-connect-account">
      <div class="flex items-center gap-3">
        <div class="group relative size-16 shrink-0" data-testid="profile-connect-avatar">
          <div
            class="flex size-full items-center justify-center overflow-hidden rounded-full border bg-muted text-muted-foreground"
          >
            {#if hasAvatar && account !== null && account.avatarUrl !== null}
              <img
                src={account.avatarUrl}
                alt={account.displayName}
                class="size-full object-cover"
                draggable="false"
                onerror={() => {
                  if (account !== null) failedAvatarUrl = account.avatarUrl;
                }}
                data-testid="profile-connect-avatar-image"
              />
            {:else}
              <User
                class="size-8 shrink-0"
                aria-hidden="true"
                data-testid="profile-connect-avatar-placeholder"
              />
            {/if}
          </div>
          <!-- 悬停 / 键盘聚焦 / 无 hover 的触屏环境显示编辑入口；点击选择本地图片走既有裁切 + 上传。 -->
          <button
            type="button"
            class="absolute inset-0 flex cursor-pointer items-center justify-center rounded-full bg-black/50 text-white transition-opacity focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-wait {avatarUploading
              ? 'opacity-100'
              : 'opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100'}"
            disabled={avatarUploading}
            onclick={pickAvatar}
            aria-label={avatarUploading
              ? t('settings.profileConnectAvatarUploading')
              : t('settings.profileConnectAvatarChange')}
            title={avatarUploading
              ? t('settings.profileConnectAvatarUploading')
              : t('settings.profileConnectAvatarChange')}
            data-testid="profile-connect-avatar-pick"
          >
            {#if avatarUploading}
              <LoaderCircle class="size-5 animate-spin" aria-hidden="true" />
            {:else}
              <Pencil class="size-5" aria-hidden="true" />
            {/if}
          </button>
        </div>
        <input
          bind:this={avatarInput}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml,.svg"
          class="hidden"
          onchange={onPickAvatar}
          data-testid="profile-connect-avatar-input"
        />
      </div>

      <form
        class="space-y-3"
        onsubmit={(event) => {
          event.preventDefault();
          void saveProfile();
        }}
        data-testid="profile-connect-profile-form"
      >
        <div class="space-y-1.5">
          <label class="text-xs font-medium" for="profile-connect-display-name">
            {t('settings.profileConnectDisplayNameLabel')}
          </label>
          <input
            id="profile-connect-display-name"
            class="h-9 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:border-ring"
            type="text"
            maxlength={MAX_DISPLAY_NAME_LENGTH}
            autocomplete="nickname"
            spellcheck="false"
            bind:value={displayNameDraft}
            oninput={() => {
              if (profileError !== null) profileError = null;
            }}
            data-testid="profile-connect-display-name"
          />
        </div>
        <div class="space-y-1.5">
          <label class="text-xs font-medium" for="profile-connect-bio">
            {t('settings.profileConnectBioLabel')}
          </label>
          <textarea
            id="profile-connect-bio"
            class="min-h-18 w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:border-ring"
            rows="3"
            maxlength={MAX_BIO_LENGTH}
            placeholder={t('settings.profileConnectBioPlaceholder')}
            bind:value={bioDraft}
            oninput={() => {
              if (profileError !== null) profileError = null;
            }}
            data-testid="profile-connect-bio"></textarea>
        </div>
        {#if profileError !== null}
          <p class="text-xs text-destructive" data-testid="profile-connect-profile-error">
            {profileError}
          </p>
        {/if}
        <Button
          type="submit"
          size="sm"
          disabled={savingProfile || !profileDirty}
          data-testid="profile-connect-profile-save"
        >
          {savingProfile
            ? t('settings.profileConnectProfileSaving')
            : t('settings.profileConnectProfileSave')}
        </Button>
      </form>

      <div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-sm">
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
    {#if oauthEnabledProviders.length > 0}
      <div class="space-y-2" data-testid="profile-connect-oauth">
        {#each oauthEnabledProviders as provider (provider.provider)}
          <Button
            type="button"
            size="sm"
            variant="outline"
            class="w-full"
            disabled={loggingIn || oauthLoggingIn}
            onclick={() => void oauthLogin(provider)}
            data-testid={`profile-connect-oauth-${provider.provider}`}
          >
            {oauthLoggingIn && oauthPendingProvider === provider.provider
              ? t('settings.profileConnectOAuthWaiting')
              : t('settings.profileConnectOAuthButton', {
                  provider: connectOAuthProviderLabel(provider),
                })}
          </Button>
        {/each}
        {#if oauthLoggingIn}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            class="w-full"
            onclick={() => void cancelOAuth()}
            data-testid="profile-connect-oauth-cancel"
          >
            {t('settings.profileConnectOAuthCancel')}
          </Button>
        {/if}
        {#if oauthRegionRestricted.length > 0}
          <p class="text-xs text-muted-foreground" data-testid="profile-connect-oauth-region-hint">
            {t('settings.profileConnectOAuthRegionRestricted', {
              providers: oauthRegionRestrictedLabels,
            })}
          </p>
        {/if}
        <p class="text-xs text-muted-foreground" data-testid="profile-connect-oauth-divider">
          {t('settings.profileConnectOrPhone')}
        </p>
      </div>
    {/if}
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
            disabled={sending || resendRemaining > 0 || oauthLoggingIn}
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
        disabled={loggingIn || oauthLoggingIn}
        data-testid="profile-connect-submit"
      >
        {loggingIn ? t('settings.profileConnectSubmitting') : t('settings.profileConnectSubmit')}
      </Button>
    </form>
  {/if}
</div>

{#if cropFile !== null}
  <AvatarCropper
    file={cropFile}
    busy={avatarUploading}
    onconfirm={onCropConfirm}
    oncancel={() => {
      if (!avatarUploading) cropFile = null;
    }}
  />
{/if}
