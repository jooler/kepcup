import { describe, expect, it } from 'vitest';
import type { ModelInput, ModelOutput } from '@kepcup/shared';
import {
  DECISION_OUTPUT,
  isModelOutputLocked,
  modelDialogInputs,
  modelDialogIssues,
  modelDialogOutputs,
  seedModelDialogIo,
  toggleModelInput,
  toggleModelOutput,
} from './model-capabilities';

describe('编辑模型弹框：输入 / 输出两区草稿', () => {
  it('打开弹框：缺省文本输入 / 文本输出；已存两区声明原样回填', () => {
    expect(seedModelDialogIo(null)).toEqual({ input: ['text'], output: ['text'] });
    expect(seedModelDialogIo({ input: ['text', 'image', 'video'], output: ['text'] })).toEqual({
      input: ['text', 'image', 'video'],
      output: ['text'],
    });
    expect(seedModelDialogIo({ input: ['text', 'image'], output: ['decision'] })).toEqual({
      input: ['text', 'image'],
      output: ['decision'],
    });
  });

  it('旧 capabilities 形状经 shared 迁移归一为两区声明', () => {
    expect(seedModelDialogIo({ capabilities: ['multimodal'] })).toEqual({
      input: ['text', 'image'],
      output: ['text'],
    });
    expect(seedModelDialogIo({ capabilities: ['decision', 'chat'] })).toEqual({
      input: ['text'],
      output: ['decision'],
    });
    expect(seedModelDialogIo({ capabilities: ['embedding'] })).toEqual({
      input: ['text'],
      output: ['vector'],
    });
  });

  it('历史异常混合输出（decision + 其它）按决策优先归一为 [decision]', () => {
    expect(seedModelDialogIo({ input: ['text', 'image'], output: ['decision', 'text'] })).toEqual({
      input: ['text', 'image'],
      output: ['decision'],
    });
  });

  it('输入区始终放开四种类型（视频 / 音频仅元数据也会出现）', () => {
    expect(modelDialogInputs(null)).toEqual(['text', 'image', 'video', 'audio']);
    expect(modelDialogInputs({ builtinCatalog: true })).toEqual([
      'text',
      'image',
      'video',
      'audio',
    ]);
  });

  it('输出区按实例适配器收口', () => {
    expect(modelDialogOutputs({ builtinCatalog: true })).toEqual(['text', 'decision']);
    expect(modelDialogOutputs({ vendor: 'dashscope' })).toEqual([
      'text',
      'vector',
      'rerank',
      'audio',
      'realtime',
      'decision',
    ]);
    expect(modelDialogOutputs({ vendor: 'volcengine' })).toEqual(['text', 'vector', 'decision']);
    expect(modelDialogOutputs({ api: 'anthropic-messages' })).toEqual(['text', 'decision']);
    expect(modelDialogOutputs({ vendor: null, api: 'openai-completions' })).toEqual([
      'text',
      'vector',
      'audio',
      'decision',
    ]);
  });

  it('输入勾选与取消相互独立，不受决策输出影响', () => {
    let inputs: ModelInput[] = ['text'];
    inputs = toggleModelInput(inputs, 'video', true);
    inputs = toggleModelInput(inputs, 'image', true);
    expect(inputs).toEqual(['text', 'image', 'video']);
    // 已勾选决策模型仍可加图片输入
    expect(toggleModelInput(['text'], 'image', true)).toEqual(['text', 'image']);
    expect(toggleModelInput(inputs, 'image', false)).toEqual(['text', 'video']);
  });

  it('勾选决策：清空其它输出；决策在选中时其它输出锁定；取消后恢复可勾选', () => {
    const current: ModelOutput[] = ['text', 'vector'];
    expect(toggleModelOutput(current, DECISION_OUTPUT, true)).toEqual(['decision']);
    expect(isModelOutputLocked(['decision'], 'text')).toBe(true);
    expect(isModelOutputLocked(['decision'], 'decision')).toBe(false);
    expect(toggleModelOutput(['decision'], 'text', true)).toEqual(['decision']);
    expect(toggleModelOutput(['decision'], 'vector', true)).toEqual(['decision']);
    const unlocked = toggleModelOutput(['decision'], DECISION_OUTPUT, false);
    expect(unlocked).toEqual([]);
    expect(isModelOutputLocked(unlocked, 'text')).toBe(false);
    expect(toggleModelOutput(unlocked, 'text', true)).toEqual(['text']);
    // 混合非法形状再勾选其它输出时保持原样（决策优先，交由校验拦截）
    expect(toggleModelOutput(['text', 'decision'], 'text', true)).toEqual(['text', 'decision']);
  });

  it('普通输出勾选与取消保持原有行为', () => {
    expect(toggleModelOutput(['text'], 'vector', true)).toEqual(['text', 'vector']);
    expect(toggleModelOutput(['text', 'vector'], 'text', false)).toEqual(['vector']);
    expect(toggleModelOutput(['text'], 'text', true)).toEqual(['text']);
  });

  it('保存前校验与 shared modelIoIssues 同口径', () => {
    expect(modelDialogIssues(['text'], ['text'])).toEqual([]);
    expect(modelDialogIssues([], ['text'])).toEqual(['inputRequired']);
    expect(modelDialogIssues(['text'], [])).toEqual(['outputRequired']);
    expect(modelDialogIssues(['text'], ['decision', 'text'])).toEqual(['decisionExclusive']);
    expect(modelDialogIssues(['text'], ['realtime', 'text'])).toEqual(['realtimeExclusive']);
  });

  it('实时语音输出互斥：勾选清空其它输出、期间锁定其它输出；历史混合按决策优先/实时语音归一', () => {
    expect(toggleModelOutput(['text', 'audio'], 'realtime', true)).toEqual(['realtime']);
    expect(isModelOutputLocked(['realtime'], 'text')).toBe(true);
    expect(isModelOutputLocked(['realtime'], 'realtime')).toBe(false);
    expect(toggleModelOutput(['realtime'], 'audio', true)).toEqual(['realtime']);
    expect(toggleModelOutput(['realtime'], 'realtime', false)).toEqual([]);
    expect(seedModelDialogIo({ input: ['text', 'audio'], output: ['realtime', 'text'] })).toEqual({
      input: ['text', 'audio'],
      output: ['realtime'],
    });
  });
});
