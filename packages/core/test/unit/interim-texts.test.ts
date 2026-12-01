import { describe, expect, it } from 'vitest';
import { createInterimTexts } from '../../src/dispatch/interim-texts.js';

const NONE = { turn: null, task: null };

describe('createInterimTexts', () => {
  it('没有开场白时，带工具调用的消息结束才投送整段说明', () => {
    const texts = createInterimTexts(8);
    expect(texts.messageEnd('  我先查一下。 ', 'toolUse')).toEqual({
      turn: '我先查一下。',
      task: '我先查一下。',
    });
    expect(texts.messageEnd('   ', 'toolUse')).toEqual(NONE);
    expect(texts.messageEnd('最终回复', 'stop')).toEqual(NONE);
    expect(texts.repeatedFinal()).toBeNull();
    expect(texts.messageEnd('外部引擎没有停止原因', undefined)).toEqual(NONE);
  });

  it('开场白先投，消息结束只补其后新增的文字；任务状态行用全文', () => {
    const texts = createInterimTexts(8);
    expect(texts.preamble('  这个要先看一下文档，请稍等。 ')).toBe('这个要先看一下文档，请稍等。');
    expect(texts.messageEnd('  这个要先看一下文档，请稍等。', 'toolUse')).toEqual({
      turn: null,
      task: '这个要先看一下文档，请稍等。',
    });

    expect(texts.preamble('再看一份。')).toBe('再看一份。');
    expect(texts.messageEnd('再看一份。\n\n顺便核对日期。', 'toolUse')).toEqual({
      turn: '顺便核对日期。',
      task: '再看一份。\n\n顺便核对日期。',
    });
  });

  it('空开场白不投送，结束时照常投送整段', () => {
    const texts = createInterimTexts(8);
    expect(texts.preamble('  \n ')).toBeNull();
    expect(texts.messageEnd('工具调用之后才写的说明', 'toolUse')).toEqual({
      turn: '工具调用之后才写的说明',
      task: '工具调用之后才写的说明',
    });
  });

  it('全文与已投的开场白对不上时补发全文；开场白还在正文里就只补后面', () => {
    const rewritten = createInterimTexts(8);
    expect(rewritten.preamble('我先查一下')).toBe('我先查一下');
    expect(rewritten.messageEnd('另一段完全不同的文字', 'toolUse')).toEqual({
      turn: '另一段完全不同的文字',
      task: '另一段完全不同的文字',
    });

    const extended = createInterimTexts(8);
    expect(extended.preamble('请稍等')).toBe('请稍等');
    expect(extended.messageEnd('好，请稍等。我去查文档。', 'toolUse')).toEqual({
      turn: '我去查文档。',
      task: '好，请稍等。我去查文档。',
    });
  });

  it('开场白投出后消息出错：自动重试的那次开场白不再投送，只补新增的文字', () => {
    const texts = createInterimTexts(8);
    expect(texts.preamble('我拉起一个任务去处理。')).toBe('我拉起一个任务去处理。');
    expect(texts.messageEnd('我拉起一个任务去处理。', 'error')).toEqual(NONE);

    expect(texts.preamble('我拉起个任务处理，有结果告诉你。')).toBeNull();
    expect(texts.messageEnd('我拉起个任务处理，有结果告诉你。\n排队中。', 'toolUse')).toEqual({
      turn: '排队中。',
      task: '我拉起个任务处理，有结果告诉你。\n排队中。',
    });

    expect(texts.preamble('任务派好了，我再查下记录。')).toBe('任务派好了，我再查下记录。');
  });

  it('超长截断（length）与中止同样按没有正常结束处理', () => {
    for (const stopReason of ['length', 'aborted']) {
      const texts = createInterimTexts(8);
      expect(texts.preamble('我先看看。')).toBe('我先看看。');
      expect(texts.messageEnd('我先看看。', stopReason)).toEqual(NONE);
      expect(texts.preamble('我先看看。')).toBeNull();
    }
  });

  it('收不到结束事件（路由切换吞掉出错那次）时，下一条开场白不再投送', () => {
    const texts = createInterimTexts(8);
    expect(texts.preamble('我先看一下文档。')).toBe('我先看一下文档。');
    expect(texts.preamble('我先看一下相关文档。')).toBeNull();
    expect(texts.messageEnd('我先看一下相关文档。', 'toolUse')).toEqual({
      turn: null,
      task: '我先看一下相关文档。',
    });
    expect(texts.preamble('还差一份。')).toBe('还差一份。');
  });

  it('没投过开场白的出错消息不影响下一次重试', () => {
    const texts = createInterimTexts(8);
    expect(texts.messageEnd('', 'error')).toEqual(NONE);
    expect(texts.preamble('我先查一下。')).toBe('我先查一下。');
  });

  it('重试再次出错时仍保持抑制', () => {
    const texts = createInterimTexts(8);
    expect(texts.preamble('我先查一下。')).toBe('我先查一下。');
    expect(texts.messageEnd('我先查一下。', 'error')).toEqual(NONE);
    expect(texts.messageEnd('', 'error')).toEqual(NONE);
    expect(texts.preamble('我先查一下。')).toBeNull();
  });

  it('同一条消息的开场白和补发只占 1 条额度；超限的下一条连补发也不投', () => {
    const texts = createInterimTexts(1);
    expect(texts.preamble('我先查一下。')).toBe('我先查一下。');
    expect(texts.messageEnd('我先查一下。\n顺便核对日期。', 'toolUse')).toEqual({
      turn: '顺便核对日期。',
      task: '我先查一下。\n顺便核对日期。',
    });
    expect(texts.preamble('再看一份。')).toBeNull();
    expect(texts.messageEnd('再看一份。\n还有。', 'toolUse')).toEqual({
      turn: null,
      task: '再看一份。\n还有。',
    });
  });

  it('没有额度时，没投出的开场白整段都不进对话', () => {
    const texts = createInterimTexts(0);
    expect(texts.preamble('我先查一下。')).toBeNull();
    expect(texts.messageEnd('我先查一下。\n还有。', 'toolUse')).toEqual({
      turn: null,
      task: '我先查一下。\n还有。',
    });
  });

  it('先投开场白再以 stop 结束且逐字相同：记为已经发出的最终回复', () => {
    const texts = createInterimTexts(8);
    expect(texts.preamble('没有待提交文件')).toBe('没有待提交文件');
    expect(texts.messageEnd('没有待提交文件', 'stop')).toEqual(NONE);
    expect(texts.repeatedFinal()).toBe('没有待提交文件');
  });

  it('工具调用那条的开场白不抑制下一次碰巧相同的最终回复', () => {
    const texts = createInterimTexts(8);
    expect(texts.preamble('我先查一下。')).toBe('我先查一下。');
    expect(texts.messageEnd('我先查一下。', 'toolUse').turn).toBeNull();
    expect(texts.repeatedFinal()).toBeNull();
    expect(texts.messageEnd('我先查一下。', 'stop')).toEqual(NONE);
    expect(texts.repeatedFinal()).toBeNull();
  });

  it('开场白被抑制后的 stop 不算已经发给用户', () => {
    const texts = createInterimTexts(8);
    expect(texts.preamble('我先查一下。')).toBe('我先查一下。');
    expect(texts.messageEnd('我先查一下。', 'error')).toEqual(NONE);
    expect(texts.preamble('我先查一下。')).toBeNull();
    expect(texts.messageEnd('我先查一下。', 'stop')).toEqual(NONE);
    expect(texts.repeatedFinal()).toBeNull();
  });

  it('D147 P2: max=0 抑制全部对话轮工具旁文字并计数，同时保留任务状态更新', () => {
    const texts = createInterimTexts(0);
    expect(texts.preamble('我先查一下。')).toBeNull();
    expect(texts.messageEnd('我先查一下。\n补充说明。', 'toolUse')).toEqual({
      turn: null,
      task: '我先查一下。\n补充说明。',
    });
    expect(texts.droppedCount()).toBe(1);

    expect(texts.messageEnd('第二轮工具前思考', 'toolUse')).toEqual({
      turn: null,
      task: '第二轮工具前思考',
    });
    expect(texts.droppedCount()).toBe(2);
    expect(texts.messageEnd('最终答复', 'stop')).toEqual(NONE);
    expect(texts.repeatedFinal()).toBeNull();
  });
});
