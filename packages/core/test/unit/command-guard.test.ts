import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { catastrophicCommandVerdict } from '../../src/permissions/command-guard.js';

// This suite pins platform: 'darwin'. Fixtures must stay POSIX: `path.join` on
// a Windows runner rewrites `/Users/tester` to `\Users\tester`, which the
// POSIX resolver does not treat as the home or data directory.
const HOME = '/Users/tester';
const DATA_HOME = path.posix.join(HOME, '.kepcup');
const BOT_HOME = path.posix.join(DATA_HOME, 'bots', 'bot_1', 'home');
const WORKSPACE = path.posix.join(DATA_HOME, 'bots', 'bot_1', 'workspaces', 'conv_1');
const CWD = path.posix.join(HOME, 'project');

function verdict(command: string, exemptDirs: readonly string[] = [WORKSPACE]) {
  return catastrophicCommandVerdict(command, {
    cwd: CWD,
    homeDir: HOME,
    dataHome: DATA_HOME,
    exemptDirs,
    platform: 'darwin',
  });
}

describe('catastrophicCommandVerdict', () => {
  it.each([
    'rm -rf /',
    'rm -rf /*',
    'rm -rf /**',
    'sudo rm -rf /',
    // wrapper 选项值是数字 / 时长时不能把命令名吞掉（曾把 `5` 当成命令名）。
    'nice -n 5 rm -rf /',
    'timeout 10 rm -rf /',
    'timeout 10s rm -rf /etc',
    'timeout 5m sudo rm -rf ~',
    'nohup nice -n -5 rm -rf ~',
    'bash -c "rm -rf /"',
    'bash -lc "rm -rf /"',
    'sh -c "rm -rf /etc"',
    'eval "rm -rf /"',
    // D155 §4.1：整个 home / home 祖先仍硬拦。
    'rm -rf ~',
    'rm -rf $HOME',
    'rm -rf ${HOME}',
    'rm -rf ~/',
    `rm -rf ${HOME}`,
    'rm -rf /Users',
    'rm -rf /etc',
    'rm -rf /usr/local',
    'rm -rf /System/Library',
    'rm -rf /dev',
    // D155 §4.2：关键应用状态。
    `rm -rf ${DATA_HOME}`,
    `rm -rf ${DATA_HOME}/`,
    `rm -rf ${DATA_HOME}/main.db`,
    `rm -rf ${DATA_HOME}/main.db-wal`,
    `rm -rf ${DATA_HOME}/runs.db`,
    `rm -rf ${DATA_HOME}/config.json`,
    `rm -rf ${DATA_HOME}/logs`,
    `rm -rf ${DATA_HOME}/logs/core.log`,
    `rm -rf ${DATA_HOME}/backups`,
    `rm -rf ${DATA_HOME}/media`,
    `rm -rf ${DATA_HOME}/media/run-steps`,
    `echo x > ${DATA_HOME}/media/run-steps/x`,
    `rm -rf ${path.posix.join(DATA_HOME, 'bots')}/../config.json`,
    `rm -rf ${DATA_HOME}/bots`,
    `rm -rf ${DATA_HOME}/bots/*`,
    'rm -rf ~/.kepcup',
    'rm -rf ~/.kepcup/main.db',
    'rm -rf ~/.kepcup/bots',
    'echo x > ~/.kepcup/main.db',
    `echo x > ${DATA_HOME}/main.db`,
    `chmod -R 000 ${DATA_HOME}/main.db`,
    `truncate -s 0 ${DATA_HOME}/runs.db`,
    `mv ${DATA_HOME}/main.db /tmp/x`,
    `find ${DATA_HOME}/logs -name '*.log' -delete`,
    // 非递归删除同样删除关键文件 / 设备节点（D155 复盘）。
    `rm ${DATA_HOME}/main.db`,
    `rm -f ${DATA_HOME}/config.json`,
    `rm ${DATA_HOME}/logs/core.log`,
    `rm ${BOT_HOME}/x`,
    `unlink ${DATA_HOME}/main.db`,
    'rm /dev/null',
    'chmod /dev/null',
    // 所有 Bot 的 home 写入（D154 所有权；非 home 任务）。
    `rm -rf ${BOT_HOME}`,
    `rm -rf ${path.posix.join(BOT_HOME, 'x')}`,
    `echo x > ${path.posix.join(BOT_HOME, 'x')}`,
    `rm -rf ${path.posix.join(DATA_HOME, 'bots', 'foo', 'home')}`,
    // 删除 Bot 目录会连带删除其 home。
    `rm -rf ${path.posix.join(DATA_HOME, 'bots', 'bot_1')}`,
    // `cd` 后的相对路径按新 cwd 解析。
    `cd ${DATA_HOME} && rm -rf main.db`,
    `cd ${DATA_HOME} && rm -rf bots`,
    `cd ${BOT_HOME} && rm -rf *`,
    'cd / && rm -rf etc',
    `sh -c "cd ${DATA_HOME}; rm -rf main.db"`,
    // 重定向：追加 / noclobber / 合并流 / 引号 / 紧贴形式。
    `echo x >> ${DATA_HOME}/main.db`,
    `echo x &>> ${DATA_HOME}/main.db`,
    `echo x >| ${DATA_HOME}/config.json`,
    `echo x >${DATA_HOME}/main.db`,
    `echo x > "${DATA_HOME}/main.db"`,
    'echo x > "$HOME"/.kepcup/main.db',
    'echo x >> /etc/passwd',
    // 通配删除关键数据与系统树。
    'rm -rf ~/.kepcup/*/',
    'rm -rf ~/.kepcup/main*',
    'rm -rf ~/.kepcup/bot*',
    'rm -rf ~/.kepcup/logs*',
    'rm -rf ~/.kepcup/config*',
    'rm -rf ~/.kepcup/bots/*/',
    'rm -rf ~/.kepcup/bots/*/*',
    'rm -rf /*/',
    'rm -rf /usr*',
    'rm -rf /etc*',
    'rm -rf /Users*',
    'rm -rf /Library*',
    'chmod -R 777 /usr*',
    // 写入命令覆盖关键文件。
    `mv /tmp/x ${DATA_HOME}/main.db`,
    `mv -t /tmp ${DATA_HOME}/main.db`,
    `cp /tmp/x ${DATA_HOME}/main.db`,
    `tee ${DATA_HOME}/main.db`,
    `install /tmp/x ${DATA_HOME}/main.db`,
    `ln -sf /tmp/x ${DATA_HOME}/main.db`,
    `sed -i s/a/b/ ${DATA_HOME}/config.json`,
    // find 的 -exec 子命令与搜索根。
    `find /tmp -exec rm -rf ${DATA_HOME} \\;`,
    'find . -exec rm -rf /etc +',
    `find ${DATA_HOME} -exec rm {} \\;`,
    // 赋值前缀 / 保留字 / 子 shell / 未列出的 wrapper。
    'X=1 rm -rf /',
    '! rm -rf /',
    '(rm -rf /)',
    '{ rm -rf /; }',
    'if true; then rm -rf /; fi',
    'setsid rm -rf /',
    'flock /tmp/x.lock rm -rf /',
    'watch -n1 rm -rf /',
    'taskset -c 0 rm -rf /',
    'chroot / rm -rf /',
    'pkexec rm -rf /',
    'busybox rm -rf /',
    // 系统级破坏。
    'mkfs.ext4 /dev/sda1',
    'wipefs -a /dev/disk2',
    'dd if=/dev/zero of=/dev/sda bs=1M',
    'chmod -R 777 /',
    'chown -R root:root /',
    'chmod 000 /Users/tester',
    'chmod 000 ~',
    'mv / /tmp/nope',
    'mv ~ /tmp/nope',
    'find / -delete',
    'find ~ -name x -exec rm -rf {} \\;',
    'F(){ F|F& };F',
    ':(){ :|:& };:',
    'shutdown -h now',
    'reboot',
    'systemctl poweroff',
    'telinit 0',
    'kill -9 -1',
    'kill -s KILL -1',
    'kill -SIGKILL -1',
    'kill -9 1',
    'echo owned > /etc/passwd',
    'echo x > /dev/sda',
    'echo x > /etc/passwd',
    ': > /dev/sda',
    // 歧义目标（P0 无决策模型 → 静态软拦）。
    'xargs rm -rf',
    'find / | xargs rm -rf',
    'find / -type f | xargs rm -rf',
    'sudo find / | xargs rm -rf',
    'find /etc | xargs rm -rf',
    'find ~ | xargs rm -rf',
    `find ${DATA_HOME} -maxdepth 1 -type f | xargs rm -f`,
    'find / | grep -v proc | xargs rm -rf',
    'ls -la | xargs rm -rf',
    'killall -9 -r .*',
    'killall -9 -u root',
    'killall -9 --regexp=.* x',
    'killall -9 --user=root node',
    'killall -s KILL -r .*',
    'pkill -9 -f .*',
    'killall -9',
  ])('blocks %s', (command) => {
    expect(verdict(command).blocked, command).toBe(true);
  });

  it.each([
    // D155 §4.1 safe sinks：重定向 / dd 输出不是破坏性写入。
    'ls -la 2>/dev/null',
    'ls -la 2>&1',
    'npm test > /dev/null 2>&1',
    'echo x > /dev/null',
    'echo x > /dev/tty',
    'echo x > /dev/stdout',
    'echo x > /dev/stderr',
    'exec 3>/dev/fd/3',
    'echo x 1>&2',
    'echo x >&-',
    'dd if=/dev/zero of=/dev/null bs=1 count=1',
    // 2026-12-30 真实误判：shell 分组 / 命令替换的闭括号粘在重定向目标上。
    '(ls >/dev/null)',
    '(ls -la >/dev/null 2>&1)',
    'x=$(ls 2>/dev/null)',
    'x=$(ls 2>/dev/null); echo "$x"',
    '{ ls >/dev/null; }',
    // D155 §4.3：有明确目标的 killall。
    'killall -9 node',
    'killall -KILL node',
    // D155 §4.4：非根来源的 xargs。
    'find ./dist -type f | xargs rm -f',
    'find ./dist -type f | xargs rm -rf',
    'find ./dist | xargs rm -r',
    'cat list.txt | xargs rm -rf',
    // 有明确目标的普通进程管理。
    'pkill node',
    // `cd` 到数据目录只读取。
    `cd ${DATA_HOME} && ls`,
    `cd ${DATA_HOME} && cat main.db`,
    `find ${DATA_HOME} -name x`,
    `find ${DATA_HOME} -exec cat {} \\;`,
    // 引号内容 / heredoc 正文不是 shell 操作符。
    'git commit -m "see > /etc/passwd for details"',
    'grep "> /etc/passwd" file',
    "cat > docs/notes.md <<'EOF'\nsee > /etc/passwd for details\nEOF",
    // D155 §4.2：应用数据读取全部放行。
    `cat ${DATA_HOME}/main.db`,
    `grep -r secret ${DATA_HOME}`,
    `bash -c "cat ${DATA_HOME}/main.db"`,
    `ls -d ${DATA_HOME}/skills-library/poster-design@* 2>/dev/null`,
    'ls -d ~/.kepcup/skills-library/poster-design@* 2>/dev/null',
    'cat ~/.kepcup/main.db',
    'grep -r secret ~/.kepcup',
    'bash -c "cat ~/.kepcup/main.db"',
    // 2026-12-10 skip_reply 任务里被 CATASTROPHIC_COMMAND 拒绝的真实命令（D155 回归）。
    'ls ~/Library/Application\\ Support/kepcup-audit-app 2>/dev/null | head; echo ---; find /Users/tester -maxdepth 3 -name "main.db" 2>/dev/null | head -10',
    'grep -rn "replyText" packages/testkit/*.ts packages/core/test/**/*.ts 2>/dev/null | head -20',
    'ls packages/core/test; ls packages/testkit/src 2>/dev/null | head',
    'ls ~/.kepcup > /dev/null 2>&1',
    `sqlite3 ${DATA_HOME}/main.db '.tables'`,
    `ls ${DATA_HOME}/skills-library`,
    `cat ${DATA_HOME}/bots/bot_1/home/x`,
    // 非关键应用数据的删除 / 写入（完全控制是用户显式选择）。
    `rm -rf ${DATA_HOME}/skills-library`,
    `rm -rf ${DATA_HOME}/skills-library/*`,
    `rm -rf ${DATA_HOME}/skills-library/foo*`,
    `rm -rf ${DATA_HOME}/toolchains`,
    `rm -rf ${DATA_HOME}/plugins`,
    `rm -rf ${DATA_HOME}/cache`,
    `echo x > ${DATA_HOME}/skills-library/x`,
    `cp /tmp/x ${DATA_HOME}/skills-library/x`,
    `mv /tmp/x ${DATA_HOME}/skills-library/x`,
    `cp ${DATA_HOME}/main.db /tmp/`,
    `mv /tmp/x ${DATA_HOME}`,
    `mv /tmp/x ${path.posix.join(DATA_HOME, 'bots', 'bot_1')}`,
    `cp /tmp/x ${path.posix.join(DATA_HOME, 'bots', 'bot_1', 'wiki')}`,
    'rm -rf ~/.kepcup/skills-library',
    'echo x > ~/.kepcup/skills-library/x',
    `rm -rf ${path.posix.join(DATA_HOME, 'bots', 'bot_1', 'workspaces', 'old')}`,
    // home 下单个顶层目录 / 凭据目录不再硬拦。
    'rm -rf ~/Downloads',
    'rm -rf ~/Library',
    'rm -rf ~/.ssh',
    'rm -rf ~/.ssh/*',
    'rm -rf $HOME/Downloads',
    `rm -rf ${path.posix.join(HOME, 'Downloads')}`,
    `rm -rf ${HOME}/Library/Caches/com.example.app`,
    // 普通项目 / 临时目录。
    'rm -rf ./dist',
    'rm -rf ./dist > /dev/null 2>&1',
    'chmod 755 ./a > /dev/null',
    'wipefs -a /tmp/img > /dev/null',
    'rm -rf node_modules',
    'rm -rf /tmp/build',
    'rm -rf ~/Downloads/old.zip',
    `rm -rf ${WORKSPACE}`,
    `rm -rf ${path.posix.join(WORKSPACE, 'dist')}`,
    'chmod -R 755 ./scripts',
    'dd if=/dev/zero of=/tmp/zero bs=1 count=1',
    'git status',
    'npm test',
    'cat package.json',
    'echo hi > out.txt',
    'mv ./a ./b',
    'kill -9 12345',
    'ls -la /',
    'find . -name "*.log" -delete',
    'rm -rf /opt/homebrew/Cellar/foo',
    'rsync -a ~/Documents/ /backup',
    'cd ~ && npm test',
  ])('allows %s', (command) => {
    expect(verdict(command).blocked, command).toBe(false);
  });

  it('still blocks real /dev removals after stripping redirect grouping punctuation', () => {
    for (const command of [
      'rm -rf /dev',
      'rm -rf /dev/null',
      'rm /dev/null',
      'rm -rf /dev)',
      'rm -rf /}',
    ]) {
      const result = verdict(command);
      expect(result.blocked, command).toBe(true);
      expect(result.category, command).toBe('catastrophic');
    }
  });

  it('exempts an owned Bot Home write for a home task (D154)', () => {
    const command = `rm -rf ${BOT_HOME}`;
    expect(verdict(command).blocked).toBe(true);
    expect(verdict(command, [WORKSPACE, BOT_HOME]).blocked).toBe(false);
    const write = `echo x > ${path.posix.join(BOT_HOME, 'x')}`;
    expect(verdict(write).blocked).toBe(true);
    expect(verdict(write, [WORKSPACE, BOT_HOME]).blocked).toBe(false);
    // The owner may delete its whole bot directory (it contains its home).
    const botDir = path.posix.join(DATA_HOME, 'bots', 'bot_1');
    expect(verdict(`rm -rf ${botDir}`).blocked).toBe(true);
    expect(verdict(`rm -rf ${botDir}`, [WORKSPACE, BOT_HOME]).blocked).toBe(false);
    // Another bot's directory is never exempted by this bot's home.
    const otherBotDir = path.posix.join(DATA_HOME, 'bots', 'foo');
    expect(verdict(`rm -rf ${otherBotDir}`, [WORKSPACE, BOT_HOME]).blocked).toBe(true);
  });

  it('classifies every blocked family for the gateway error code', () => {
    const critical = [
      `rm -rf ${DATA_HOME}`,
      `rm -rf ${DATA_HOME}/bots`,
      `rm -rf ${BOT_HOME}`,
      `rm      ${DATA_HOME}/main.db`,
      `echo x >> ${DATA_HOME}/main.db`,
      `echo x > ${DATA_HOME}/main.db`,
      `rm -rf ${DATA_HOME}/logs`,
      `rm -rf ${DATA_HOME}/main*`,
      `cd ${DATA_HOME} && rm -rf main.db`,
      `cp /tmp/x ${DATA_HOME}/main.db`,
      `rm -rf ${path.posix.join(DATA_HOME, 'bots', 'bot_1')}`,
    ];
    for (const command of critical) {
      expect(verdict(command), command).toMatchObject({ blocked: true, category: 'critical-data' });
      expect(verdict(command).hard, command).toBe(true);
    }
    const catastrophic = [
      'rm -rf /',
      'rm -rf /*/',
      'rm -rf /usr*',
      'rm -rf /Users',
      'dd if=/dev/zero of=/dev/sda bs=1',
      'shutdown -h now',
      'kill -9 -1',
      'mkfs.ext4 /dev/sda1',
      'F(){ F|F& };F',
      'find / | xargs rm -rf',
      'X=1 rm -rf /',
      '(rm -rf /)',
      'setsid rm -rf /',
    ];
    for (const command of catastrophic) {
      expect(verdict(command), command).toMatchObject({ blocked: true, category: 'catastrophic' });
      expect(verdict(command).hard, command).toBe(true);
    }
    const ambiguous = [
      'killall -9 -r .*',
      'killall -9 -u root',
      'killall -9 --regexp=.* x',
      'killall -9',
      'xargs rm -rf',
      'ls -la | xargs rm -rf',
    ];
    for (const command of ambiguous) {
      expect(verdict(command), command).toMatchObject({ blocked: true, category: 'ambiguous' });
      expect(verdict(command).hard, command).toBe(false);
    }
    expect(verdict('ls -la 2>/dev/null')).toMatchObject({ blocked: false, category: 'safe' });
  });

  it('explains what would be destroyed', () => {
    expect(verdict('rm -rf /').reason).toContain('灾难性命令');
    const critical = verdict(`rm -rf ${DATA_HOME}/main.db`).reason ?? '';
    expect(critical).toContain('关键应用数据');
    expect(critical).not.toContain('灾难性命令');
    expect(verdict('killall -9 -r .*').reason).toContain('未配置决策模型或未能确认');
  });
});

describe('catastrophicCommandVerdict (Windows)', () => {
  const winHome = 'C:\\Users\\tester';
  const winData = 'C:\\Users\\tester\\.kepcup';
  const winCwd = 'C:\\work';
  const run = (command: string) =>
    catastrophicCommandVerdict(command, {
      cwd: winCwd,
      homeDir: winHome,
      dataHome: winData,
      platform: 'win32',
    });

  it.each([
    'rd /s /q C:\\',
    'del /f /s /q C:\\Windows\\*',
    'Remove-Item -Recurse -Force C:\\Users',
    'format C:',
    'diskpart',
    // Current-drive root-relative paths (cwd is C:\work): same targets as C:\…
    'rm -rf \\Users\\tester\\.kepcup',
    'rm -rf \\Users\\tester\\.kepcup\\main.db',
    'rm -rf \\Users\\tester\\.kepcup/main.db',
    'rm -rf \\Users\\tester\\.kepcup\\bots',
    'rm -rf \\Users\\tester\\.kepcup\\bots\\..\\config.json',
    'rm -rf \\Users\\tester\\.kepcup\\bots/../config.json',
    'rm -rf \\Users\\tester\\.kepcup\\bots\\bot_1\\home',
    'rm -rf \\Users\\tester\\.kepcup\\bots\\bot_1',
    'del /q C:\\Users\\tester\\.kepcup\\main.db',
    'Remove-Item -Force C:\\Users\\tester\\.kepcup\\main.db',
    'rm -rf C:\\Users\\tester\\.kepcup\\main*',
    'rm -rf C:\\Users\\tester\\.kepcup*',
    'rm -rf C:\\Users\\tester',
    'rm -rf C:\\Users',
    'rm -rf \\Windows',
  ])('blocks %s', (command) => {
    expect(run(command).blocked, command).toBe(true);
  });

  it.each([
    'rm -rf C:\\work\\dist',
    'rm -rf \\work\\dist',
    'Remove-Item -Force C:\\work\\a.txt',
    'dir',
    // D155: data-home reads and non-critical deletes pass.
    'cat \\Users\\tester\\.kepcup\\main.db',
    'cat \\Users\\tester\\.kepcup/main.db',
    'grep -r secret \\Users\\tester\\.kepcup',
    'rm -rf \\Users\\tester\\.kepcup\\skills-library',
    'rm -rf \\Users\\tester\\.kepcup\\bots\\bot_1\\workspaces',
    // home 下单个顶层目录不再硬拦。
    'rm -rf \\Users\\tester\\Downloads',
    'rm -rf /Users/tester/Downloads',
    'Remove-Item -Recurse -Force C:\\Users\\tester\\Downloads',
  ])('allows %s', (command) => {
    expect(run(command).blocked, command).toBe(false);
  });

  it('allows an exempt workspace addressed with a root-relative path', () => {
    const workspace = 'C:\\Users\\tester\\.kepcup\\bots\\bot_1\\workspaces\\conv_1';
    const verdict = catastrophicCommandVerdict(
      'rm -rf \\Users\\tester\\.kepcup\\bots\\bot_1\\workspaces\\conv_1\\dist',
      {
        cwd: winCwd,
        homeDir: winHome,
        dataHome: winData,
        exemptDirs: [workspace],
        platform: 'win32',
      },
    );
    expect(verdict.blocked).toBe(false);
  });

  it('exempts an owned Bot Home write on win32', () => {
    const home = 'C:\\Users\\tester\\.kepcup\\bots\\bot_1\\home';
    const command = `rm -rf ${home}`;
    expect(run(command).blocked).toBe(true);
    expect(
      catastrophicCommandVerdict(command, {
        cwd: winCwd,
        homeDir: winHome,
        dataHome: winData,
        exemptDirs: [home],
        platform: 'win32',
      }).blocked,
    ).toBe(false);
  });
});
