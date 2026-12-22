/**
 * SSH 远程命令的只读分级（docs/design/65-ssh-ops.md §9.1）。
 *
 * 与本地「只读命令白名单」同一思路（fail closed）：只有能静态证明「纯只读、
 * 无写入 / 无进程控制 / 无提权 / 无网络 / 无内联代码执行」的远程命令才判为
 * readOnly，其余一律回到逐次审批卡。判据基于 bash-parser 的语法树解析，宁可
 * 漏判（退回审批）也不误判：
 *
 * - 支持 `;` / `&&` / `||` / 管道、`2>/dev/null`、`2>&1` 与只读的命令替换
 *   `$(...)` / 反引号（递归校验其中的命令）；
 * - 拒绝变量展开 / 算术展开 / 进程替换 / 重定向写文件 / 后台执行 / 子 shell /
 *   复合语句 / 赋值前缀 / 未加引号的 `#` 与换行 / heredoc；
 * - 命令名与关键参数走保守白名单：find 拒绝 -exec/-delete 等，sort 拒绝 -o，
 *   awk 拒绝 system/getline/管道/输出重定向/-f，unzip 只允许列出 / 测试归档，
 *   java/node/python 等只允许版本探针。
 */

import parse from 'bash-parser';

export interface SshReadOnlyVerdict {
  readOnly: boolean;
  /** 不通过时的短标签（供测试 / 审计排查，不是用户文案）。 */
  reason?: string;
}

/** 递归深度上限：极端嵌套命令替换直接退回审批。 */
const MAX_EXPANSION_DEPTH = 8;

/** 纯只读的常规命令名（参数安全限制见 DANGEROUS_OPTIONS / 专属校验）。 */
const SAFE_COMMANDS: ReadonlySet<string> = new Set([
  'ls',
  'pwd',
  'cat',
  'tac',
  'head',
  'tail',
  'wc',
  'file',
  'stat',
  'du',
  'df',
  'free',
  'ps',
  'pgrep',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'find',
  'tree',
  'echo',
  'printf',
  'true',
  'false',
  'dirname',
  'basename',
  'realpath',
  'readlink',
  'uname',
  'whoami',
  'id',
  'uptime',
  'w',
  'who',
  'which',
  'whereis',
  'type',
  'cut',
  'tr',
  'sort',
  'uniq',
  'column',
  'fold',
  'rev',
  'paste',
  'join',
  'comm',
  'diff',
  'cmp',
  'nl',
  'md5sum',
  'sha1sum',
  'sha224sum',
  'sha256sum',
  'sha384sum',
  'sha512sum',
  'cksum',
  'sum',
  'b2sum',
  'strings',
  'hexdump',
  'od',
  'base64',
]);

/**
 * 会导致写入 / 执行 / 长驻的选项（与本地 allowlist 同一 `isDangerousOption` 判据）。
 * 只列需要限制的命令；未列出的纯输出命令没有写文件选项。
 */
const DANGEROUS_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  find: [
    '-exec',
    '-execdir',
    '-ok',
    '-okdir',
    '-delete',
    '-fls',
    '-fprint',
    '-fprint0',
    '-fprintf',
  ],
  sort: ['-o', '--output', '--compress-program', '-T', '--temporary-directory'],
  tree: ['-o', '--out', '-R'],
  rg: ['--pre', '--pre-glob'],
  file: ['-C', '--compile'],
  // `tail -f` 会挂住直到超时；长驻读取不算安全的只读查询。
  tail: ['-f', '--follow', '-F', '--retry'],
};

/**
 * 参数展开成额外选项有风险的命令：通配符 / 花括号展开可能把文件名拆成 `-o`、
 * `-f`、`--pre` 之类选项（或让 unzip / uniq 多出输出参数），这些命令只要参数里
 * 出现通配符就退回审批。
 */
const NO_GLOB_ARG_COMMANDS: ReadonlySet<string> = new Set([
  ...Object.keys(DANGEROUS_OPTIONS),
  'uniq',
  'unzip',
  'awk',
]);

/** 通配符（`*` / `?` / `[...]`）——解析器不展开，真实 shell 会。 */
const GLOB_CHARS = /[*?[\]]/;

/**
 * 无空白的花括号展开（`{a,b}` / `{1..3}`）：真实 shell 会把一个词拆成多个参数，
 * 例如 `sort {-o/tmp/x,/tmp/a}`。带空白的程序（awk `{print $1, $2}`）在被引号
 * 包住时是单个词，不会展开——按无空白形式保守识别。
 */
const BRACE_EXPANSION = /\{[^{}\s]*(?:,|\.\.)[^{}\s]*\}/;

/** 只允许版本探针（精确参数集，额外参数一律不认）的命令。 */
const VERSION_PROBES: Readonly<Record<string, ReadonlySet<string>>> = {
  node: new Set(['--version', '-v']),
  npm: new Set(['--version', '-v']),
  python: new Set(['--version', '-V']),
  python3: new Set(['--version', '-V']),
  pip: new Set(['--version']),
  pip3: new Set(['--version']),
  tsc: new Set(['--version']),
  eslint: new Set(['--version']),
  prettier: new Set(['--version']),
  ruby: new Set(['--version']),
  php: new Set(['--version']),
  java: new Set(['-version', '--version', '-fullversion', '-showversion']),
};

/** awk 程序里拒绝的标识符（可在 awk 内执行命令、读写额外文件或加载扩展）。 */
const FORBIDDEN_AWK_WORDS: ReadonlySet<string> = new Set([
  'system',
  'getline',
  'close',
  'fflush',
  'nextfile',
]);

/** 控制字符（`\t` 之外）与换行：不做跨行解析，直接退回审批。 */
function hasControlChars(command: string): boolean {
  for (let index = 0; index < command.length; index += 1) {
    const code = command.charCodeAt(index);
    if (code === 0x09) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** 没有加引号的 `#`：bash-parser 会把它当注释（连 `cat a#b` 也会截断），退回审批。 */
function hasUnquotedHash(command: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        index += 1;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\') {
      index += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '#') return true;
  }
  return false;
}

interface WordNode {
  type: string;
  text?: string;
  expansion?: Array<Record<string, unknown>>;
}

interface RedirectNode extends WordNode {
  op?: { text?: string; type?: string };
  file?: WordNode;
  numberIo?: { text?: string };
}

/** 只放行写向 `/dev/null` 的重定向与 fd 复制（`2>&1` / `>&2`）。 */
function checkRedirect(node: RedirectNode): string | null {
  const file = node.file;
  if (file === undefined || file.type !== 'Word' || typeof file.text !== 'string') {
    return 'redirect without literal target';
  }
  if (Array.isArray(file.expansion) && file.expansion.length > 0) {
    return 'redirect target expansion';
  }
  const ioNumber = node.numberIo?.text;
  if (ioNumber !== undefined && !/^\d+$/.test(ioNumber)) return 'invalid io number';
  const opText = node.op?.text ?? '';
  const opType = node.op?.type ?? '';
  // `2>/dev/null` / `>/dev/null`：丢弃输出。
  if ((opText === '>' || opType === 'great') && file.text === '/dev/null') return null;
  // `2>&1` / `>&2` / `>&-`：fd 复制。
  if (
    (opText === '>&' || opType === 'greatand') &&
    (/^\d+$/.test(file.text) || file.text === '-')
  ) {
    return null;
  }
  return `redirect not allowed: ${opText || opType}`;
}

function checkWord(word: unknown, depth: number): string | null {
  const w = word as WordNode | undefined;
  if (w === undefined || typeof w !== 'object' || w.type !== 'Word') return 'unsupported word';
  if (typeof w.text !== 'string') return 'word without text';
  const expansions = Array.isArray(w.expansion) ? w.expansion : [];
  for (const expansion of expansions) {
    if (expansion['type'] !== 'CommandExpansion') {
      return `expansion not allowed: ${String(expansion['type'] ?? 'unknown')}`;
    }
    const commandAst = expansion['commandAST'];
    if (commandAst === null || typeof commandAst !== 'object') {
      return 'command expansion without AST';
    }
    if (depth >= MAX_EXPANSION_DEPTH) return 'command expansion nested too deep';
    const nested = walkNode(commandAst, depth + 1);
    if (nested !== null) return `command substitution: ${nested}`;
  }
  return null;
}

/**
 * 是否命中危险选项（保守，fail closed）：
 * - 长选项按 GNU 缩写口径判定（`--o` / `--ou` / `--out` 都是 `--output` 的前缀）；
 * - 短选项按选项簇逐字母判定（`tail -nf` / `sort -uo` 都含危险字母）；
 * - 单短横长选项（find `-delete` 等）按前缀 / 缩写判定。
 */
function matchesDangerousOption(arg: string, option: string): boolean {
  if (arg === '--' || arg === '-') return false;
  if (option.startsWith('--')) {
    if (!arg.startsWith('--')) return false;
    const name = arg.split('=', 1)[0] ?? arg;
    if (name.length < 3) return false;
    return option === name || option.startsWith(name) || name.startsWith(option);
  }
  if (option.length === 2) {
    if (!arg.startsWith('-') || arg.startsWith('--')) return false;
    return arg.slice(1).includes(option[1]!);
  }
  if (!arg.startsWith('-') || arg.startsWith('--')) return false;
  if (arg === option || arg.startsWith(option)) return true;
  return arg.length >= 3 && option.startsWith(arg);
}

function checkDangerousOptions(command: string, args: readonly string[]): string | null {
  const dangerous = DANGEROUS_OPTIONS[command];
  if (dangerous === undefined) return null;
  for (const arg of args) {
    if (dangerous.some((option) => matchesDangerousOption(arg, option))) {
      return `dangerous option: ${command} ${arg}`;
    }
  }
  return null;
}

/** 去掉引号字符串后检查 awk 程序：拒绝管道 / 输出重定向 / system / getline 等。 */
function checkAwkProgram(program: string): string | null {
  let index = 0;
  while (index < program.length) {
    const ch = program[index]!;
    if (ch === '"') {
      index += 1;
      let closed = false;
      while (index < program.length) {
        const inner = program[index]!;
        if (inner === '\\') {
          index += 2;
          continue;
        }
        if (inner === '"') {
          closed = true;
          index += 1;
          break;
        }
        index += 1;
      }
      if (!closed) return 'unterminated awk string';
      continue;
    }
    if (ch === '\\') {
      index += 2;
      continue;
    }
    if (ch === '|' || ch === '>' || ch === '`' || ch === '@') {
      return `awk program uses ${ch}`;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = index;
      index += 1;
      while (index < program.length && /[A-Za-z0-9_]/.test(program[index]!)) index += 1;
      const word = program.slice(start, index);
      if (FORBIDDEN_AWK_WORDS.has(word)) return `awk program uses ${word}`;
      continue;
    }
    index += 1;
  }
  return null;
}

function checkAwk(args: readonly string[]): string | null {
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (GLOB_CHARS.test(arg)) return `awk option glob: ${arg}`;
    if (arg === '--') {
      index += 1;
      break;
    }
    if (arg === '-F' || arg === '--field-separator') {
      if (index + 1 >= args.length) return 'awk missing field separator';
      if (GLOB_CHARS.test(args[index + 1]!)) return 'awk option glob';
      index += 2;
      continue;
    }
    if (arg.startsWith('-F') && arg.length > 2) {
      index += 1;
      continue;
    }
    if (arg.startsWith('--field-separator=')) {
      index += 1;
      continue;
    }
    if (arg.startsWith('-')) return `awk option not allowed: ${arg}`;
    break;
  }
  if (index >= args.length) return 'awk missing program';
  const program = args[index]!;
  const programReason = checkAwkProgram(program);
  if (programReason !== null) return programReason;
  // gawk / mawk 允许程序之后继续出现选项（`awk '' -e 'BEGIN{system(...)}'`）：
  // 程序之后任何以 `-` 开头的参数、或会展开成选项的通配符参数一律拒绝。
  for (const operand of args.slice(index + 1)) {
    if (operand.startsWith('-')) return `awk option after program: ${operand}`;
    if (GLOB_CHARS.test(operand)) return `awk operand glob: ${operand}`;
  }
  return null;
}

function checkUnzip(args: readonly string[]): string | null {
  let listing = false;
  let operands = 0;
  for (const arg of args) {
    if (arg.startsWith('-')) {
      // 只允许列出 / 测试归档（-l / -v / -t，可带 -q 静默）；解压（-d 等）拒绝。
      if (!/^-[lvqt]+$/.test(arg)) return `unzip option not allowed: ${arg}`;
      if (/[lvt]/.test(arg)) listing = true;
      continue;
    }
    operands += 1;
  }
  if (!listing) return 'unzip without listing flag';
  if (operands === 0) return 'unzip missing archive';
  return null;
}

/** 位置参数写文件的命令：uniq [INPUT [OUTPUT]] 只允许最多一个位置参数。 */
function checkUniq(args: readonly string[]): string | null {
  let positionals = 0;
  let afterDoubleDash = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('-') && arg !== '-') {
      // -f / -s / -w 取一个值（保守跳过），其余选项无值。
      if (['-f', '-s', '-w'].includes(arg)) index += 1;
      continue;
    }
    positionals += 1;
  }
  return positionals <= 1 ? null : 'uniq with output file operand';
}

function checkSimpleCommand(name: string, args: readonly string[]): string | null {
  if (args.some((arg) => arg === '<<' || arg === '<<-' || arg.startsWith('<<<'))) {
    return 'heredoc';
  }
  if (SAFE_COMMANDS.has(name)) {
    if (name === 'uniq') return checkUniq(args);
    return checkDangerousOptions(name, args);
  }
  if (name === 'awk') return checkAwk(args);
  if (name === 'unzip') return checkUnzip(args);
  const versionFlags = VERSION_PROBES[name];
  if (versionFlags !== undefined) {
    if (args.length === 0 || !args.every((arg) => versionFlags.has(arg))) {
      return `not a version probe: ${name}`;
    }
    return null;
  }
  return `command not allowlisted: ${name}`;
}

function walkNode(node: unknown, depth: number): string | null {
  if (node === null || typeof node !== 'object') return 'unsupported syntax node';
  const n = node as Record<string, unknown>;
  switch (n['type']) {
    case 'Script':
    case 'CompoundList':
    case 'Pipeline': {
      const commands = n['commands'];
      if (!Array.isArray(commands) || commands.length === 0) return 'empty command list';
      for (const child of commands) {
        const reason = walkNode(child, depth);
        if (reason !== null) return reason;
      }
      return null;
    }
    case 'LogicalExpression': {
      const left = walkNode(n['left'], depth);
      if (left !== null) return left;
      return walkNode(n['right'], depth);
    }
    case 'Command': {
      if (n['async'] === true) return 'background execution';
      if (n['bang'] === true) return 'negated command';
      const prefix = n['prefix'];
      if (Array.isArray(prefix) && prefix.length > 0) return 'assignment or redirect prefix';
      const nameNode = n['name'] as WordNode | undefined;
      if (nameNode === undefined || nameNode.type !== 'Word' || typeof nameNode.text !== 'string') {
        return 'command without literal name';
      }
      if (Array.isArray(nameNode.expansion) && nameNode.expansion.length > 0) {
        return 'command name expansion';
      }
      const name = nameNode.text;
      if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(name)) return 'non-literal command name';
      const args: string[] = [];
      const suffix = n['suffix'];
      if (suffix !== undefined && !Array.isArray(suffix)) return 'unsupported command suffix';
      for (const item of (suffix ?? []) as unknown[]) {
        const w = item as Record<string, unknown>;
        if (w['type'] === 'Redirect') {
          const reason = checkRedirect(item as RedirectNode);
          if (reason !== null) return reason;
          continue;
        }
        const reason = checkWord(item, depth);
        if (reason !== null) return reason;
        args.push((item as WordNode).text!);
      }
      for (const arg of args) {
        if (BRACE_EXPANSION.test(arg)) return `brace expansion: ${arg}`;
        if (NO_GLOB_ARG_COMMANDS.has(name) && name !== 'awk' && GLOB_CHARS.test(arg)) {
          return `glob argument for ${name}: ${arg}`;
        }
      }
      return checkSimpleCommand(name, args);
    }
    default:
      return `unsupported shell construct: ${String(n['type'] ?? 'unknown')}`;
  }
}

/**
 * 判断一条 SSH 远程命令是否可静态证明为纯只读。失败 / 歧义一律 `readOnly: false`
 * （调用方退回逐次审批卡，fail closed）。
 */
export function sshReadOnlyCommandVerdict(command: string): SshReadOnlyVerdict {
  if (command.trim().length === 0) return { readOnly: false, reason: 'empty command' };
  if (hasControlChars(command)) return { readOnly: false, reason: 'control character or newline' };
  if (hasUnquotedHash(command)) return { readOnly: false, reason: 'unquoted # comment' };
  let ast: unknown;
  try {
    ast = parse(command);
  } catch {
    return { readOnly: false, reason: 'unparseable command' };
  }
  const reason = walkNode(ast, 0);
  return reason === null ? { readOnly: true } : { readOnly: false, reason };
}
