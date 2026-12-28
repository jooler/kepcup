/**
 * 手机号输入规范化与校验（KepCup Connect 手机验证码登录）：
 * - 去掉空格 / 连字符 / 括号（允许 `+86 138-0000-0000` 这类输入）；
 * - 11 位大陆手机号自动补 `+86`；
 * - 校验 E.164：`^\+[1-9][0-9]{6,14}$`。
 */

const STRIP_PATTERN = /[\s\-()]/g;
const MAINLAND_MOBILE_PATTERN = /^1[3-9]\d{9}$/;
const E164_PATTERN = /^\+[1-9][0-9]{6,14}$/;

export function normalizePhoneInput(raw: string): string {
  const compact = raw.replace(STRIP_PATTERN, '');
  if (MAINLAND_MOBILE_PATTERN.test(compact)) return `+86${compact}`;
  return compact;
}

export function isValidE164Phone(phone: string): boolean {
  return E164_PATTERN.test(phone);
}
