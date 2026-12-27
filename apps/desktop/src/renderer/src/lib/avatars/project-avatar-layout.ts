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
 * - 第 1 位 = 负责人：绝对主体（70%），落在偏左下的视觉重心（走位固定，避免项目间跳变）。
 * - 第 2 位 = 当前用户：明显次之（38%），压在负责人右上方，与大泡明显重叠。
 * - 其余 Bot：依次缩小（24 / 18 / 14 基准，各带种子随机浮动 ±2），圆心落在两个大泡的
 *   边缘上（部分压进大泡轮廓），按种子伪随机挑一个锚点再叠加 ±3 的抖动——不再刻意
 *   避开重叠，气泡之间允许互相覆盖，整个群始终收成一团。
 *
 * 所有气泡的圆心与半径都收在容器范围内（不裁切、不溢出）；种子相同则布局稳定，
 * 不会每次渲染跳动。count 超过 PROJECT_AVATAR_BUBBLE_MAX 时只取前这么多个位置。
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
    // 按种子伪随机挑一个锚点：不同项目的气泡落在气泡群的哪条边缘各不相同。
    const [ax, ay] = anchors[Math.floor(rng() * anchors.length)]!;
    const half = size / 2;
    const x = clamp(round1(ax + rng() * 6 - 3), half, 100 - half);
    const y = clamp(round1(ay + rng() * 6 - 3), half, 100 - half);
    slots.push({ x, y, size, z: 4 - rank });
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

/** 负责人气泡：绝对主体（70%），偏左下。 */
const LEAD_SLOT: ProjectAvatarSlot = { x: 42, y: 57, size: 70, z: 10 };
/** 当前用户气泡：明显次之（38%），压在负责人右上方。 */
const USER_SLOT: ProjectAvatarSlot = { x: 75, y: 28, size: 38, z: 9 };
/** 其余 Bot 的基准直径（按顺序依次缩小），各自再叠加 ±2 的种子随机抖动。 */
const SATELLITE_BASE_SIZES = [24, 18, 14] as const;
/**
 * 其余 Bot 的候选圆心点位（占容器边长的百分比）：都贴着负责人 / 用户两个主泡的边缘
 * （圆心距落在主泡半径附近，因此必然压进大泡轮廓），不往容器四角散开。
 */
const SATELLITE_ANCHORS: ReadonlyArray<ReadonlyArray<readonly [number, number]>> = [
  [
    [20, 28],
    [48, 20],
    [76, 74],
    [78, 62],
    [20, 84],
  ],
  [
    [12, 42],
    [36, 22],
    [86, 40],
    [74, 72],
    [58, 90],
    [42, 90],
  ],
  [
    [10, 58],
    [20, 32],
    [64, 16],
    [88, 38],
    [28, 88],
    [72, 66],
    [48, 90],
  ],
];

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
