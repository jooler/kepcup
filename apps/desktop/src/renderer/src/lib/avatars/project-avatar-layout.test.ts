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

describe('projectAvatarSlots（气泡群排布）', () => {
  it('puts the lead as the largest bubble and the user as the second largest', () => {
    const slots = projectAvatarSlots(2, 'lead|user');
    expect(slots).toHaveLength(2);
    const [lead, user] = slots;
    expect(lead!.size).toBe(58);
    expect(user!.size).toBe(44);
    expect(lead!.size).toBeGreaterThan(user!.size);
    // 负责人偏左下（视觉重心），用户在右上，形成设计稿的斜向双主泡。
    expect(lead!.x).toBeLessThan(50);
    expect(lead!.y).toBeGreaterThan(50);
    expect(user!.x).toBeGreaterThan(lead!.x);
    expect(user!.y).toBeLessThan(lead!.y);
    expect(lead!.z).toBeGreaterThan(user!.z);
  });

  it('keeps a single member (or fallback) filling the slot', () => {
    expect(projectAvatarSlots(1, 'a')).toEqual([{ x: 50, y: 50, size: 100, z: 1 }]);
    expect(projectAvatarSlots(0, 'a')).toEqual([]);
  });

  it('locks a golden layout for a fixed seed (deterministic across renders)', () => {
    expect(projectAvatarSlots(5, 'golden-seed')).toEqual([
      { x: 40, y: 60, size: 58, z: 10 },
      { x: 76, y: 26, size: 44, z: 9 },
      { x: 77.5, y: 84.7, size: 28.9, z: 4 },
      { x: 12.1, y: 17.2, size: 22.2, z: 3 },
      { x: 92, y: 64.3, size: 14.3, z: 2 },
    ]);
  });

  it('keeps the size hierarchy for every count from 2 to PROJECT_AVATAR_BUBBLE_MAX', () => {
    for (let total = 2; total <= PROJECT_AVATAR_BUBBLE_MAX; total += 1) {
      const slots = projectAvatarSlots(total, `hierarchy-${total}`);
      expect(slots).toHaveLength(total);
      expect(slots[0]!.size).toBe(58);
      expect(slots[1]!.size).toBe(44);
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
      expect(sizes[0]).toBe(58);
      expect(sizes[1]).toBe(44);
      for (let i = 2; i < sizes.length; i += 1) {
        expect(sizes[i]!).toBeLessThan(sizes[i - 1]!);
      }
      // 其余 Bot 的尺寸在基准 30 / 22 / 16 上下浮动 ±2。
      expect(sizes[2]!).toBeGreaterThanOrEqual(28);
      expect(sizes[2]!).toBeLessThanOrEqual(32);
      expect(sizes[3]!).toBeGreaterThanOrEqual(20);
      expect(sizes[3]!).toBeLessThanOrEqual(24);
      expect(sizes[4]!).toBeGreaterThanOrEqual(14);
      expect(sizes[4]!).toBeLessThanOrEqual(18);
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

  it('avoids obscuring bubbles: overlap stays within a slight kiss (<= 5%)', () => {
    for (let total = 2; total <= PROJECT_AVATAR_BUBBLE_MAX; total += 1) {
      for (let n = 0; n < 40; n += 1) {
        const slots = projectAvatarSlots(total, `proj-${n}|bot-${n * 7}|user`);
        for (let i = 0; i < slots.length; i += 1) {
          for (let j = i + 1; j < slots.length; j += 1) {
            expect(overlapRatio(slots[i]!, slots[j]!)).toBeLessThanOrEqual(0.05);
          }
        }
      }
    }
  });

  it('caps a large group at PROJECT_AVATAR_BUBBLE_MAX slots with distinct z-indexes', () => {
    expect(PROJECT_AVATAR_BUBBLE_MAX).toBe(5);
    const slots = projectAvatarSlots(50, 'big-group-seed');
    expect(slots).toHaveLength(PROJECT_AVATAR_BUBBLE_MAX);
    expect(new Set(slots.map((slot) => slot.z)).size).toBe(PROJECT_AVATAR_BUBBLE_MAX);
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
