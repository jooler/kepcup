import { describe, expect, it } from 'vitest';
import {
  PROJECT_AVATAR_BUBBLE_MAX,
  PROJECT_AVATAR_USER_ID,
  projectAvatarFaces,
  projectAvatarSlots,
  shadowOffsetTowardCenter,
  type ProjectAvatarSlot,
} from './project-avatar-layout';

function overlapRatio(a: ProjectAvatarSlot, b: ProjectAvatarSlot): number {
  const distance = Math.hypot(a.x - b.x, a.y - b.y);
  const overlap = (a.size + b.size) / 2 - distance;
  return overlap <= 0 ? 0 : overlap / Math.min(a.size, b.size);
}

function nearestOverlap(slots: readonly ProjectAvatarSlot[], index: number): number {
  let nearest = 0;
  for (let i = 0; i < slots.length; i += 1) {
    if (i === index) continue;
    nearest = Math.max(nearest, overlapRatio(slots[index]!, slots[i]!));
  }
  return nearest;
}

/**
 * 测试侧独立的可见面积估算（比实现里的网格更密），检查小气泡被更高 z 气泡盖住后
 * 还剩多少面积可见。实现用 24×24 网格，这里用 48×48，误差约 ±0.5%。
 */
function visibleAreaRatio(
  slot: ProjectAvatarSlot,
  occluders: readonly ProjectAvatarSlot[],
): number {
  const radius = slot.size / 2;
  const grid = 48;
  let inside = 0;
  let visible = 0;
  for (let ix = 0; ix < grid; ix += 1) {
    const x = slot.x + (((ix + 0.5) / grid) * 2 - 1) * radius;
    for (let iy = 0; iy < grid; iy += 1) {
      const y = slot.y + (((iy + 0.5) / grid) * 2 - 1) * radius;
      if (Math.hypot(x - slot.x, y - slot.y) > radius) continue;
      inside += 1;
      if (!occluders.some((o) => Math.hypot(x - o.x, y - o.y) < o.size / 2)) visible += 1;
    }
  }
  return inside === 0 ? 0 : visible / inside;
}

/** 每个小气泡到最近的主泡（负责人或当前用户）圆心的距离，占容器边长的百分比。 */
function distanceToNearestMain(slots: readonly ProjectAvatarSlot[], index: number): number {
  const [lead, user] = slots as [ProjectAvatarSlot, ProjectAvatarSlot];
  const slot = slots[index]!;
  return Math.min(
    Math.hypot(slot.x - lead.x, slot.y - lead.y),
    Math.hypot(slot.x - user.x, slot.y - user.y),
  );
}

/** 确定性伪随机种子（避免依赖 Math.random，失败可复现）。 */
function seedAt(index: number): string {
  return `proj-${index}|bot-${index * 7}|member-${index * 13}|user`;
}

describe('projectAvatarSlots（气泡群排布）', () => {
  it('puts the lead as the dominant bubble and the user as the clear second', () => {
    const slots = projectAvatarSlots(2, 'lead|user');
    expect(slots).toHaveLength(2);
    const [lead, user] = slots;
    expect(lead!.size).toBe(70);
    expect(user!.size).toBe(38);
    expect(lead!.size).toBeGreaterThanOrEqual(user!.size * 1.7);
    // 负责人偏左下（视觉重心），用户在右上，形成设计稿的斜向双主泡。
    expect(lead!.x).toBeLessThan(50);
    expect(lead!.y).toBeGreaterThan(50);
    expect(user!.x).toBeGreaterThan(lead!.x);
    expect(user!.y).toBeLessThan(lead!.y);
    // z 序负责人最高：两主泡重叠 26.5% 用户直径，绘制上是负责人压住用户左下角。
    expect(lead!.z).toBeGreaterThan(user!.z);
    expect(overlapRatio(lead!, user!)).toBeGreaterThanOrEqual(0.26);
    expect(overlapRatio(lead!, user!)).toBeLessThan(0.27);
  });

  it('keeps a single member (or fallback) filling the slot', () => {
    expect(projectAvatarSlots(1, 'a')).toEqual([{ x: 50, y: 50, size: 100, z: 1 }]);
    expect(projectAvatarSlots(0, 'a')).toEqual([]);
  });

  it('locks a golden layout for a fixed seed (deterministic across renders)', () => {
    expect(projectAvatarSlots(5, 'golden-seed')).toEqual([
      { x: 42, y: 57, size: 70, z: 10 },
      { x: 75, y: 28, size: 38, z: 9 },
      { x: 12.7, y: 31.7, size: 24.9, z: 4 },
      { x: 75.2, y: 77.9, size: 19.5, z: 3 },
      { x: 29.5, y: 22.7, size: 13.6, z: 2 },
    ]);
  });

  it('keeps the size hierarchy for every count from 2 to PROJECT_AVATAR_BUBBLE_MAX', () => {
    for (let total = 2; total <= PROJECT_AVATAR_BUBBLE_MAX; total += 1) {
      const slots = projectAvatarSlots(total, `hierarchy-${total}`);
      expect(slots).toHaveLength(total);
      expect(slots[0]!.size).toBe(70);
      expect(slots[1]!.size).toBe(38);
      for (let i = 2; i < slots.length; i += 1) {
        expect(slots[i]!.size).toBeLessThan(slots[i - 1]!.size);
      }
    }
  });

  it('sizes other bots in a strictly descending hierarchy below the user', () => {
    // 基准 26 / 20 / 14 上下浮动 ±2，三档区间互不重叠（24–28 > 18–22 > 12–16），
    // 因此任意种子下相邻档位都不可能相等。
    const seeds = ['a|b|c|d|e', 'x|y|z|1|2', 'team-42', 'h620'];
    for (let i = 0; i < 300; i += 1) seeds.push(seedAt(i));
    for (const seed of seeds) {
      const slots = projectAvatarSlots(5, seed);
      expect(slots).toHaveLength(5);
      const sizes = slots.map((slot) => slot.size);
      expect(sizes[0]).toBe(70);
      expect(sizes[1]).toBe(38);
      expect(sizes[2]!).toBeGreaterThanOrEqual(24);
      expect(sizes[2]!).toBeLessThanOrEqual(28);
      expect(sizes[3]!).toBeGreaterThanOrEqual(18);
      expect(sizes[3]!).toBeLessThanOrEqual(22);
      expect(sizes[4]!).toBeGreaterThanOrEqual(12);
      expect(sizes[4]!).toBeLessThanOrEqual(16);
      for (let i = 2; i < sizes.length; i += 1) {
        expect(sizes[i]!).toBeLessThan(sizes[i - 1]!);
      }
    }
  });

  it('is deterministic for the same seed but varies across projects', () => {
    const first = projectAvatarSlots(5, 'project-a|m1|m2|m3|m4');
    const again = projectAvatarSlots(5, 'project-a|m1|m2|m3|m4');
    expect(again).toEqual(first);

    const variants = new Set(
      Array.from({ length: 12 }, (_, i) => {
        const slot = projectAvatarSlots(3, `project-${i}|lead|m1`)[2]!;
        return `${slot.x},${slot.y},${slot.size}`;
      }),
    );
    expect(variants.size).toBeGreaterThan(1);
  });

  it('keeps every bubble inside the container for any count and seed', () => {
    const seeds = ['a', 'b|c', 'seed-3', 'x'.repeat(24), '成员甲|__user__'];
    for (let i = 0; i < 200; i += 1) seeds.push(seedAt(i));
    for (let total = 1; total <= PROJECT_AVATAR_BUBBLE_MAX; total += 1) {
      for (const seed of seeds) {
        for (const slot of projectAvatarSlots(total, seed)) {
          const half = slot.size / 2;
          expect(slot.x - half).toBeGreaterThanOrEqual(-1e-9);
          expect(slot.x + half).toBeLessThanOrEqual(100 + 1e-9);
          expect(slot.y - half).toBeGreaterThanOrEqual(-1e-9);
          expect(slot.y + half).toBeLessThanOrEqual(100 + 1e-9);
        }
      }
    }
  });

  it('clusters bubbles together without ever fully hiding a satellite', () => {
    // 回归种子：前几版里曾把小气泡完全盖住的种子（'s2|x1013904226'）与贴近边界的种子。
    const seeds = ['s2|x1013904226', 's193548|x1039689804', 'h620', 'golden-seed'];
    for (let n = 0; n < 300; n += 1) seeds.push(seedAt(n));
    for (let total = 3; total <= PROJECT_AVATAR_BUBBLE_MAX; total += 1) {
      for (const seed of seeds) {
        const slots = projectAvatarSlots(total, seed);
        const [lead, user] = slots as [ProjectAvatarSlot, ProjectAvatarSlot];
        expect(overlapRatio(lead, user)).toBeGreaterThanOrEqual(0.26);
        for (let i = 2; i < slots.length; i += 1) {
          // 可见度下界：被更高 z 气泡遮住后仍至少露出一半面积（不会完全被盖住）。
          expect(visibleAreaRatio(slots[i]!, slots.slice(0, i))).toBeGreaterThanOrEqual(0.5);
          // 每个小泡都压进群里已有某个气泡的轮廓（不是孤立散落在四角）。
          expect(nearestOverlap(slots, i)).toBeGreaterThanOrEqual(0.149);
          // 贴着最近的主泡外缘（锚点环半径 + 抖动上界 ≈ 43.3%，留一点余量断言 44%）。
          expect(distanceToNearestMain(slots, i)).toBeLessThanOrEqual(44);
        }
      }
    }
  });

  it('caps a large group at PROJECT_AVATAR_BUBBLE_MAX slots with distinct z-indexes', () => {
    expect(PROJECT_AVATAR_BUBBLE_MAX).toBe(5);
    const slots = projectAvatarSlots(50, 'big-group-seed');
    expect(slots).toHaveLength(PROJECT_AVATAR_BUBBLE_MAX);
    expect(new Set(slots.map((slot) => slot.z)).size).toBe(PROJECT_AVATAR_BUBBLE_MAX);
    // z 序：负责人 > 用户 > 其他 Bot（小泡可压在边缘，但不盖过负责人主体）。
    expect(slots[0]!.z).toBeGreaterThan(slots[1]!.z);
    for (let i = 2; i < slots.length; i += 1) {
      expect(slots[i]!.z).toBeLessThan(slots[i - 1]!.z);
    }
  });
});

describe('shadowOffsetTowardCenter', () => {
  it('points one unit toward the cluster center', () => {
    const offset = shadowOffsetTowardCenter({ x: 32, y: 32 });
    expect(offset.x).toBeCloseTo(Math.SQRT1_2, 5);
    expect(offset.y).toBeCloseTo(Math.SQRT1_2, 5);
    expect(Math.hypot(offset.x, offset.y)).toBeCloseTo(1, 5);
  });

  it('falls back slightly downward when already centered', () => {
    expect(shadowOffsetTowardCenter({ x: 50, y: 50 })).toEqual({ x: 0, y: 1 });
  });
});

describe('PROJECT_AVATAR_USER_ID', () => {
  it('is a stable reserved id', () => {
    expect(PROJECT_AVATAR_USER_ID).toBe('__user__');
  });
});

describe('projectAvatarFaces', () => {
  const user = { id: PROJECT_AVATAR_USER_ID };
  const bot = (id: string) => ({ id });

  it('orders faces as lead → user → other bots', () => {
    expect(
      projectAvatarFaces([bot('a'), bot('b'), bot('c')], user, 'b').map((face) => face.id),
    ).toEqual(['b', PROJECT_AVATAR_USER_ID, 'a', 'c']);
  });

  it('falls back to the first bot as lead when leadBotId is missing or unknown', () => {
    expect(projectAvatarFaces([bot('a'), bot('b')], user).map((face) => face.id)).toEqual([
      'a',
      PROJECT_AVATAR_USER_ID,
      'b',
    ]);
    expect(projectAvatarFaces([bot('a'), bot('b')], user, null).map((face) => face.id)).toEqual([
      'a',
      PROJECT_AVATAR_USER_ID,
      'b',
    ]);
    expect(projectAvatarFaces([bot('a'), bot('b')], user, 'ghost').map((face) => face.id)).toEqual([
      'a',
      PROJECT_AVATAR_USER_ID,
      'b',
    ]);
  });

  it('returns nothing when no bot is known, so the caller draws the default group icon', () => {
    expect(projectAvatarFaces([], user, null)).toEqual([]);
    expect(projectAvatarFaces([user], user, null)).toEqual([]);
  });

  it('omits the user when none is given and never duplicates one in the members', () => {
    expect(projectAvatarFaces([bot('a'), user], null, 'a').map((face) => face.id)).toEqual(['a']);
    expect(projectAvatarFaces([user, bot('a')], user, 'a').map((face) => face.id)).toEqual([
      'a',
      PROJECT_AVATAR_USER_ID,
    ]);
  });

  it('caps the bubble group at PROJECT_AVATAR_BUBBLE_MAX and keeps the lead in front', () => {
    const many = Array.from({ length: 12 }, (_, i) => bot(`b${i}`));
    const faces = projectAvatarFaces(many, user, 'b9');
    expect(faces).toHaveLength(PROJECT_AVATAR_BUBBLE_MAX);
    expect(faces[0]!.id).toBe('b9');
    expect(faces[1]!.id).toBe(PROJECT_AVATAR_USER_ID);
    expect(faces.slice(2).map((face) => face.id)).toEqual(['b0', 'b1', 'b2']);
  });
});
