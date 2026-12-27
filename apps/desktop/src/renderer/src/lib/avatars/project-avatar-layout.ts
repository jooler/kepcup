/** 一个成员头像气泡在容器里的位置。x/y 是圆心占容器边长的百分比。 */
export interface ProjectAvatarSlot {
  x: number;
  y: number;
  /** 直径，占容器边长的百分比。 */
  size: number;
  z: number;
}

/** 群头像里代表「当前用户」的固定 id（不入库，仅 UI）。 */
export const PROJECT_AVATAR_USER_ID = '__user__';

/**
 * 气泡群最多画几个头像：负责人（最大）+ 当前用户（第二大）+ 3 个其他 Bot。
 * 40px 左右的头像槽位再塞更多就只剩噪点，也会失去大中小层级。
 */
export const PROJECT_AVATAR_BUBBLE_MAX = 5;

/**
 * 气泡式排布（设计稿：大小悬殊的圆形气泡互相压叠、聚成一团）：
 * - 第 1 位 = 负责人：绝对主体（70%），圆心偏左下（走位固定，避免项目间跳变），
 *   z 最高（10），画在最上层。
 * - 第 2 位 = 当前用户：明显次之（38%），圆心在负责人右上方，两个主泡重叠约用户直径的
 *   26%；但 z 序是负责人（10）高于用户（9），实际观感是负责人的轮廓盖住用户左下角。
 * - 其余 Bot：依次缩小（基准 26 / 20 / 14，各带种子随机浮动 ±2；三档区间互不重叠，
 *   始终严格递减），圆心从一个贴着两个主泡外缘的候选点位环上按种子伪随机取起点，再叠加
 *   ±3 的抖动——允许互相覆盖，但选中前做可见度校验：被更高 z 气泡（负责人、用户、先排的
 *   小泡）遮盖后剩余可见面积须 ≥52%，且须与群里某个已有气泡重叠 ≥15%；不满足就顺延取
 *   下一个候选点位（不会落到「完全被盖住」或「散成一地」）。
 *
 * 所有气泡的圆心与半径都收在容器范围内（不裁切、不溢出）；种子相同则布局稳定，
 * 不会每次渲染跳动。种子由成员 id 按顺序拼成，所以成员增减或负责人变更会让剩余小泡
 * 一起换位置——这是可接受的取舍：布局按整组确定性重算，优先保证同一种子稳定可复现。
 * count 超过 PROJECT_AVATAR_BUBBLE_MAX 时只取前这么多个位置。
 */
export function projectAvatarSlots(total: number, seed: string): ProjectAvatarSlot[] {
  const count = Math.min(total, PROJECT_AVATAR_BUBBLE_MAX);
  if (count <= 0) return [];
  if (count === 1) return [{ x: 50, y: 50, size: 100, z: 1 }];

  const slots: ProjectAvatarSlot[] = [{ ...LEAD_SLOT }, { ...USER_SLOT }].slice(0, count);
  if (count === 2) return slots;

  const rng = mulberry32(hashString(seed));
  for (let rank = 0; rank < count - 2; rank += 1) {
    const size = round1(SATELLITE_BASE_SIZES[rank]! + (rng() * 4 - 2));
    const anchors = SATELLITE_ANCHORS[rank]!;
    // 按种子伪随机挑一个起点锚点，再环形顺延：不同项目的气泡落在气泡群的哪条边缘各不相同。
    const start = Math.floor(rng() * anchors.length);
    const half = size / 2;
    let chosen: ProjectAvatarSlot | null = null;
    let fallback: ProjectAvatarSlot | null = null;
    let fallbackScore = -Infinity;
    for (let offset = 0; offset < anchors.length; offset += 1) {
      const [ax, ay] = anchors[(start + offset) % anchors.length]!;
      const candidate: ProjectAvatarSlot = {
        x: clamp(round1(ax + rng() * 6 - 3), half, 100 - half),
        y: clamp(round1(ay + rng() * 6 - 3), half, 100 - half),
        size,
        z: 4 - rank,
      };
      const visible = visibleFraction(candidate, slots);
      const neighborOverlap = slots.reduce(
        (max, slot) => Math.max(max, overlapRatio(candidate, slot)),
        0,
      );
      const overlapsCluster = neighborOverlap >= MIN_NEAREST_OVERLAP;
      if (visible >= MIN_VISIBLE_FRACTION && overlapsCluster) {
        chosen = candidate;
        break;
      }
      // 理论上候选点位总能命中阈值；全部不满足时退而求其次，优先挑未完全被盖住且仍在群里的点。
      const score = visible + (overlapsCluster ? 1 : 0);
      if (score > fallbackScore) {
        fallbackScore = score;
        fallback = candidate;
      }
    }
    slots.push(chosen ?? fallback!);
  }
  return slots;
}

/**
 * 实际画出的头像顺序（与 projectAvatarSlots 的槽位一一对应）：
 * 负责人排第一（最大气泡）→ 当前用户第二（第二大）→ 其它 Bot 保持入组顺序。
 * leadBotId 缺省或不在预览成员里时，退回首位的 Bot 当负责人，布局仍然有明确主次。
 * 没有任何 Bot（成员未知）时返回空数组，调用方据此画默认群图标。
 */
export function projectAvatarFaces<T extends { id: string }>(
  members: readonly T[],
  user: T | null,
  leadBotId: string | null = null,
): T[] {
  const bots = members.filter((member) => member.id !== PROJECT_AVATAR_USER_ID);
  if (bots.length === 0) return [];
  const leadIndex = leadBotId === null ? -1 : bots.findIndex((bot) => bot.id === leadBotId);
  const orderedBots =
    leadIndex <= 0
      ? bots
      : [bots[leadIndex]!, ...bots.slice(0, leadIndex), ...bots.slice(leadIndex + 1)];
  const faces = user === null ? orderedBots : [orderedBots[0]!, user, ...orderedBots.slice(1)];
  return faces.slice(0, PROJECT_AVATAR_BUBBLE_MAX);
}

/**
 * 字影投影：1px 朝向群头像中心（字素 alpha 投影，不是气泡容器 box-shadow）。
 * 中心位无方向时略向下。
 */
export function shadowOffsetTowardCenter(slot: Pick<ProjectAvatarSlot, 'x' | 'y'>): {
  x: number;
  y: number;
} {
  const dx = 50 - slot.x;
  const dy = 50 - slot.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return { x: 0, y: 1 };
  return { x: dx / len, y: dy / len };
}

/** 负责人气泡：绝对主体（70%），偏左下，z 最高（在用户和所有小泡之上）。 */
const LEAD_SLOT: ProjectAvatarSlot = { x: 42, y: 57, size: 70, z: 10 };
/**
 * 当前用户气泡：明显次之（38%），圆心在负责人右上方（两主泡重叠 26.5% 用户直径）。
 * z=9 低于负责人，所以实际绘制时是负责人的轮廓压住用户左下角，而不是反过来。
 */
const USER_SLOT: ProjectAvatarSlot = { x: 75, y: 28, size: 38, z: 9 };
/**
 * 其余 Bot 的基准直径（按顺序依次缩小），各自再叠加 ±2 的种子随机抖动。
 * 基准取 26 / 20 / 14 使三档波动区间（24–28 / 18–22 / 12–16）互不重叠，尺寸始终严格递减。
 */
const SATELLITE_BASE_SIZES = [26, 20, 14] as const;
/**
 * 其余 Bot 的候选圆心点位（占容器边长的百分比）：沿负责人 / 用户两个主泡的外缘
 * （圆心距 ≈ 主泡半径 + 0.15 × 小泡直径，小泡仍有明显一部分压在主泡轮廓里），
 * 绕一圈分布，不往容器四角散开。
 */
const SATELLITE_ANCHORS: ReadonlyArray<ReadonlyArray<readonly [number, number]>> = [
  [
    [81, 57],
    [80, 67],
    [76, 76],
    [70, 84],
    [15, 84],
    [15, 30],
    [23, 23],
    [32, 19],
    [42, 18],
    [56, 17],
    [86, 48],
  ],
  [
    [80, 57],
    [79, 67],
    [75, 76],
    [69, 84],
    [61, 90],
    [23, 90],
    [15, 84],
    [15, 30],
    [23, 24],
    [32, 20],
    [42, 19],
    [52, 20],
    [86, 47],
    [56, 17],
    [59, 12],
  ],
  [
    [79, 57],
    [78, 67],
    [74, 76],
    [68, 83],
    [61, 89],
    [52, 93],
    [32, 93],
    [24, 89],
    [16, 83],
    [10, 76],
    [10, 38],
    [16, 31],
    [23, 25],
    [32, 21],
    [42, 20],
    [52, 21],
    [90, 43],
    [86, 46],
    [81, 48],
    [57, 17],
    [60, 13],
    [64, 10],
  ],
];

/** 小气泡被更高 z 气泡遮盖后至少要保留的可见面积比例（实测下界 51%）。 */
const MIN_VISIBLE_FRACTION = 0.52;
/** 小气泡至少要与群内某个已有气泡重叠的比例（相对较小的那个气泡的直径），保持收成一团。 */
const MIN_NEAREST_OVERLAP = 0.15;
/** 可见度估算的均匀采样网格边长（网格点落在小气泡内才计入）。 */
const VISIBILITY_GRID = 24;

/**
 * 估算气泡未被更高 z 气泡遮住的可见面积比例：在小气泡外接正方形上打均匀网格，
 * 只统计落在小气泡内的点，再看其中有多少点不在任何一个遮挡气泡内。
 * 误差约 1–2%，足够做「别被完全盖住」的门槛判断；结果完全确定（无随机采样）。
 */
function visibleFraction(
  candidate: ProjectAvatarSlot,
  occluders: readonly ProjectAvatarSlot[],
): number {
  const radius = candidate.size / 2;
  let inside = 0;
  let visible = 0;
  for (let ix = 0; ix < VISIBILITY_GRID; ix += 1) {
    const x = candidate.x + (((ix + 0.5) / VISIBILITY_GRID) * 2 - 1) * radius;
    for (let iy = 0; iy < VISIBILITY_GRID; iy += 1) {
      const y = candidate.y + (((iy + 0.5) / VISIBILITY_GRID) * 2 - 1) * radius;
      if (Math.hypot(x - candidate.x, y - candidate.y) > radius) continue;
      inside += 1;
      if (
        !occluders.some(
          (occluder) => Math.hypot(x - occluder.x, y - occluder.y) < occluder.size / 2,
        )
      ) {
        visible += 1;
      }
    }
  }
  return inside === 0 ? 0 : visible / inside;
}

/** 两个气泡的重叠深度占较小气泡直径的比例（相离 / 相切为 0）。 */
function overlapRatio(a: ProjectAvatarSlot, b: ProjectAvatarSlot): number {
  const overlap = (a.size + b.size) / 2 - Math.hypot(a.x - b.x, a.y - b.y);
  return overlap <= 0 ? 0 : overlap / Math.min(a.size, b.size);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function hashString(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
