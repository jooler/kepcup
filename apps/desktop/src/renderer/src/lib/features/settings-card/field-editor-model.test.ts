import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getSettingItem } from '@kepcup/shared';
import {
  concurrencyLimitSubmission,
  controlDefault,
  fieldControl,
  readSettingAtPath,
  seedValues,
  supportsItem,
  valuesFromState,
} from './field-editor-model';

/**
 * 通用 FieldEditorCard 的纯逻辑（todo/settings-catalog-registry.md 任务 5）：
 * 控件判定、按 `fields[].path` 的种子值、提交值整理。
 */

const workbench = getSettingItem('general.workbench')!;
const taskLoop = getSettingItem('general.task-loop')!;

describe('fieldControl', () => {
  it('maps the metadata-driven controls and refuses sensitive / multiple / dynamic options', () => {
    expect(fieldControl(workbench.fields[0]!)).toBe('toggle');
    expect(fieldControl(taskLoop.fields[0]!)).toBe('toggle');
    expect(fieldControl(taskLoop.fields[1]!)).toBe('number');
    expect(
      fieldControl({
        ...workbench.fields[0]!,
        type: 'select' as const,
        options: 'static' as const,
      }),
    ).toBe('select-static');
    expect(
      fieldControl({
        ...workbench.fields[0]!,
        type: 'select' as const,
        options: 'agents' as const,
      }),
    ).toBe('select-agents');
    expect(
      fieldControl({
        ...workbench.fields[0]!,
        type: 'select' as const,
        options: 'providers' as const,
      }),
    ).toBe('select-providers');
    expect(fieldControl({ ...workbench.fields[0]!, type: 'model' as const })).toBe('model');
    expect(fieldControl({ ...workbench.fields[0]!, type: 'text' as const })).toBe('text');
    // 不支持：敏感、多选、其余动态选项来源、secret / oauth / account。
    expect(fieldControl({ ...workbench.fields[0]!, sensitive: true })).toBeNull();
    expect(fieldControl({ ...workbench.fields[0]!, multiple: true })).toBeNull();
    expect(
      fieldControl({ ...workbench.fields[0]!, type: 'select', options: 'chat-models' }),
    ).toBeNull();
    expect(fieldControl({ ...workbench.fields[0]!, type: 'secret' as const })).toBeNull();
  });
});

describe('readSettingAtPath / seedValues', () => {
  it('reads nested dot paths', () => {
    expect(readSettingAtPath({ taskLoop: { idleWarnAfter: 4 } }, 'taskLoop.idleWarnAfter')).toBe(4);
    expect(readSettingAtPath({ taskLoop: null }, 'taskLoop.idleWarnAfter')).toBeUndefined();
    expect(readSettingAtPath(null, 'workbenchEnabled')).toBeUndefined();
    expect(readSettingAtPath({ a: 1 }, 'a')).toBe(1);
  });

  it('seeds from field.path ?? name; prefill wins and sensitive fields never seed', () => {
    expect(seedValues(workbench, null, { workbenchEnabled: true, other: 1 })).toEqual({
      enabled: true,
    });
    expect(seedValues(workbench, { enabled: false }, { workbenchEnabled: true })).toEqual({
      enabled: false,
    });
    expect(
      seedValues(taskLoop, null, {
        taskLoop: {
          idleGuardEnabled: false,
          idleWarnAfter: 5,
          idleStopAfter: 9,
          idleWindowCalls: 20,
          tokenSoftBudget: 1_000_000,
        },
      }),
    ).toEqual({
      idleGuardEnabled: false,
      idleWarnAfter: 5,
      idleStopAfter: 9,
      idleWindowCalls: 20,
      tokenSoftBudget: 1_000_000,
    });
    expect(
      seedValues(
        taskLoop,
        { stallTimeoutMinutes: 30 },
        {
          taskLoop: { idleWarnAfter: 5, stallTimeoutMinutes: 20 },
        },
      ),
    ).toEqual({ idleWarnAfter: 5, stallTimeoutMinutes: 30 });
    const withSecret = {
      ...workbench,
      fields: [...workbench.fields, { ...workbench.fields[0]!, name: 'apiKey', sensitive: true }],
    };
    expect(Object.keys(seedValues(withSecret, null, { workbenchEnabled: true }))).toEqual([
      'enabled',
    ]);
  });
});

describe('valuesFromState / controlDefault / supportsItem', () => {
  it('falls empty numbers back to the field default and keeps every non-sensitive field', () => {
    expect(valuesFromState(taskLoop, { idleGuardEnabled: true, idleWarnAfter: undefined })).toEqual(
      {
        idleGuardEnabled: true,
        idleWarnAfter: 2,
        idleStopAfter: 3,
        idleWindowCalls: 3,
        tokenSoftBudget: 0,
        stallTimeoutMinutes: 20,
        maxWallMinutes: 240,
      },
    );
    expect(controlDefault(taskLoop.fields[1]!)).toBe(2);
    expect(controlDefault(workbench.fields[0]!)).toBe(false);
    // 没有控件的字段（不支持的类型）不提交。
    const unsupported = {
      ...workbench,
      fields: [
        workbench.fields[0]!,
        {
          ...workbench.fields[0]!,
          name: 'dynamic',
          type: 'select' as const,
          options: 'chat-models' as const,
        },
      ],
    };
    expect(valuesFromState(unsupported, { enabled: true })).toEqual({ enabled: true });
    // 数字框被清空（null）：不回落字段默认值，提交 NaN 交给适配器拒绝并提示。
    const taskConcurrency = getSettingItem('general.task-concurrency')!;
    const cleared = valuesFromState(taskConcurrency, { global: null, perConversation: 12 });
    expect(Number.isNaN(cleared.global as number)).toBe(true);
    expect(cleared.perConversation).toBe(12);
  });

  it('supports the metadata-driven items and the four special-cased ones', () => {
    for (const id of [
      'general.workbench',
      'general.task-loop',
      'general.task-concurrency',
      'general.task-view-mode',
      'models.concurrency',
      'general.launch-at-login',
      'models.widget-review',
      'models.task-engine',
    ]) {
      expect(supportsItem(getSettingItem(id)!), id).toBe(true);
    }
    const withDynamicSelect = {
      ...workbench,
      fields: [
        { ...workbench.fields[0]!, type: 'select' as const, options: 'chat-models' as const },
      ],
    };
    expect(supportsItem(withDynamicSelect)).toBe(false);
  });

  it('concurrency limit: cleared / non-finite input is not backfilled to the field default', () => {
    // min: 1 的字段默认值不能把空输入静默保存成 1：NaN 交给共享校验拒绝并提示。
    expect(concurrencyLimitSubmission(64)).toBe(64);
    expect(concurrencyLimitSubmission(0)).toBe(0);
    expect(concurrencyLimitSubmission(1.5)).toBe(1.5);
    for (const bad of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, '']) {
      expect(Number.isNaN(concurrencyLimitSubmission(bad)), String(bad)).toBe(true);
    }
    const source = readFileSync(new URL('./FieldEditorCard.svelte', import.meta.url), 'utf8');
    expect(source).toContain('concurrencyLimitSubmission(limit)');
    // 通用数字框也不把清空（null）静默补成默认值。
    expect(source).toContain('state[field.name] = numbers[field.name] as never;');
    const limitBlock = source.slice(
      source.indexOf('data-testid={`${testid}-limit`}'),
      source.indexOf("{:else if special && field.name === 'agent'}"),
    );
    expect(limitBlock).toContain('settingFieldHint(item.id, field.name, field.hint)');
  });

  it('uses a pill-style static select for the task view mode and renders it in the card', () => {
    const mode = getSettingItem('general.task-view-mode')!.fields[0]!;
    expect(mode.presentation).toBe('pill');
    expect(fieldControl(mode)).toBe('select-static');
    const source = readFileSync(new URL('./FieldEditorCard.svelte', import.meta.url), 'utf8');
    expect(source).toContain("field.presentation === 'pill'");
    expect(source).toContain('role="radiogroup"');
    expect(source).toContain('aria-checked={selects[field.name] === option.value}');
    expect(source).toContain('onkeydown={(event) => onPillKeydown(event, field, index)}');
  });
});
