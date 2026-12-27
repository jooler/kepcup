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
    expect(lead!.z).toBeGreaterThan(user!.z);
    // 两个主泡明显重叠（用户头像压在负责人右上轮廓上），不是相切。
    expect(overlapRatio(lead!, user!)).toBeGreaterThanOrEqual(0.2);
  });

  it('keeps a single member (or fallback) filling the slot', () => {
    expect(projectAvatarSlots(1, 'a')).toEqual([{ x: 50, y: 50, size: 100, z: 1 }]);
    expect(projectAvatarSlots(0, 'a')).toEqual([]);
  });

  it('locks a golden layout for a fixed seed (deterministic across renders)', () => {
    expect(projectAvatarSlots(5, 'golden-seed')).toEqual([
      { x: 42, y: 57, size: 70, z: 10 },
      { x: 75, y: 28, size: 38, z: 9 },
      { x: 73.7, y: 75.7, size: 22.9, z: 4 },
      { x: 36.2, y: 23.9, size: 17.5, z: 3 },
      { x: 86.9, y: 38.7, size: 13.6, z: 2 },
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

  it('sizes other bots in a descending hierarchy below the user', () => {
    for (const seed of ['a|b|c|d|e', 'x|y|z|1|2', 'team-42']) {
      const slots = projectAvatarSlots(5, seed);
      expect(slots).toHaveLength(5);
      const sizes = slots.map((slot) => slot.size);
      expect(sizes[0]).toBe(70);
      expect(sizes[1]).toBe(38);
      for (let i = 2; i < sizes.length; i += 1) {
        expect(sizes[i]!).toBeLessThan(sizes[i - 1]!);
      }
      // 其余 Bot 的尺寸在基准 24 / 18 / 14 上下浮动 ±2。
      expect(sizes[2]!).toBeGreaterThanOrEqual(22);
      expect(sizes[2]!).toBeLessThanOrEqual(26);
      expect(sizes[3]!).toBeGreaterThanOrEqual(16);
      expect(sizes[3]!).toBeLessThanOrEqual(20);
      expect(sizes[4]!).toBeGreaterThanOrEqual(12);
      expect(sizes[4]!).toBeLessThanOrEqual(16);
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
    for (let total = 1; total <= PROJECT_AVATAR_BUBBLE_MAX; total += 1) {
      for (const seed of ['a', 'b|c', 'seed-3', 'x'.repeat(24), '成员甲|__user__']) {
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

  it('clusters bubbles together: satellites overlap the big bubbles instead of scattering', () => {
    for (let total = 3; total <= PROJECT_AVATAR_BUBBLE_MAX; total += 1) {
      for (let n = 0; n < 60; n += 1) {
        const slots = projectAvatarSlots(total, `proj-${n}|bot-${n * 7}|user`);
        const [lead, user] = slots;
        expect(overlapRatio(lead!, user!)).toBeGreaterThanOrEqual(0.2);
        for (let i = 2; i < slots.length; i += 1) {
          // 每个小泡都压进群内某个气泡的轮廓（不是孤立散落在四角）。
          expect(nearestOverlap(slots, i)).toBeGreaterThanOrEqual(0.15);
          // 圆心紧贴负责人主体附近。
          expect(Math.hypot(slots[i]!.x - lead!.x, slots[i]!.y - lead!.y)).toBeLessThanOrEqual(60);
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
