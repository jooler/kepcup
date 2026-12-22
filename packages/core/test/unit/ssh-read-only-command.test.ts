import { describe, expect, it } from 'vitest';
import { sshReadOnlyCommandVerdict } from '../../src/ssh/read-only-command.js';

/**
 * SSH 只读命令分级（65 号文档 §9.1）：只放行静态可证明的只读命令，任何写入 /
 * 进程控制 / 提权 / 变量展开 / 重定向写文件 / 歧义结构都 fail closed。
 */

const SCREENSHOT_COMMAND =
  `echo "=== share-page ==="; ls -la /www/wwwroot/shiyanpai/share-page; ` +
  `md5sum /www/wwwroot/shiyanpai/share-page/* 2>/dev/null; ` +
  `stat -c '%y %s %n' /www/wwwroot/shiyanpai/share-page/* 2>/dev/null; ` +
  `echo "=== admin-web ==="; ls -la /www/wwwroot/shiyanpai/admin-web | head -20; ` +
  `echo "count: $(find /www/wwwroot/shiyanpai/admin-web -type f | wc -l), size: $(du -sh /www/wwwroot/shiyanpai/admin-web | cut -f 1)"; ` +
  `md5sum /www/wwwroot/shiyanpai/admin-web/index.html 2>/dev/null; ` +
  `echo "=== api dir ==="; ls -la /www/wwwroot/shiyanpai/api; ls -la /www/wwwroot/shiyanpai/api/.well-known 2>/dev/null; ` +
  `echo "=== db dir ==="; ls -la /www/wwwroot/shiyanpai/db; ` +
  `echo "=== share-page zip ==="; stat -c '%y %s %n' /www/wwwroot/shiyanpai/share-page-deploy.zip; ` +
  `unzip -l /www/wwwroot/shiyanpai/share-page-deploy.zip 2>/dev/null | head -10; ` +
  `echo "=== which java & process check ==="; which java; java -version 2>&1 | head -2; ` +
  `ps -ef | grep -E 'wmshop|framework-' | grep -v grep | awk '{print $1, $2, $3, $8, $9, $10, $11}'`;

describe('sshReadOnlyCommandVerdict: read-only commands', () => {
  it('classifies the real screenshot command (root host read-only audit) as read-only', () => {
    expect(sshReadOnlyCommandVerdict(SCREENSHOT_COMMAND)).toEqual({ readOnly: true });
  });

  it.each([
    'ls -la /var/log',
    'cat /etc/nginx/nginx.conf | grep -v proxy | head -50',
    'stat -c "%y %s %n" /www/app/index.html',
    'find /www/app -type f | wc -l',
    'du -sh /www/app | cut -f 1',
    'md5sum /www/app/* 2>/dev/null',
    'sha256sum /www/app.zip 2>/dev/null',
    'unzip -l /www/app.zip 2>/dev/null | head -10',
    'which java; java -version 2>&1 | head -2',
    'ps -ef | grep -E "node|java" | grep -v grep | awk \'{print $2, $8}\'',
    'echo "count: $(find /www -type f | wc -l)"',
    'echo `pwd`',
    'ls /tmp && echo ok || echo fail',
    "grep -E 'a|b' /etc/hosts",
    "grep -v '^#' /etc/hosts",
    'unzip -t /www/app.zip',
    'node --version; npm -v',
    'tree -L 2 /www/app',
    'sort /tmp/a.txt | uniq -c',
    'tail -n 50 /var/log/nginx/error.log',
    'head -20 /var/log/nginx/access.log',
    'file -b /www/app/index.html',
    'sort -nr /tmp/a.txt',
    'sort -k1,1 /tmp/a.txt',
    'tail -n 50 /var/log/nginx/error.log',
    'find /www -type f -name app.js',
  ])('accepts %s', (command) => {
    expect(sshReadOnlyCommandVerdict(command)).toEqual({ readOnly: true });
  });
});

describe('sshReadOnlyCommandVerdict: write / unsafe / ambiguous commands fail closed', () => {
  it.each([
    'rm -rf /tmp/app',
    'rm /www/app/index.html',
    'mv /www/app/a /www/app/b',
    'cp /www/app/a /www/app/b',
    'touch /tmp/marker',
    'mkdir /www/app/new',
    'chmod 777 /www/app/index.html',
    'chown root /www/app/index.html',
    'echo hi > /tmp/out.txt',
    'echo hi >> /tmp/out.txt',
    'ls /www > /tmp/list.txt',
    'cat < /etc/hosts',
    'ls 2>/tmp/err.log',
    'tee /tmp/out.txt',
    'sed -i s/a/b/ /www/app/index.html',
    'find /www -delete',
    'find /www -exec rm {} \\;',
    'sort -o /tmp/sorted.txt /tmp/a.txt',
    'sort --output=/tmp/sorted.txt /tmp/a.txt',
    'uniq /tmp/a.txt /tmp/b.txt',
    'tree -o /tmp/tree.html /www',
    'rg --pre sh pattern',
    'tail -f /var/log/nginx/error.log',
    'awk \'{system("rm -rf /tmp/x")}\' /tmp/a.txt',
    'awk \'{print $1 | "sh"}\' /tmp/a.txt',
    'awk \'{print $1 > "/tmp/out"}\' /tmp/a.txt',
    'awk \'BEGIN{getline x < "/etc/passwd"}\'',
    'awk -f /tmp/script.awk /tmp/a.txt',
    'unzip /www/app.zip -d /tmp/out',
    'unzip -l /www/app.zip > /tmp/list.txt',
    'java -jar /www/app.jar',
    'node -e "require(\\"fs\\").writeFileSync(\\"/tmp/x\\", \\"1\\")"',
    'python3 -c "print(1)"',
    'sudo ls -la /root',
    'systemctl restart nginx',
    'kill -9 1234',
    'bash -c "ls"',
    'sh -c "ls"',
    'ls | xargs rm -rf',
    'tee /tmp/x',
    'curl http://example.com',
    'wget http://example.com',
    'ssh root@other hostname',
    'scp a b:/tmp/',
    'ls $DIR',
    'ls ${DIR}',
    'echo $((1 + 2))',
    'echo $(rm -rf /tmp/x)',
    'echo "$(ls; touch /tmp/x)"',
    'ls &',
    '(ls)',
    'if true; then ls; fi',
    'for f in /tmp/*; do cat "$f"; done',
    'LD_PRELOAD=/tmp/x.so ls',
    'cat <<EOF\nhello\nEOF',
    'ls\nrm -rf /tmp/x',
    'cat a#b',
    'ls # comment',
    'cat <(ls)',
    'sort {-o/tmp/x,/tmp/a}',
    'rg {--pre,sh} pattern',
    'tail {-f,/x}',
    'awk {-f,/etc/passwd}',
    'sort *',
    'find / -name *',
    'tail *',
    'uniq *',
    'unzip -l *',
    'file *',
    'tree *',
    'rg *',
    'sort -T /tmp /tmp/a',
    'sort --temporary-directory=/tmp /tmp/a',
    'sort --temp /tmp /tmp/a',
    'sort --o out1 /tmp/a',
    'sort --o=out1 /tmp/a',
    'sort --out out1 /tmp/a',
    'sort -uo out1 /tmp/a',
    'tail --f /tmp/a',
    'tail --fo /tmp/a',
    'tail -nf 1 /tmp/a',
    'tail -f /tmp/a',
    'find / -del',
    'tree -oout.html /tmp',
    'file --comp /tmp/a',
    "awk '' -e 'BEGIN{system(\"rm -rf /\")}'",
    "awk '{print $1}' -e 'BEGIN{system(\"id\")}'",
    "awk '{print $1}' -f /tmp/script.awk",
    "awk '-F' * '{print $1}'",
    "grep -E '[0-9]{2,4}' file",
    'echo ${x:=ls}',
    'ls >| /tmp/x',
    'cat <> /tmp/x',
    'cat <<< hello',
    'ls "unterminated',
    '',
    '   ',
  ])('rejects %j', (command) => {
    const verdict = sshReadOnlyCommandVerdict(command);
    expect(verdict.readOnly, command).toBe(false);
  });
});
