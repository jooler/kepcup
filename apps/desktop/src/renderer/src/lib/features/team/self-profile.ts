import { core } from '$lib/rpc/client.svelte';
import { connections, serverHashOf, type SourceId } from '$lib/rpc/connections.svelte';

/**
 * 成员自助资料更新（`team.member.updateSelf`，2026-11 web 个人资料分区）：
 * web 团队端点的身份字段（显示名 / 头像）直接落在服务端成员行上——成员侧
 * `settings.update` 是 admin plane 被拒；桌面端点的身份仍以本机设置为准
 * （settings.userProfileName / settings.userProfileAvatar），融合连接在线时把
 * 「客户端设置的名称 / 头像」同步到各团队服务器（本地是真源，服务端成员卡
 * 跟随）。成功后服务端广播 member.updated，名册各方自动收敛。
 */

export interface SelfProfilePatch {
  displayName?: string;
  avatar?: string | null;
}

/** 服务端成员头像上限（shared `team.member.updateSelf` 的 avatar 上限同口径）。 */
const TEAM_AVATAR_MAX_CHARS = 200_000;

/** 成员卡里可比较的身份字段（team.members.profile / team.bootstrap 的交集）。 */
interface ServerIdentity {
  id?: string;
  displayName: string;
  avatar?: string | null;
}

/**
 * 把自己的资料补丁推给每个已连接的团队来源（web 团队端点没有 `team:*` 来源，
 * 调用方在端点分支里走 `core.callTeam` 直连）。返回失败数（0 = 全部成功）；
 * 单个来源失败不拖累其它来源（best-effort，调用方决定是否提示）。
 */
export async function pushSelfProfileToTeamSources(patch: SelfProfilePatch): Promise<number> {
  const targets = connectedTeamSources();
  if (targets.length === 0) return 0;
  const prepared = await preparePatch(patch);
  const results = await Promise.all(
    targets.map((source) =>
      connections
        .get(source)
        .callTeam('team.member.updateSelf', prepared)
        .then(
          () => true,
          () => false,
        ),
    ),
  );
  return results.filter((ok) => !ok).length;
}

interface LocalIdentity {
  displayName: string;
  avatar: string | null;
}

/**
 * 读本机个人资料身份（settings.userProfileName / userProfileAvatar）：头像引用
 * 是 `upload:{file}`，经 `user.avatar.data` 取回 data URL（服务端成员行存的是
 * data URL，不是本机文件名）。读不到（core 未就绪 / 读取失败）= null。
 */
async function localIdentity(): Promise<LocalIdentity | null> {
  try {
    const settings = (await core.call('settings.get')) as {
      userProfileName?: string;
      userProfileAvatar?: string;
    };
    const displayName = (settings.userProfileName ?? '').trim();
    const ref = settings.userProfileAvatar ?? '';
    let avatar: string | null = null;
    if (ref.startsWith('upload:')) {
      const file = ref.slice('upload:'.length);
      const data = (await core.call('user.avatar.data', { file })) as {
        mime: string;
        base64: string;
      };
      avatar = `data:${data.mime};base64,${data.base64}`;
    }
    return { displayName, avatar };
  } catch {
    return null;
  }
}

/**
 * 服务端成员头像只收 ≤200k 字符的 data URL。本机裁切结果统一是 256px PNG，
 * 复杂照片 base64 后可能超限——超限时在渲染层用 canvas 等比缩到 JPEG，直到
 * 落进上限；仍超限则抛错（调用方按同步失败提示，不静默丢头像）。
 */
async function fitAvatarDataUrl(dataUrl: string): Promise<string> {
  if (dataUrl.length <= TEAM_AVATAR_MAX_CHARS) return dataUrl;
  if (typeof document === 'undefined') throw new Error('canvas unavailable');
  const image = new Image();
  image.src = dataUrl;
  await image.decode();
  const sourceWidth = image.naturalWidth || image.width;
  const sourceHeight = image.naturalHeight || image.height;
  if (sourceWidth <= 0 || sourceHeight <= 0) throw new Error('empty avatar image');
  for (const [maxSide, quality] of [
    [256, 0.86],
    [256, 0.7],
    [192, 0.78],
    [160, 0.75],
    [128, 0.75],
  ] as const) {
    const scale = Math.min(1, maxSide / Math.max(sourceWidth, sourceHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(sourceWidth * scale));
    canvas.height = Math.max(1, Math.round(sourceHeight * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas 2d unavailable');
    // JPEG 无 alpha：先铺白底，避免透明头像变黑。
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    const compressed = canvas.toDataURL('image/jpeg', quality);
    if (compressed.length <= TEAM_AVATAR_MAX_CHARS) return compressed;
  }
  throw new Error('avatar too large for team server');
}

/** Web 团队端点直写 `team.member.updateSelf` 前也走同一套 200k 压缩。 */
export async function prepareSelfAvatarDataUrl(dataUrl: string): Promise<string> {
  return fitAvatarDataUrl(dataUrl);
}

async function prepareLocalIdentity(): Promise<LocalIdentity | null> {
  const local = await localIdentity();
  if (local === null || local.avatar === null) return local;
  return { ...local, avatar: await fitAvatarDataUrl(local.avatar) };
}

async function preparePatch(patch: SelfProfilePatch): Promise<SelfProfilePatch> {
  if (typeof patch.avatar !== 'string') return patch;
  if (patch.avatar.length === 0) return { ...patch, avatar: null };
  return { ...patch, avatar: await fitAvatarDataUrl(patch.avatar) };
}

function connectedTeamSources(): SourceId[] {
  return connections
    .sources()
    .filter(
      (source) =>
        serverHashOf(source) !== null && connections.get(source).status === 'connected',
    );
}

/** 本地 → 服务端的差异补丁；null = 无差异。 */
function selfProfilePatchOf(
  local: LocalIdentity,
  server: ServerIdentity,
): SelfProfilePatch | null {
  const patch: SelfProfilePatch = {};
  if (local.displayName.length > 0 && local.displayName !== server.displayName) {
    patch.displayName = local.displayName;
  }
  const serverAvatar = server.avatar ?? null;
  if (local.avatar !== null && local.avatar !== serverAvatar) {
    patch.avatar = local.avatar;
  }
  // 本机没有头像 ≠ 用户主动删除：可能在 web / 另一台设备设置过头像。
  // 删除头像只走显式动作（ProfileSection.removeAvatar → avatar:null），
  // 主动同步绝不凭空清空服务端头像。
  return patch.displayName === undefined && patch.avatar === undefined ? null : patch;
}

/**
 * 桌面融合来源连接 / 重连时把本机身份同步到该服务器（仅当与服务器现值不同）：
 * 用户此前设置的头像 / 显示名在「先配好团队服务器」或重装后也能落到服务端。
 * 连接时同步是非破坏性的：本机未设置头像不会清空服务端头像。
 */
export async function syncSelfProfileToSource(
  source: SourceId,
  serverMember: ServerIdentity,
): Promise<boolean> {
  if (serverHashOf(source) === null) return false;
  const local = await prepareLocalIdentity();
  if (local === null) return false;
  const patch = selfProfilePatchOf(local, serverMember);
  if (patch === null) return false;
  await connections.get(source).callTeam('team.member.updateSelf', patch);
  return true;
}

/**
 * 对所有已连接的团队来源主动比对本机身份与服务器成员卡，按差异同步；返回失败
 * 来源数（0 = 全部一致或已成功补齐）。打开个人资料时调用（本地已设置的名字 /
 * 头像会补齐到服务端；未设置的头像不会清空服务端）。
 *
 * 服务端身份经 `team.members.profile` 读取（新服务端）；旧服务端退回
 * `team.bootstrap` 的自己的成员卡。读不到就不写（宁可下次重试，不盲写）。
 */
export async function syncSelfProfileToTeamSources(): Promise<number> {
  const targets = connectedTeamSources();
  if (targets.length === 0) return 0;
  let local: LocalIdentity | null;
  try {
    local = await prepareLocalIdentity();
  } catch {
    return targets.length;
  }
  if (local === null) return 0;
  let failures = 0;
  await Promise.all(
    targets.map(async (source) => {
      const connection = connections.get(source);
      try {
        const memberId = connection.memberId;
        let server: ServerIdentity | null = null;
        if (memberId !== null) {
          try {
            const profile = (await connection.callTeam('team.members.profile', {
              memberId,
            })) as { member: ServerIdentity };
            server = profile.member;
          } catch {
            // 旧服务端没有 profile 方法：退回 bootstrap 的自己的成员卡。
          }
        }
        if (server === null) {
          const bootstrap = (await connection.callTeam('team.bootstrap')) as {
            member: ServerIdentity;
          };
          server = bootstrap.member;
        }
        const patch = selfProfilePatchOf(local, server);
        if (patch !== null) await connection.callTeam('team.member.updateSelf', patch);
      } catch {
        failures += 1;
      }
    }),
  );
  return failures;
}
