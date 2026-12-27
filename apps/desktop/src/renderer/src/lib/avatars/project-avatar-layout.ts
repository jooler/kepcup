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
 * 气泡式排布（设计稿：大小不一的圆形气泡错落聚成一团）：
 * - 第 1 位 = 负责人：最大气泡，落在偏左下的视觉重心（走位固定，避免项目间跳变）。
 * - 第 2 位 = 当前用户：第二大，落在右上方，与最大气泡轻微相切。
 * - 其余 Bot：依次缩小（30 / 22 / 16 基准，各带种子随机浮动），从各自候选点位里
 *   按种子伪随机挑选；优先挑与已放气泡不重叠的点位，选不到时才取重叠最小的。
 *
 * 所有气泡都收在容器范围内；种子相同则布局稳定，不会每次渲染跳动。count 超过
 * PROJECT_AVATAR_BUBBLE_MAX 时只取前这么多个位置。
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
    const order = anchors.map((_, index) => index);
    for (let i = order.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      const swap = order[i]!;
      order[i] = order[j]!;
      order[j] = swap;
    }

    const half = size / 2;
    let best: { penalty: number; x: number; y: number } | null = null;
    for (const index of order) {
      const [ax, ay] = anchors[index]!;
      const x = clamp(round1(ax + rng() * 4 - 2), half, 100 - half);
      const y = clamp(round1(ay + rng() * 4 - 2), half, 100 - half);
      let penalty = 0;
      for (const placed of slots) {
        const distance = Math.hypot(x - placed.x, y - placed.y);
        const overlap = (placed.size + size) / 2 - distance;
        if (overlap > 0) penalty += overlap / size;
      }
      if (best === null || penalty < best.penalty - 1e-9) best = { penalty, x, y };
      // 洗牌后第一个零重叠点位即命中：伪随机挑选仍保留，但不让气泡互相遮挡。
      if (penalty <= 0) break;
    }
    slots.push({ x: best!.x, y: best!.y, size, z: 4 - rank });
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

/** 负责人气泡：最大，偏左下。 */
const LEAD_SLOT: ProjectAvatarSlot = { x: 40, y: 60, size: 58, z: 10 };
/** 当前用户气泡：第二大，右上，与负责人轻微相切。 */
const USER_SLOT: ProjectAvatarSlot = { x: 76, y: 26, size: 44, z: 9 };
/** 其余 Bot 的基准直径（按顺序依次缩小），各自再叠加 ±2 的种子随机抖动。 */
const SATELLITE_BASE_SIZES = [30, 22, 16] as const;
/**
 * 其余 Bot 的候选圆心点位（占容器边长的百分比）：按大小档位分组，避开负责人与
 * 用户大头像占据的左下 / 右上主体区域，留出四周的错落感。
 */
const SATELLITE_ANCHORS: ReadonlyArray<ReadonlyArray<readonly [number, number]>> = [
  [
    [15, 16],
    [33, 15],
    [88, 60],
    [78, 86],
  ],
  [
    [12, 16],
    [35, 14],
    [88, 62],
    [80, 87],
    [11, 88],
    [10, 10],
    [64, 89],
    [91, 88],
  ],
  [
    [10, 10],
    [36, 10],
    [92, 65],
    [86, 90],
    [8, 90],
    [50, 93],
    [8, 50],
    [58, 7],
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
