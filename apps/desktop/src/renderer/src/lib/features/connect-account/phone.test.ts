import { describe, expect, it } from 'vitest';
import { isValidE164Phone, normalizePhoneInput } from './phone';

describe('Connect 手机号输入规范化', () => {
  it('去空格 / 连字符 / 括号', () => {
    expect(normalizePhoneInput('+86 138-0000-0000')).toBe('+8613800000000');
    expect(normalizePhoneInput(' 138 0000 0000 ')).toBe('+8613800000000');
    expect(normalizePhoneInput('+1 (415) 555-0123')).toBe('+14155550123');
  });

  it('11 位大陆手机号自动补 +86', () => {
    expect(normalizePhoneInput('13800000000')).toBe('+8613800000000');
    expect(normalizePhoneInput('138-0000-0000')).toBe('+8613800000000');
  });

  it('不以 1 开头或长度不符的输入不自动补 +86', () => {
    expect(normalizePhoneInput('23800000000')).toBe('23800000000');
    expect(normalizePhoneInput('1380000000')).toBe('1380000000');
    expect(normalizePhoneInput('')).toBe('');
  });

  it('校验 E.164（^\\+[1-9][0-9]{6,14}$）', () => {
    expect(isValidE164Phone('+8613800000000')).toBe(true);
    expect(isValidE164Phone('+14155550123')).toBe(true);
    expect(isValidE164Phone('13800000000')).toBe(false);
    expect(isValidE164Phone('+0123456789')).toBe(false);
    expect(isValidE164Phone('+12345')).toBe(false);
    expect(isValidE164Phone('+1234567890123456')).toBe(false);
    expect(isValidE164Phone('+8613800000000x')).toBe(false);
  });
});
