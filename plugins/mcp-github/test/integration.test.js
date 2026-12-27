import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, '..');
const repoRoot = path.resolve(pluginDir, '..', '..');
const buildDir = mkdtempSync(path.join(os.tmpdir(), 'kepcup-mcp-github-build-'));
const serverPath = path.join(buildDir, 'server.mjs');
after(() => rmSync(buildDir, { recursive: true, force: true }));

try {
  execFileSync(process.execPath, [path.join(pluginDir, 'build.mjs'), '--no-zip', '--build-dir', buildDir], {
    stdio: 'inherit',
  });
} catch (error) {
  rmSync(buildDir, { recursive: true, force: true });
  throw error;
}

const requireFromCore = createRequire(path.join(repoRoot, 'packages', 'core', 'package.json'));
const { Client } = await import(
  pathToFileURL(requireFromCore.resolve('@modelcontextprotocol/sdk/client/index.js')).href
);
const { StdioClientTransport } = await import(
  pathToFileURL(requireFromCore.resolve('@modelcontextprotocol/sdk/client/stdio.js')).href
);
const { classifyRiskDetailed } = await import(
  pathToFileURL(path.join(repoRoot, 'packages', 'shared', 'dist', 'policy', 'risk.js')).href
);

const TOKEN = 'ghp_testtoken_ABCDEFGH1234';
const TOKEN_A = 'ghp_account_A_token_1111';
const TOKEN_B = 'ghp_account_B_token_2222';
const TOKEN_C = 'ghp_account_C_token_3333';

const EXPECTED_TOOLS = {
  read: [
    'get_github_context',
    'get_repo',
    'list_repos',
    'search_repos',
    'list_issues',
    'get_issue',
    'search_issues',
    'list_prs',
    'get_pr',
    'get_pr_files',
    'get_pr_checks',
    'get_pr_diff',
    'search_prs',
    'search_code',
    'list_releases',
    'get_release',
    'list_workflow_runs',
    'get_workflow_execution',
    'get_workflow_execution_logs',
    'list_workflows',
    'list_branches',
    'list_commits',
    'get_commit',
    'get_rate_limit',
    'read_gh_api',
  ],
  write: [
    'create_issue',
    'edit_issue',
    'add_issue_comment',
    'create_pr',
    'edit_pr',
    'add_pr_comment',
    'add_pr_review',
    'create_release',
    'edit_release',
    'trigger_workflow',
    'rerun_workflow_run',
    'cancel_workflow_run',
  ],
  destructive: [
    'close_issue',
    'delete_issue_comment',
    'delete_branch',
    'delete_release',
    'merge_pr',
    'close_pr',
    'call_gh_api',
  ],
};

// gh 2.89.0 `gh <cmd> --help` 的 JSON FIELDS（静态字段表）：假 gh 按它校验 `--json`，
// 真实 gh 遇到未知字段会直接报 Unknown JSON field 失败（get_release 的 isLatest 就是这么漏掉的）。
const GH_JSON_FIELDS = {
  'repo view': 'archivedAt,assignableUsers,codeOfConduct,contactLinks,createdAt,defaultBranchRef,deleteBranchOnMerge,description,diskUsage,forkCount,fundingLinks,hasDiscussionsEnabled,hasIssuesEnabled,hasProjectsEnabled,hasWikiEnabled,homepageUrl,id,isArchived,isBlankIssuesEnabled,isEmpty,isFork,isInOrganization,isMirror,isPrivate,isSecurityPolicyEnabled,isTemplate,isUserConfigurationRepository,issueTemplates,issues,labels,languages,latestRelease,licenseInfo,mentionableUsers,mergeCommitAllowed,milestones,mirrorUrl,name,nameWithOwner,openGraphImageUrl,owner,parent,primaryLanguage,projects,projectsV2,pullRequestTemplates,pullRequests,pushedAt,rebaseMergeAllowed,repositoryTopics,securityPolicyUrl,squashMergeAllowed,sshUrl,stargazerCount,templateRepository,updatedAt,url,usesCustomOpenGraphImage,viewerCanAdminister,viewerDefaultCommitEmail,viewerDefaultMergeMethod,viewerHasStarred,viewerPermission,viewerPossibleCommitEmails,viewerSubscription,visibility,watchers'.split(','),
  'repo list': 'archivedAt,assignableUsers,codeOfConduct,contactLinks,createdAt,defaultBranchRef,deleteBranchOnMerge,description,diskUsage,forkCount,fundingLinks,hasDiscussionsEnabled,hasIssuesEnabled,hasProjectsEnabled,hasWikiEnabled,homepageUrl,id,isArchived,isBlankIssuesEnabled,isEmpty,isFork,isInOrganization,isMirror,isPrivate,isSecurityPolicyEnabled,isTemplate,isUserConfigurationRepository,issueTemplates,issues,labels,languages,latestRelease,licenseInfo,mentionableUsers,mergeCommitAllowed,milestones,mirrorUrl,name,nameWithOwner,openGraphImageUrl,owner,parent,primaryLanguage,projects,projectsV2,pullRequestTemplates,pullRequests,pushedAt,rebaseMergeAllowed,repositoryTopics,securityPolicyUrl,squashMergeAllowed,sshUrl,stargazerCount,templateRepository,updatedAt,url,usesCustomOpenGraphImage,viewerCanAdminister,viewerDefaultCommitEmail,viewerDefaultMergeMethod,viewerHasStarred,viewerPermission,viewerPossibleCommitEmails,viewerSubscription,visibility,watchers'.split(','),
  'search repos': 'createdAt,defaultBranch,description,forksCount,fullName,hasDownloads,hasIssues,hasPages,hasProjects,hasWiki,homepage,id,isArchived,isDisabled,isFork,isPrivate,language,license,name,openIssuesCount,owner,pushedAt,size,stargazersCount,updatedAt,url,visibility,watchersCount'.split(','),
  'search issues': 'assignees,author,authorAssociation,body,closedAt,commentsCount,createdAt,id,isLocked,isPullRequest,labels,number,repository,state,title,updatedAt,url'.split(','),
  'search prs': 'assignees,author,authorAssociation,body,closedAt,commentsCount,createdAt,id,isDraft,isLocked,isPullRequest,labels,number,repository,state,title,updatedAt,url'.split(','),
  'search code': 'path,repository,sha,textMatches,url'.split(','),
  'issue list': 'assignees,author,body,closed,closedAt,closedByPullRequestsReferences,comments,createdAt,id,isPinned,labels,milestone,number,projectCards,projectItems,reactionGroups,state,stateReason,title,updatedAt,url'.split(','),
  'issue view': 'assignees,author,body,closed,closedAt,closedByPullRequestsReferences,comments,createdAt,id,isPinned,labels,milestone,number,projectCards,projectItems,reactionGroups,state,stateReason,title,updatedAt,url'.split(','),
  'pr list': 'additions,assignees,author,autoMergeRequest,baseRefName,baseRefOid,body,changedFiles,closed,closedAt,closingIssuesReferences,comments,commits,createdAt,deletions,files,fullDatabaseId,headRefName,headRefOid,headRepository,headRepositoryOwner,id,isCrossRepository,isDraft,labels,latestReviews,maintainerCanModify,mergeCommit,mergeStateStatus,mergeable,mergedAt,mergedBy,milestone,number,potentialMergeCommit,projectCards,projectItems,reactionGroups,reviewDecision,reviewRequests,reviews,state,statusCheckRollup,title,updatedAt,url'.split(','),
  'pr view': 'additions,assignees,author,autoMergeRequest,baseRefName,baseRefOid,body,changedFiles,closed,closedAt,closingIssuesReferences,comments,commits,createdAt,deletions,files,fullDatabaseId,headRefName,headRefOid,headRepository,headRepositoryOwner,id,isCrossRepository,isDraft,labels,latestReviews,maintainerCanModify,mergeCommit,mergeStateStatus,mergeable,mergedAt,mergedBy,milestone,number,potentialMergeCommit,projectCards,projectItems,reactionGroups,reviewDecision,reviewRequests,reviews,state,statusCheckRollup,title,updatedAt,url'.split(','),
  'pr checks': 'bucket,completedAt,description,event,link,name,startedAt,state,workflow'.split(','),
  'release list': 'createdAt,isDraft,isImmutable,isLatest,isPrerelease,name,publishedAt,tagName'.split(','),
  'release view': 'apiUrl,assets,author,body,createdAt,databaseId,id,isDraft,isImmutable,isPrerelease,name,publishedAt,tagName,tarballUrl,targetCommitish,uploadUrl,url,zipballUrl'.split(','),
  'run list': 'attempt,conclusion,createdAt,databaseId,displayTitle,event,headBranch,headSha,name,number,startedAt,status,updatedAt,url,workflowDatabaseId,workflowName'.split(','),
  'run view': 'attempt,conclusion,createdAt,databaseId,displayTitle,event,headBranch,headSha,jobs,name,number,startedAt,status,updatedAt,url,workflowDatabaseId,workflowName'.split(','),
  'workflow list': 'id,name,path,state'.split(','),
};

const FAKE_GH_SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const dir = path.dirname(fs.realpathSync(process.argv[1]));
const argv = process.argv.slice(2);
let stdin = '';
try { stdin = fs.readFileSync(0, 'utf8'); } catch (error) { stdin = ''; }
const keys = ['GH_TOKEN','GH_ENTERPRISE_TOKEN','GH_HOST','GH_CONFIG_DIR','GH_PROMPT_DISABLED','GH_NO_UPDATE_NOTIFIER','GH_SPINNER_DISABLED','GH_PAGER','PAGER','NO_COLOR','CLICOLOR','GIT_TERMINAL_PROMPT','GITHUB_TOKEN','GH_REPO','SECRET_EXTRA'];
const env = {};
for (const key of keys) { if (process.env[key] !== undefined) env[key] = process.env[key]; }
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ argv: argv, stdin: stdin, env: env, cwd: process.cwd(), path: process.env.PATH || '' }) + '\\n');
let scenario = {};
try { scenario = JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json'), 'utf8')); } catch (error) { scenario = {}; }
const jsonTable = ${JSON.stringify(GH_JSON_FIELDS)};
let jsonError = null;
const jsonIndex = argv.indexOf('--json');
if (jsonIndex !== -1 && argv[jsonIndex + 1] !== undefined) {
  const allowed = jsonTable[argv[0] + ' ' + argv[1]];
  if (Array.isArray(allowed)) {
    const requested = String(argv[jsonIndex + 1]).split(',').filter((item) => item !== '');
    const unknown = requested.find((item) => !allowed.includes(item));
    if (unknown !== undefined) {
      jsonError = 'Unknown JSON field: "' + unknown + '"\\nAvailable fields: ' + allowed.join(' ') + '\\n';
    }
  }
}
if (typeof scenario.spawnChild === 'string' && scenario.spawnChild !== '') {
  const { spawn: spawnChild } = require('node:child_process');
  const kid = spawnChild(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  fs.writeFileSync(scenario.spawnChild, String(kid.pid));
}
if (typeof scenario.pidFile === 'string' && scenario.pidFile !== '') {
  fs.writeFileSync(scenario.pidFile, String(process.pid));
}
if (typeof scenario.exitMarker === 'string' && scenario.exitMarker !== '') {
  process.on('SIGTERM', () => {
    fs.writeFileSync(scenario.exitMarker, String(Date.now()));
    process.exit(0);
  });
}
const rules = Array.isArray(scenario.rules) ? scenario.rules : [];
const joined = argv.join(' ');
let rule = null;
for (const candidate of rules) {
  const prefix = Array.isArray(candidate.prefix) ? candidate.prefix : [];
  const contains = Array.isArray(candidate.contains) ? candidate.contains : [];
  const prefixOk = prefix.length <= argv.length && prefix.every((item, index) => item === argv[index]);
  const containsOk = contains.every((item) => joined.includes(item));
  if (prefixOk && containsOk) { rule = candidate; break; }
}
if (rule === null) rule = scenario.default || {};
const finish = () => {
  if (jsonError !== null) {
    process.exitCode = 1;
    process.stderr.write(jsonError);
    return;
  }
  process.exitCode = rule.code === undefined ? 0 : rule.code;
  if (rule.stdout) process.stdout.write(String(rule.stdout));
  if (rule.stderr) process.stderr.write(String(rule.stderr));
};
const delay = Number(rule.delayMs !== undefined ? rule.delayMs : (scenario.delayMs || 0));
if (delay > 0) setTimeout(finish, delay); else finish();
`;

function createFakeGh(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kepcup-mcp-github-fake-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ghPath = path.join(dir, 'gh');
  writeFileSync(ghPath, FAKE_GH_SCRIPT);
  chmodSync(ghPath, 0o755);
  const logPath = path.join(dir, 'calls.jsonl');
  const scenarioPath = path.join(dir, 'scenario.json');
  const setScenario = (scenario) => writeFileSync(scenarioPath, JSON.stringify(scenario));
  setScenario({ rules: [], default: { stdout: '[]', code: 0 } });
  const calls = () => {
    if (!existsSync(logPath)) return [];
    return readFileSync(logPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line));
  };
  const clearCalls = () => {
    if (existsSync(logPath)) rmSync(logPath, { force: true });
  };
  return { dir, ghPath, setScenario, calls, clearCalls };
}

function makeEnv(fake, overrides = {}) {
  const values = {
    GITHUB_CONN_NOTE: '测试连接',
    GITHUB_CONN_HOST: '',
    GITHUB_CONN_TOKEN: TOKEN,
    GITHUB_CONN_GH_PATH: fake.ghPath,
    ...overrides,
  };
  const merged = { ...process.env };
  for (const key of Object.keys(merged)) {
    if (key.startsWith('GITHUB_CONN_')) delete merged[key];
  }
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete merged[key];
    else merged[key] = String(value);
  }
  return merged;
}

async function connect(fake, overrides = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: makeEnv(fake, overrides),
  });
  const client = new Client({ name: 'mcp-github-test', version: '0.0.1' });
  await client.connect(transport);
  return client;
}

function firstText(result) {
  const item = Array.isArray(result.content)
    ? result.content.find((entry) => entry.type === 'text')
    : undefined;
  return typeof item?.text === 'string' ? item.text : '';
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = firstText(result);
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { isError: result.isError === true, text, json };
}

function assertNoTokenInOutput(result, token = TOKEN) {
  assert.ok(!result.text.includes(token), '响应泄漏了令牌：' + result.text.slice(0, 200));
}

function assertNoTokenInArgv(fake, token = TOKEN) {
  for (const entry of fake.calls()) {
    assert.ok(!entry.argv.join(' ').includes(token), 'argv 泄漏了令牌：' + entry.argv.join(' '));
  }
}

// ==== 1. 工具清单 / 风险分级 / 文档一致 ====

test('工具清单：44 个工具（只读 25 / 写入 12 / 破坏性 7）、风险分级、连接前缀与文档一致', async (t) => {
  const fake = createFakeGh(t);
  const client = await connect(fake);
  t.after(() => client.close());

  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);
  const expectedNames = [...EXPECTED_TOOLS.read, ...EXPECTED_TOOLS.write, ...EXPECTED_TOOLS.destructive];
  assert.deepEqual([...names].sort(), [...expectedNames].sort());
  assert.equal(tools.length, 44);
  assert.ok(tools.length <= 64);
  assert.equal(new Set(names).size, names.length);
  assert.ok(!names.includes('run_gh'));
  for (const tool of tools) {
    assert.ok(tool.description.startsWith('当前连接：测试连接（github.com）。'), tool.name);
    const detailed = classifyRiskDetailed({ name: tool.name, annotations: tool.annotations });
    const expectedRisk = EXPECTED_TOOLS.read.includes(tool.name)
      ? 'read'
      : EXPECTED_TOOLS.write.includes(tool.name)
        ? 'write'
        : 'destructive';
    assert.equal(detailed.risk, expectedRisk, `${tool.name}: ${detailed.risk}`);
    if (expectedRisk === 'read') {
      assert.equal(tool.annotations?.readOnlyHint, true, tool.name);
      assert.equal(tool.annotations?.openWorldHint, true, tool.name);
    } else {
      assert.equal(tool.annotations?.readOnlyHint, false, tool.name);
      assert.equal(tool.annotations?.destructiveHint, expectedRisk === 'destructive', tool.name);
    }
  }
  assert.ok(!JSON.stringify(tools).includes(TOKEN), '工具清单不应包含令牌');

  // 文档与清单一致性。
  const readme = readFileSync(path.join(pluginDir, 'README.md'), 'utf8');
  const design = readFileSync(path.join(pluginDir, 'DESIGN.md'), 'utf8');
  const skill = readFileSync(path.join(pluginDir, 'skills', 'github', 'SKILL.md'), 'utf8');
  assert.ok(readme.includes('### 只读（25）'));
  assert.ok(readme.includes('### 写入（12）'));
  assert.ok(readme.includes('### 破坏性（7）'));
  for (const name of expectedNames) {
    assert.ok(readme.includes('`' + name + '`'), 'README 缺少工具 ' + name);
    assert.ok(design.includes('`' + name + '`'), 'DESIGN 缺少工具 ' + name);
  }
  for (const name of EXPECTED_TOOLS.destructive) {
    assert.ok(skill.includes(name), 'SKILL 缺少破坏性工具 ' + name);
  }
  assert.ok(skill.includes('run_gh') && readme.includes('run_gh'), '文档应说明未开放 run_gh 的取舍');

  const plugin = JSON.parse(readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
  const manifest = JSON.parse(readFileSync(path.join(pluginDir, 'mcp', 'manifest.json'), 'utf8'));
  assert.equal(plugin.version, '0.1.0');
  assert.equal(manifest.version, plugin.version);
  const fields = plugin.contributions.mcp[0].instanceFields;
  assert.deepEqual(fields.map((field) => field.key), ['note', 'host', 'token']);
  assert.equal(fields.find((field) => field.key === 'token').sensitive, true);
  assert.equal(fields.find((field) => field.key === 'token').required, true);
  assert.deepEqual(Object.keys(manifest.user_config), ['note', 'host', 'token']);
  assert.deepEqual(Object.keys(manifest.server.mcp_config.env), [
    'GITHUB_CONN_NOTE',
    'GITHUB_CONN_HOST',
    'GITHUB_CONN_TOKEN',
  ]);
});

// ==== 2. 上下文 ====

test('get_github_context：gh 版本、当前用户、脱敏令牌与子进程环境', async (t) => {
  const fake = createFakeGh(t);
  fake.setScenario({
    rules: [
      {
        prefix: ['--version'],
        stdout: 'gh version 2.89.0 (2026-03-26)\nhttps://github.com/cli/cli/releases/tag/v2.89.0\n',
      },
      {
        prefix: ['api', 'user'],
        stdout: JSON.stringify({ login: 'octo', id: 7, name: 'Octo Cat', type: 'User', html_url: 'https://github.com/octo' }),
      },
    ],
    default: { stdout: '{}' },
  });
  const client = await connect(fake);
  t.after(() => client.close());

  const result = await call(client, 'get_github_context');
  assert.equal(result.isError, false, result.text);
  assert.equal(result.json.connection.note, '测试连接');
  assert.equal(result.json.connection.host, 'github.com');
  assert.equal(result.json.connection.token, 'ghp_****1234');
  assert.equal(result.json.connection.token_type, 'classic');
  assert.equal(result.json.connection.token_env, 'GH_TOKEN');
  assert.equal(result.json.gh.version, '2.89.0');
  assert.equal(result.json.authenticated, true);
  assert.equal(result.json.user.login, 'octo');
  assertNoTokenInOutput(result);

  const entries = fake.calls();
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0].argv, ['--version']);
  assert.deepEqual(entries[1].argv, ['api', 'user']);
  assert.equal(entries[0].env.GH_TOKEN, TOKEN);
  assert.equal(entries[0].env.GH_HOST, undefined);
  assert.equal(entries[0].env.GH_PROMPT_DISABLED, '1');
  assert.equal(realpathSync(entries[1].cwd), realpathSync(entries[1].env.GH_CONFIG_DIR));
  assertNoTokenInArgv(fake);
});

test('get_github_context：令牌被拒时仍返回连接信息与错误码', async (t) => {
  const fake = createFakeGh(t);
  fake.setScenario({
    rules: [
      { prefix: ['--version'], stdout: 'gh version 2.89.0 (2026-03-26)\n' },
      { prefix: ['api', 'user'], stderr: `HTTP 401: Bad credentials token=${TOKEN}`, code: 1 },
    ],
  });
  const client = await connect(fake);
  t.after(() => client.close());
  const result = await call(client, 'get_github_context');
  assert.equal(result.isError, false, result.text);
  assert.equal(result.json.authenticated, false);
  assert.equal(result.json.error.code, 'TOKEN_INVALID');
  assert.ok(result.json.error.message.includes('401'));
  assertNoTokenInOutput(result);
});

// ==== 3. 只读工具 ====

test('只读仓库 / Issue / PR / 搜索工具的参数拼装与结果', async (t) => {
  const fake = createFakeGh(t);
  fake.setScenario({
    rules: [
      { prefix: ['repo', 'view'], stdout: JSON.stringify({ nameWithOwner: 'octo/repo', defaultBranchRef: { name: 'main' } }) },
      { prefix: ['repo', 'list'], stdout: JSON.stringify([{ nameWithOwner: 'octo/repo' }]) },
      { prefix: ['search', 'repos'], stdout: JSON.stringify([{ fullName: 'octo/repo' }]) },
      { prefix: ['issue', 'list'], stdout: JSON.stringify([{ number: 1, title: 'Bug' }]) },
      { prefix: ['issue', 'view'], stdout: JSON.stringify({ number: 12, title: 'Bug', body: 'Body', comments: [] }) },
      { prefix: ['search', 'issues'], stdout: JSON.stringify([{ number: 3 }]) },
      { prefix: ['pr', 'list'], stdout: JSON.stringify([{ number: 5, title: 'PR' }]) },
      { prefix: ['pr', 'view'], contains: ['--json files'], stdout: JSON.stringify({ files: [{ path: 'a' }, { path: 'b' }] }) },
      { prefix: ['pr', 'view'], stdout: JSON.stringify({ number: 5, title: 'PR', body: 'x' }) },
      { prefix: ['pr', 'checks'], stdout: JSON.stringify([{ name: 'ci', state: 'PENDING' }]), code: 8 },
      { prefix: ['pr', 'diff'], stdout: 'diff --git a/a b/a\n+hello\n' },
      { prefix: ['search', 'prs'], stdout: JSON.stringify([{ number: 6 }]) },
      { prefix: ['search', 'code'], stdout: JSON.stringify([{ path: 'src/a.ts' }]) },
    ],
    default: { stdout: '[]' },
  });
  const client = await connect(fake);
  t.after(() => client.close());
  fake.clearCalls();

  const repo = await call(client, 'get_repo', { repo: 'octo/repo' });
  assert.equal(repo.isError, false, repo.text);
  assert.equal(repo.json.nameWithOwner, 'octo/repo');

  const repos = await call(client, 'list_repos', { owner: 'octo', limit: 10 });
  assert.equal(repos.json.count, 1);
  assert.ok(fake.calls().at(-1).argv.includes('--limit'));
  assert.equal(fake.calls().at(-1).argv[fake.calls().at(-1).argv.indexOf('--limit') + 1], '10');

  const searchRepos = await call(client, 'search_repos', { query: 'language:ts', limit: 5 });
  assert.equal(searchRepos.json.count, 1);
  assert.deepEqual(fake.calls().at(-1).argv.slice(0, 5), ['search', 'repos', 'language:ts', '--limit', '5']);

  const issues = await call(client, 'list_issues', {
    repo: 'octo/repo',
    state: 'closed',
    label: 'bug',
    assignee: '@me',
    search: 'is:open',
    limit: 10,
  });
  assert.equal(issues.isError, false, issues.text);
  assert.equal(issues.json.count, 1);
  const issueListArgv = fake.calls().at(-1).argv;
  assert.ok(issueListArgv.includes('--repo=octo/repo'));
  assert.ok(issueListArgv.includes('--state=closed'));
  assert.ok(issueListArgv.includes('--label=bug'));
  assert.ok(issueListArgv.includes('--assignee=@me'));
  assert.ok(issueListArgv.includes('--search=is:open'));
  assert.ok(issueListArgv.includes('--json'));

  const issue = await call(client, 'get_issue', { repo: 'octo/repo', number: 12 });
  assert.equal(issue.json.number, 12);
  assert.deepEqual(fake.calls().at(-1).argv.slice(0, 4), ['issue', 'view', '12', '--repo=octo/repo']);

  const issueNoComments = await call(client, 'get_issue', { repo: 'octo/repo', number: 12, include_comments: false });
  assert.equal(issueNoComments.isError, false);
  assert.ok(!fake.calls().at(-1).argv.at(-1).includes('comments'));

  const searchIssues = await call(client, 'search_issues', { query: 'is:open', repo: 'octo/repo', state: 'open', limit: 3 });
  assert.equal(searchIssues.json.count, 1);
  const searchIssuesArgv = fake.calls().at(-1).argv;
  assert.deepEqual(searchIssuesArgv.slice(0, 3), ['search', 'issues', 'is:open']);
  assert.ok(searchIssuesArgv.includes('--repo=octo/repo'));
  assert.ok(searchIssuesArgv.includes('--state=open'));

  const prs = await call(client, 'list_prs', { repo: 'octo/repo', state: 'merged', base: 'main', head: 'feature/x' });
  assert.equal(prs.json.count, 1);
  const prListArgv = fake.calls().at(-1).argv;
  assert.ok(prListArgv.includes('--state=merged'));
  assert.ok(prListArgv.includes('--base=main'));
  assert.ok(prListArgv.includes('--head=feature/x'));

  const pr = await call(client, 'get_pr', { repo: 'octo/repo', number: 5 });
  assert.equal(pr.json.number, 5);

  const files = await call(client, 'get_pr_files', { repo: 'octo/repo', number: 5, limit: 1 });
  assert.equal(files.json.total, 2);
  assert.equal(files.json.files.length, 1);
  assert.ok(files.json.note.includes('仅返回前 1 个'));

  const checks = await call(client, 'get_pr_checks', { repo: 'octo/repo', number: 5 });
  assert.equal(checks.isError, false, checks.text);
  assert.equal(checks.json.count, 1);
  assert.equal(checks.json.checks[0].state, 'PENDING');

  const diff = await call(client, 'get_pr_diff', { repo: 'octo/repo', number: 5, name_only: true });
  assert.equal(diff.isError, false, diff.text);
  assert.ok(diff.json.diff.includes('+hello'));
  assert.ok(fake.calls().at(-1).argv.includes('--name-only'));
  assert.ok(fake.calls().at(-1).argv.includes('--color=never'));

  const searchPrs = await call(client, 'search_prs', { query: 'draft:false', repo: 'octo/repo' });
  assert.equal(searchPrs.json.count, 1);
  assert.ok(fake.calls().at(-1).argv.includes('--repo=octo/repo'));

  const searchCode = await call(client, 'search_code', { query: 'createTools', limit: 2 });
  assert.equal(searchCode.json.count, 1);
  assert.deepEqual(fake.calls().at(-1).argv.slice(0, 3), ['search', 'code', 'createTools']);

  // 参数校验：非法 repo / search 以 - 开头 / limit 越界 / 编号 0。
  for (const [name, args] of [
    ['get_repo', { repo: 'not-a-repo' }],
    ['list_issues', { repo: 'octo/repo', limit: 101 }],
    ['search_repos', { query: '-x' }],
    ['search_repos', { query: '' }],
    ['get_issue', { repo: 'octo/repo', number: 0 }],
    ['get_pr', { repo: 'octo/repo', number: 'abc' }],
  ]) {
    const bad = await call(client, name, args);
    assert.equal(bad.isError, true, `${name} 应拒绝 ${JSON.stringify(args)}`);
  }
  assertNoTokenInArgv(fake);
});

test('Release / Actions / 分支提交 / 速率限制 / read_gh_api', async (t) => {
  const fake = createFakeGh(t);
  fake.setScenario({
    rules: [
      { prefix: ['release', 'list'], stdout: JSON.stringify([{ tagName: 'v1' }]) },
      { prefix: ['release', 'view'], stdout: JSON.stringify({ tagName: 'v1', body: 'notes' }) },
      { prefix: ['run', 'list'], stdout: JSON.stringify([{ databaseId: 99 }]) },
      { prefix: ['run', 'view'], contains: ['--log-failed'], stdout: 'failed log line\n' },
      { prefix: ['run', 'view'], contains: ['--log'], stdout: 'full log line\n' },
      { prefix: ['run', 'view'], stdout: JSON.stringify({ databaseId: 99, status: 'completed' }) },
      { prefix: ['workflow', 'list'], stdout: JSON.stringify([{ id: 1, name: 'CI' }]) },
      { contains: ['/branches?'], stdout: JSON.stringify([{ name: 'main', protected: true, commit: { sha: 'abc' } }]) },
      { contains: ['/commits?'], stdout: JSON.stringify([{ sha: 'abc', commit: { message: 'fix\nbody', author: { name: 'A', date: '2026-01-01' } }, html_url: 'https://x' }]) },
      { contains: ['/commits/abc123'], stdout: JSON.stringify({ sha: 'abc123', commit: { message: 'fix' }, stats: { total: 1 }, files: [{ filename: 'a', status: 'modified', additions: 1, deletions: 0, changes: 1 }], html_url: 'https://x' }) },
      { contains: ['/rate_limit'], stdout: JSON.stringify({ resources: { core: { limit: 5000, remaining: 4999, used: 1, reset: 1700000000 } } }) },
      { contains: ['/contents'], stdout: JSON.stringify({ ok: true }) },
      { contains: ['/custom'], stdout: JSON.stringify({ ok: true }) },
      { contains: ['/text'], stdout: 'plain text response\n' },
      { contains: ['/huge'], stdout: 'y'.repeat(1_200_000) },
    ],
    default: { stdout: '[]' },
  });
  const client = await connect(fake);
  t.after(() => client.close());
  fake.clearCalls();

  const releases = await call(client, 'list_releases', { repo: 'octo/repo', limit: 5 });
  assert.equal(releases.json.count, 1);
  assert.ok(fake.calls().at(-1).argv.includes('--limit'));

  const release = await call(client, 'get_release', { repo: 'octo/repo', tag: 'v1' });
  assert.equal(release.json.tagName, 'v1');

  const runs = await call(client, 'list_workflow_runs', {
    repo: 'octo/repo',
    workflow: 'ci.yml',
    branch: 'main',
    status: 'failure',
    limit: 5,
  });
  assert.equal(runs.json.count, 1);
  const runListArgv = fake.calls().at(-1).argv;
  assert.ok(runListArgv.includes('--workflow=ci.yml'));
  assert.ok(runListArgv.includes('--branch=main'));
  assert.ok(runListArgv.includes('--status=failure'));

  const exec = await call(client, 'get_workflow_execution', { repo: 'octo/repo', run_id: 99 });
  assert.equal(exec.json.databaseId, 99);

  const logs = await call(client, 'get_workflow_execution_logs', { repo: 'octo/repo', run_id: 99, failed_only: true });
  assert.ok(logs.json.logs.includes('failed log'));
  assert.ok(fake.calls().at(-1).argv.includes('--log-failed'));

  const logsAll = await call(client, 'get_workflow_execution_logs', { repo: 'octo/repo', run_id: 99 });
  assert.ok(logsAll.json.logs.includes('full log'));
  assert.ok(fake.calls().at(-1).argv.includes('--log'));

  const workflows = await call(client, 'list_workflows', { repo: 'octo/repo' });
  assert.equal(workflows.json.count, 1);
  assert.ok(fake.calls().at(-1).argv.includes('--all'));

  const branches = await call(client, 'list_branches', { repo: 'octo/repo', per_page: 10, page: 2 });
  assert.equal(branches.json.count, 1);
  assert.deepEqual(branches.json.items[0], { name: 'main', protected: true, sha: 'abc' });
  assert.equal(branches.json.next_page, undefined);
  const branchArgv = fake.calls().at(-1).argv;
  assert.ok(branchArgv.includes('/repos/octo/repo/branches?per_page=10&page=2'));

  const commits = await call(client, 'list_commits', { repo: 'octo/repo', ref: 'main', per_page: 1 });
  assert.equal(commits.json.count, 1);
  assert.equal(commits.json.items[0].message, 'fix');
  assert.equal(commits.json.next_page, 2);
  assert.ok(fake.calls().at(-1).argv.some((arg) => arg.includes('/commits?per_page=1&page=1&sha=main')));

  const commit = await call(client, 'get_commit', { repo: 'octo/repo', sha: 'abc123' });
  assert.equal(commit.json.sha, 'abc123');
  assert.equal(commit.json.files[0].filename, 'a');

  const rate = await call(client, 'get_rate_limit');
  assert.equal(rate.json.resources.core.remaining, 4999);
  assert.equal(rate.json.resources.core.reset, new Date(1700000000 * 1000).toISOString());

  const api = await call(client, 'read_gh_api', {
    path: '/repos/{owner}/{repo}/contents',
    repo: 'octo/repo',
    query: { per_page: 10, page: 2 },
  });
  assert.equal(api.isError, false, api.text);
  assert.deepEqual(api.json, { ok: true });
  assert.deepEqual(fake.calls().at(-1).argv, [
    'api',
    '--method',
    'GET',
    '/repos/octo/repo/contents?per_page=10&page=2',
  ]);

  const apiPaginated = await call(client, 'read_gh_api', { path: '/repos/octo/repo/issues', paginate: true });
  assert.equal(apiPaginated.isError, false);
  assert.ok(fake.calls().at(-1).argv.includes('--paginate'));

  const textResponse = await call(client, 'read_gh_api', { path: '/repos/octo/repo/text' });
  assert.equal(textResponse.isError, false);
  assert.equal(textResponse.json.text, 'plain text response');

  // 路径守卫：拒绝绝对 URL / 点段 / 编码绕过 / 查询串，且不发请求。
  const before = fake.calls().length;
  for (const badPath of [
    'https://api.github.com/repos/octo/repo',
    '/repos/octo/../admin',
    '/repos/octo/%2e%2e/admin',
    '/repos/octo/%252e%252e/admin',
    '/repos/octo//r',
    '/repos/octo/r?state=open',
  ]) {
    const bad = await call(client, 'read_gh_api', { path: badPath });
    assert.equal(bad.isError, true, badPath);
  }
  assert.equal(fake.calls().length, before, '被拒绝的路径不应发出 gh 请求');

  // stdout 超过 1MB：保留前段并标记截断。
  const huge = await call(client, 'read_gh_api', { path: '/repos/octo/repo/huge' });
  assert.equal(huge.isError, false, huge.text);
  assert.equal(huge.json._truncated, true);
  assertNoTokenInArgv(fake);
});

test('输出截断：长 JSON / 长文本截断并提示', async (t) => {
  const fake = createFakeGh(t);
  const bigArray = Array.from({ length: 1500 }, (_, index) => ({
    nameWithOwner: `octo/repo-${index}`,
    description: 'x'.repeat(100),
  }));
  fake.setScenario({
    rules: [
      { prefix: ['repo', 'list'], stdout: JSON.stringify(bigArray) },
      { prefix: ['pr', 'diff'], stdout: 'd'.repeat(60_000) },
    ],
    default: { stdout: '[]' },
  });
  const client = await connect(fake);
  t.after(() => client.close());

  const repos = await call(client, 'list_repos', { limit: 100 });
  assert.equal(repos.isError, false, repos.text);
  assert.equal(repos.json._truncated, true);
  assert.ok(repos.json.note.includes('过大'));
  assert.ok(repos.text.length <= 52_000);

  const diff = await call(client, 'get_pr_diff', { repo: 'octo/repo', number: 1 });
  assert.equal(diff.isError, false, diff.text);
  assert.equal(diff.json.truncated, true);
  assert.ok(diff.json.diff.includes('已截断'));
  assert.ok(diff.json.diff.length <= 50_600);
});

// ==== 4. 写入工具 ====

test('写入工具：Issue 的创建 / 编辑 / 评论（正文走 stdin，选项注入安全）', async (t) => {
  const fake = createFakeGh(t);
  fake.setScenario({
    rules: [{ prefix: ['issue', 'create'], stdout: 'https://github.com/octo/repo/issues/1\n' }],
    default: { stdout: 'https://github.com/octo/repo/issues/99\n' },
  });
  const client = await connect(fake);
  t.after(() => client.close());
  fake.clearCalls();

  const created = await call(client, 'create_issue', {
    repo: 'octo/repo',
    title: '--evil title\n第二行',
    body: '正文内容\n- 列表',
    labels: ['bug', 'help wanted'],
    assignees: ['@me', 'octo'],
    milestone: 'v1',
  });
  assert.equal(created.isError, false, created.text);
  assert.equal(created.json.url, 'https://github.com/octo/repo/issues/1');
  let entry = fake.calls().at(-1);
  assert.deepEqual(entry.argv.slice(0, 3), ['issue', 'create', '--repo=octo/repo']);
  assert.ok(entry.argv.includes('--title=--evil title 第二行'), '标题应归一合并以 = 形式传参');
  assert.ok(entry.argv.includes('--body-file'));
  assert.equal(entry.argv[entry.argv.indexOf('--body-file') + 1], '-');
  assert.ok(entry.argv.includes('--label=bug'));
  assert.ok(entry.argv.includes('--label=help wanted'));
  assert.ok(entry.argv.includes('--assignee=@me'));
  assert.ok(entry.argv.includes('--assignee=octo'));
  assert.ok(entry.argv.includes('--milestone=v1'));
  assert.equal(entry.stdin, '正文内容\n- 列表');
  assert.ok(!entry.argv.join(' ').includes('正文内容'), '正文不应出现在 argv');

  // 恶意输入被当字面量传参（fake gh 收到的 argv 原样包含 $()）。
  const injected = await call(client, 'create_issue', {
    repo: 'octo/repo',
    title: '$(touch /tmp/should-not-exist) `id` "quote"',
  });
  assert.equal(injected.isError, false, injected.text);
  assert.ok(fake.calls().at(-1).argv.includes('--title=$(touch /tmp/should-not-exist) `id` "quote"'));
  assert.equal(existsSync('/tmp/should-not-exist'), false);

  const edited = await call(client, 'edit_issue', {
    repo: 'octo/repo',
    number: 3,
    title: 'New title',
    body: 'New body',
    add_labels: ['bug'],
    remove_labels: ['old'],
    add_assignees: ['octo'],
    remove_assignees: ['@me'],
    milestone: 'v2',
  });
  assert.equal(edited.isError, false, edited.text);
  entry = fake.calls().at(-1);
  assert.deepEqual(entry.argv.slice(0, 4), ['issue', 'edit', '3', '--repo=octo/repo']);
  assert.ok(entry.argv.includes('--title=New title'));
  assert.ok(entry.argv.includes('--add-label=bug'));
  assert.ok(entry.argv.includes('--remove-label=old'));
  assert.ok(entry.argv.includes('--add-assignee=octo'));
  assert.ok(entry.argv.includes('--remove-assignee=@me'));
  assert.ok(entry.argv.includes('--milestone=v2'));
  assert.equal(entry.stdin, 'New body');

  const editLabelsOnly = await call(client, 'edit_issue', { repo: 'octo/repo', number: 3, add_labels: ['triage'] });
  assert.equal(editLabelsOnly.isError, false, editLabelsOnly.text);
  assert.ok(fake.calls().at(-1).argv.includes('--add-label=triage'));

  const noChange = await call(client, 'edit_issue', { repo: 'octo/repo', number: 3 });
  assert.equal(noChange.isError, true);

  const comment = await call(client, 'add_issue_comment', { repo: 'octo/repo', number: 3, body: '评论 **内容**' });
  assert.equal(comment.isError, false, comment.text);
  entry = fake.calls().at(-1);
  assert.deepEqual(entry.argv.slice(0, 4), ['issue', 'comment', '3', '--repo=octo/repo']);
  assert.equal(entry.stdin, '评论 **内容**');
  assert.ok(entry.argv.includes('--body-file'));

  // 校验：空标题 / 含逗号标签 / 非法指派人 / 空评论。
  for (const [name, args] of [
    ['create_issue', { repo: 'octo/repo', title: '' }],
    ['create_issue', { repo: 'octo/repo', title: 'x', labels: ['a,b'] }],
    ['create_issue', { repo: 'octo/repo', title: 'x', assignees: ['bad login'] }],
    ['add_issue_comment', { repo: 'octo/repo', number: 3, body: '   ' }],
    ['edit_issue', { repo: 'octo/repo', number: 3, remove_labels: ['ok', 'bad,label'] }],
  ]) {
    const bad = await call(client, name, args);
    assert.equal(bad.isError, true, `${name} 应拒绝 ${JSON.stringify(args)}`);
  }
  assertNoTokenInArgv(fake);
});

test('写入工具：PR 创建 / 编辑 / 评论 / 评审（base 省略时读取默认分支）', async (t) => {
  const fake = createFakeGh(t);
  fake.setScenario({
    rules: [
      { prefix: ['repo', 'view'], stdout: JSON.stringify({ defaultBranchRef: { name: 'main' } }) },
      { prefix: ['pr', 'create'], stdout: 'https://github.com/octo/repo/pull/7\n' },
    ],
    default: { stdout: '' },
  });
  const client = await connect(fake);
  t.after(() => client.close());
  fake.clearCalls();

  const created = await call(client, 'create_pr', {
    repo: 'octo/repo',
    title: 'Fix bug',
    head: 'feature/x',
    body: 'PR body',
    draft: true,
  });
  assert.equal(created.isError, false, created.text);
  assert.equal(created.json.base, 'main');
  assert.equal(created.json.url, 'https://github.com/octo/repo/pull/7');
  const entries = fake.calls();
  assert.deepEqual(entries[0].argv, ['repo', 'view', 'octo/repo', '--json', 'defaultBranchRef']);
  const createArgv = entries[1].argv;
  assert.deepEqual(createArgv.slice(0, 3), ['pr', 'create', '--repo=octo/repo']);
  assert.ok(createArgv.includes('--title=Fix bug'));
  assert.ok(createArgv.includes('--head=feature/x'));
  assert.ok(createArgv.includes('--base=main'));
  assert.ok(createArgv.includes('--draft'));
  assert.ok(createArgv.includes('--body-file'));
  assert.equal(entries[1].stdin, 'PR body');

  fake.clearCalls();
  const withBase = await call(client, 'create_pr', {
    repo: 'octo/repo',
    title: 'Fix bug',
    head: 'feature/x',
    base: 'develop',
  });
  assert.equal(withBase.isError, false, withBase.text);
  assert.equal(fake.calls().length, 1);
  assert.ok(fake.calls()[0].argv.includes('--base=develop'));
  assert.equal(fake.calls()[0].stdin, '');

  const edited = await call(client, 'edit_pr', {
    repo: 'octo/repo',
    number: 7,
    title: 'New title',
    body: 'New body',
    base: 'release',
    add_labels: ['bug'],
    remove_labels: ['old'],
    add_reviewers: ['octo', 'org/team'],
    remove_reviewers: ['previous'],
  });
  assert.equal(edited.isError, false, edited.text);
  const editArgv = fake.calls().at(-1).argv;
  assert.deepEqual(editArgv.slice(0, 4), ['pr', 'edit', '7', '--repo=octo/repo']);
  assert.ok(editArgv.includes('--title=New title'));
  assert.ok(editArgv.includes('--base=release'));
  assert.ok(editArgv.includes('--add-reviewer=org/team'));
  assert.ok(editArgv.includes('--remove-reviewer=previous'));
  assert.equal(fake.calls().at(-1).stdin, 'New body');

  assert.equal((await call(client, 'edit_pr', { repo: 'octo/repo', number: 7 })).isError, true);
  assert.equal(
    (await call(client, 'edit_pr', { repo: 'octo/repo', number: 7, add_reviewers: ['bad reviewer'] })).isError,
    true,
  );

  const prComment = await call(client, 'add_pr_comment', { repo: 'octo/repo', number: 7, body: 'LGTM' });
  assert.equal(prComment.isError, false, prComment.text);
  assert.deepEqual(fake.calls().at(-1).argv.slice(0, 4), ['pr', 'comment', '7', '--repo=octo/repo']);
  assert.equal(fake.calls().at(-1).stdin, 'LGTM');

  const approve = await call(client, 'add_pr_review', { repo: 'octo/repo', number: 7, action: 'approve' });
  assert.equal(approve.isError, false, approve.text);
  assert.ok(fake.calls().at(-1).argv.includes('--approve'));
  assert.ok(!fake.calls().at(-1).argv.includes('--body-file'));

  const requestChanges = await call(client, 'add_pr_review', {
    repo: 'octo/repo',
    number: 7,
    action: 'request_changes',
    body: '请补测试',
  });
  assert.equal(requestChanges.isError, false, requestChanges.text);
  assert.ok(fake.calls().at(-1).argv.includes('--request-changes'));
  assert.equal(fake.calls().at(-1).stdin, '请补测试');

  assert.equal(
    (await call(client, 'add_pr_review', { repo: 'octo/repo', number: 7, action: 'comment' })).isError,
    true,
  );
  assertNoTokenInArgv(fake);
});

test('写入工具：Release 创建 / 编辑与 Actions 触发 / 重跑 / 取消', async (t) => {
  const fake = createFakeGh(t);
  fake.setScenario({
    rules: [{ prefix: ['release', 'create'], stdout: 'https://github.com/octo/repo/releases/tag/v1\n' }],
    default: { stdout: '' },
  });
  const client = await connect(fake);
  t.after(() => client.close());
  fake.clearCalls();

  const release = await call(client, 'create_release', {
    repo: 'octo/repo',
    tag: 'v1.2.3',
    title: 'Release v1',
    notes: '## 变更\n- fix',
    target: 'main',
    draft: true,
    prerelease: true,
  });
  assert.equal(release.isError, false, release.text);
  assert.equal(release.json.url, 'https://github.com/octo/repo/releases/tag/v1');
  let entry = fake.calls().at(-1);
  assert.deepEqual(entry.argv.slice(0, 3), ['release', 'create', 'v1.2.3']);
  assert.ok(entry.argv.includes('--repo=octo/repo'));
  assert.ok(entry.argv.includes('--title=Release v1'));
  assert.ok(entry.argv.includes('--target=main'));
  assert.ok(entry.argv.includes('--draft'));
  assert.ok(entry.argv.includes('--prerelease'));
  assert.ok(entry.argv.includes('--notes-file'));
  assert.equal(entry.stdin, '## 变更\n- fix');

  const edited = await call(client, 'edit_release', {
    repo: 'octo/repo',
    tag: 'v1.2.3',
    title: 'New',
    notes: 'new notes',
    draft: false,
    prerelease: false,
  });
  assert.equal(edited.isError, false, edited.text);
  entry = fake.calls().at(-1);
  assert.deepEqual(entry.argv.slice(0, 3), ['release', 'edit', 'v1.2.3']);
  assert.ok(entry.argv.includes('--draft=false'));
  assert.ok(entry.argv.includes('--prerelease=false'));
  assert.equal(entry.stdin, 'new notes');
  assert.equal((await call(client, 'edit_release', { repo: 'octo/repo', tag: 'v1.2.3' })).isError, true);

  const triggered = await call(client, 'trigger_workflow', {
    repo: 'octo/repo',
    workflow: 'ci.yml',
    ref: 'main',
    inputs: { env: 'prod', retries: 3, dry: true },
  });
  assert.equal(triggered.isError, false, triggered.text);
  assert.deepEqual(triggered.json.inputs, ['env=prod', 'retries=3', 'dry=true']);
  entry = fake.calls().at(-1);
  assert.ok(entry.argv.includes('--raw-field=env=prod'));
  assert.ok(entry.argv.includes('--raw-field=retries=3'));
  assert.ok(entry.argv.includes('--raw-field=dry=true'));
  assert.ok(!entry.argv.some((arg) => arg.startsWith('--field=')), '应使用 --raw-field');
  assert.ok(entry.argv.includes('--ref=main'));

  assert.equal(
    (await call(client, 'trigger_workflow', { repo: 'octo/repo', workflow: 'ci.yml', ref: 'main', inputs: { 'bad key': 1 } })).isError,
    true,
  );
  assert.equal((await call(client, 'trigger_workflow', { repo: 'octo/repo', workflow: 'ci.yml' })).isError, true);

  const rerun = await call(client, 'rerun_workflow_run', { repo: 'octo/repo', run_id: 99, failed_only: true });
  assert.equal(rerun.isError, false, rerun.text);
  assert.deepEqual(fake.calls().at(-1).argv, ['run', 'rerun', '99', '--repo=octo/repo', '--failed']);

  const cancel = await call(client, 'cancel_workflow_run', { repo: 'octo/repo', run_id: 99 });
  assert.equal(cancel.isError, false, cancel.text);
  assert.deepEqual(fake.calls().at(-1).argv, ['run', 'cancel', '99', '--repo=octo/repo']);
  assertNoTokenInArgv(fake);
});

// ==== 5. 破坏性工具 ====

test('破坏性工具：关闭 Issue / 删除评论与分支 / 删除 Release / 合并与关闭 PR', async (t) => {
  const fake = createFakeGh(t);
  fake.setScenario({
    rules: [
      { prefix: ['api', '--method', 'DELETE'], stdout: '' },
    ],
    default: { stdout: 'https://github.com/octo/repo/pull/5\n' },
  });
  const client = await connect(fake);
  t.after(() => client.close());
  fake.clearCalls();

  const closed = await call(client, 'close_issue', {
    repo: 'octo/repo',
    number: 12,
    reason: 'not_planned',
    comment: 'Closing as stale',
  });
  assert.equal(closed.isError, false, closed.text);
  let argv = fake.calls().at(-1).argv;
  assert.deepEqual(argv.slice(0, 4), ['issue', 'close', '12', '--repo=octo/repo']);
  assert.ok(argv.includes('--reason=not planned'));
  assert.ok(argv.includes('--comment=Closing as stale'));

  const deletedComment = await call(client, 'delete_issue_comment', { repo: 'octo/repo', comment_id: 123 });
  assert.equal(deletedComment.isError, false, deletedComment.text);
  assert.equal(deletedComment.json.deleted, true);
  argv = fake.calls().at(-1).argv;
  assert.deepEqual(argv, ['api', '--method', 'DELETE', '/repos/octo/repo/issues/comments/123']);

  const deletedBranch = await call(client, 'delete_branch', { repo: 'octo/repo', branch: 'feature/x' });
  assert.equal(deletedBranch.isError, false, deletedBranch.text);
  argv = fake.calls().at(-1).argv;
  assert.deepEqual(argv, ['api', '--method', 'DELETE', '/repos/octo/repo/git/refs/heads/feature/x']);
  assert.equal((await call(client, 'delete_branch', { repo: 'octo/repo', branch: '-x' })).isError, true);

  const deletedRelease = await call(client, 'delete_release', { repo: 'octo/repo', tag: 'v1', cleanup_tag: true });
  assert.equal(deletedRelease.isError, false, deletedRelease.text);
  argv = fake.calls().at(-1).argv;
  assert.ok(argv.includes('--yes'));
  assert.ok(argv.includes('--cleanup-tag'));
  assert.deepEqual(argv.slice(0, 3), ['release', 'delete', 'v1']);

  const merged = await call(client, 'merge_pr', {
    repo: 'octo/repo',
    number: 5,
    method: 'squash',
    delete_branch: true,
    body: 'merge body',
  });
  assert.equal(merged.isError, false, merged.text);
  argv = fake.calls().at(-1).argv;
  assert.deepEqual(argv.slice(0, 3), ['pr', 'merge', '5']);
  assert.ok(argv.includes('--squash'));
  assert.ok(argv.includes('--delete-branch'));
  assert.equal(fake.calls().at(-1).stdin, 'merge body');

  const closedPr = await call(client, 'close_pr', { repo: 'octo/repo', number: 5, delete_branch: true, comment: 'dup' });
  assert.equal(closedPr.isError, false, closedPr.text);
  argv = fake.calls().at(-1).argv;
  assert.deepEqual(argv.slice(0, 3), ['pr', 'close', '5']);
  assert.ok(argv.includes('--delete-branch'));
  assert.ok(argv.includes('--comment=dup'));
  assertNoTokenInArgv(fake);
});

test('call_gh_api：任意 REST 方法 / GraphQL，破坏性分级与请求体走 stdin', async (t) => {
  const fake = createFakeGh(t);
  const tokenEcho = `echo ${TOKEN}`;
  fake.setScenario({
    rules: [
      { contains: ['graphql'], stdout: JSON.stringify({ data: { viewer: { login: 'octo' } } }) },
      { prefix: ['api', '--method', 'POST'], stdout: JSON.stringify({ id: 42, note: tokenEcho }) },
      { prefix: ['api', '--method', 'DELETE'], stdout: '' },
    ],
    default: { stdout: '{}' },
  });
  const client = await connect(fake);
  t.after(() => client.close());
  fake.clearCalls();

  const posted = await call(client, 'call_gh_api', {
    method: 'POST',
    path: '/repos/{owner}/{repo}/issues',
    repo: 'octo/repo',
    query: { label: ['bug', 'urgent'] },
    body: { title: 'Hello', body: 'World' },
  });
  assert.equal(posted.isError, false, posted.text);
  assert.equal(posted.json.id, 42);
  assertNoTokenInOutput(posted);
  assert.ok(posted.text.includes('[REDACTED]'), '响应中的令牌应脱敏');
  let entry = fake.calls().at(-1);
  assert.deepEqual(entry.argv, [
    'api',
    '--method',
    'POST',
    '/repos/octo/repo/issues?label=bug&label=urgent',
    '--input',
    '-',
  ]);
  assert.equal(entry.stdin, JSON.stringify({ title: 'Hello', body: 'World' }));

  const deleted = await call(client, 'call_gh_api', { method: 'DELETE', path: '/repos/octo/repo/issues/comments/1' });
  assert.equal(deleted.isError, false, deleted.text);
  assert.deepEqual(fake.calls().at(-1).argv, [
    'api',
    '--method',
    'DELETE',
    '/repos/octo/repo/issues/comments/1',
  ]);

  const graphql = await call(client, 'call_gh_api', {
    graphql: 'query($login: String!) { user(login: $login) { login } }',
    variables: { login: 'octo' },
  });
  assert.equal(graphql.isError, false, graphql.text);
  assert.equal(graphql.json.data.viewer.login, 'octo');
  entry = fake.calls().at(-1);
  assert.deepEqual(entry.argv, ['api', 'graphql', '--input', '-']);
  assert.deepEqual(JSON.parse(entry.stdin), {
    query: 'query($login: String!) { user(login: $login) { login } }',
    variables: { login: 'octo' },
  });

  for (const badArgs of [
    {},
    { method: 'GET', path: '/user', body: { a: 1 } },
    { path: '/user' },
    { method: 'GET' },
    { graphql: '{ viewer { login } }', method: 'POST' },
    { graphql: '{ viewer { login } }', path: '/user', method: 'GET' },
    { method: 'GET', path: 'https://evil.example/user' },
    { method: 'GET', path: '/repos/octo/repo', query: { 'bad key': 1 } },
    { method: 'GET', path: '/repos/octo/repo', query: 'x' },
  ]) {
    const bad = await call(client, 'call_gh_api', badArgs);
    assert.equal(bad.isError, true, JSON.stringify(badArgs));
  }
  assertNoTokenInArgv(fake);
});

// ==== 6. 主机鉴权 / 多连接 / 环境隔离 ====

test('多连接与主机鉴权：github.com / *.ghe.com / GHES 各自使用正确的令牌环境变量与隔离目录', async (t) => {
  const fake = createFakeGh(t);
  fake.setScenario({ rules: [{ prefix: ['repo', 'list'], stdout: '[]' }] });
  const clientA = await connect(fake, {
    GITHUB_CONN_NOTE: '账号 A',
    GITHUB_CONN_HOST: 'github.com',
    GITHUB_CONN_TOKEN: TOKEN_A,
  });
  t.after(() => clientA.close());
  const clientB = await connect(fake, {
    GITHUB_CONN_NOTE: '账号 B',
    GITHUB_CONN_HOST: 'acme.ghe.com',
    GITHUB_CONN_TOKEN: TOKEN_B,
  });
  t.after(() => clientB.close());
  const clientC = await connect(fake, {
    GITHUB_CONN_NOTE: '账号 C',
    GITHUB_CONN_HOST: 'ghe.example.com',
    GITHUB_CONN_TOKEN: TOKEN_C,
  });
  t.after(() => clientC.close());

  const toolsA = await clientA.listTools();
  const toolsB = await clientB.listTools();
  const toolsC = await clientC.listTools();
  assert.ok(toolsA.tools[0].description.startsWith('当前连接：账号 A（github.com）。'));
  assert.ok(toolsB.tools[0].description.startsWith('当前连接：账号 B（acme.ghe.com）。'));
  assert.ok(toolsC.tools[0].description.startsWith('当前连接：账号 C（ghe.example.com）。'));
  assert.ok(!JSON.stringify(toolsB.tools).includes(TOKEN_A));
  assert.ok(!JSON.stringify(toolsA.tools).includes(TOKEN_B));

  fake.clearCalls();
  assert.equal((await call(clientA, 'list_repos')).isError, false);
  assert.equal((await call(clientB, 'list_repos')).isError, false);
  assert.equal((await call(clientC, 'list_repos')).isError, false);
  const entries = fake.calls();
  assert.equal(entries.length, 3);

  assert.equal(entries[0].env.GH_TOKEN, TOKEN_A);
  assert.equal(entries[0].env.GH_ENTERPRISE_TOKEN, undefined);
  assert.equal(entries[0].env.GH_HOST, undefined);

  assert.equal(entries[1].env.GH_TOKEN, TOKEN_B);
  assert.equal(entries[1].env.GH_ENTERPRISE_TOKEN, undefined);
  assert.equal(entries[1].env.GH_HOST, 'acme.ghe.com');

  assert.equal(entries[2].env.GH_TOKEN, undefined);
  assert.equal(entries[2].env.GH_ENTERPRISE_TOKEN, TOKEN_C);
  assert.equal(entries[2].env.GH_HOST, 'ghe.example.com');

  const dirs = new Set(entries.map((entry) => entry.env.GH_CONFIG_DIR));
  assert.equal(dirs.size, 3, '每个进程应有独立的 GH_CONFIG_DIR');
  for (const entry of entries) {
    assert.equal(realpathSync(entry.cwd), realpathSync(entry.env.GH_CONFIG_DIR));
    assert.equal(entry.env.GH_PROMPT_DISABLED, '1');
    assert.equal(entry.env.NO_COLOR, '1');
  }
  for (const token of [TOKEN_A, TOKEN_B, TOKEN_C]) {
    assertNoTokenInArgv(fake, token);
  }
});

test('环境隔离：父进程的 GH_TOKEN / GITHUB_TOKEN / GH_CONFIG_DIR / GH_REPO 不会泄漏给 gh', async (t) => {
  const fake = createFakeGh(t);
  fake.setScenario({ rules: [{ prefix: ['repo', 'list'], stdout: '[]' }] });
  const client = await connect(fake, {
    GH_TOKEN: 'parent-leak-token',
    GITHUB_TOKEN: 'parent-github-token',
    GH_ENTERPRISE_TOKEN: 'parent-enterprise-token',
    GH_CONFIG_DIR: '/parent/gh/config',
    GH_REPO: 'parent/repo',
    GH_HOST: 'parent.host',
    SECRET_EXTRA: 'should-not-leak',
  });
  t.after(() => client.close());
  fake.clearCalls();
  const result = await call(client, 'list_repos');
  assert.equal(result.isError, false, result.text);
  const entry = fake.calls().at(-1);
  assert.equal(entry.env.GH_TOKEN, TOKEN);
  assert.notEqual(entry.env.GH_TOKEN, 'parent-leak-token');
  assert.equal(entry.env.GITHUB_TOKEN, undefined);
  assert.equal(entry.env.GH_ENTERPRISE_TOKEN, undefined);
  assert.equal(entry.env.GH_REPO, undefined);
  assert.equal(entry.env.GH_HOST, undefined);
  assert.notEqual(entry.env.GH_CONFIG_DIR, '/parent/gh/config');
  assert.equal(entry.env.SECRET_EXTRA, undefined);
  assert.equal(realpathSync(entry.cwd), realpathSync(entry.env.GH_CONFIG_DIR));
});

// ==== 7. 错误映射 / 配置错误 / 超时 / 取消 / 找不到 gh ====

test('错误映射与错误消息脱敏：401 / 403 / 404 / 422 / 409 / 429 / 网络', async (t) => {
  const fake = createFakeGh(t);
  const client = await connect(fake);
  t.after(() => client.close());

  const cases = [
    ['HTTP 401: Bad credentials', 'TOKEN_INVALID', '访问令牌无效'],
    ['HTTP 403: Resource not accessible by integration', 'FORBIDDEN', '拒绝了请求'],
    ['HTTP 403: API rate limit exceeded', 'RATE_LIMITED', '速率限制'],
    ['HTTP 429: Too Many Requests', 'RATE_LIMITED', '速率限制'],
    ['HTTP 404: Not Found', 'NOT_FOUND', '找不到目标资源'],
    ['HTTP 422: Validation Failed', 'UNPROCESSABLE', '校验失败'],
    ['HTTP 409: merge conflict', 'CONFLICT', '冲突'],
    ['dial tcp: lookup github.com: no such host', 'NETWORK', '网络异常'],
  ];
  for (const [stderr, code, keyword] of cases) {
    fake.setScenario({ default: { stderr: `${stderr} (token=${TOKEN})`, code: 1 } });
    const result = await call(client, 'list_repos');
    assert.equal(result.isError, true, stderr);
    assert.ok(result.text.includes(keyword), `${code}: ${result.text}`);
    assert.ok(result.text.includes('[REDACTED]'), `${code} 应脱敏令牌`);
    assertNoTokenInOutput(result);
  }

  // gh pr checks：失败 / 待处理退出码 1 / 8 且仍输出 JSON 时视为成功；输出不是 JSON 时按退出码映射错误。
  fake.setScenario({ default: { stdout: JSON.stringify([{ name: 'ci', state: 'FAILURE' }]), code: 1 } });
  const failedChecks = await call(client, 'get_pr_checks', { repo: 'octo/repo', number: 1 });
  assert.equal(failedChecks.isError, false, failedChecks.text);
  assert.equal(failedChecks.json.checks[0].state, 'FAILURE');
  fake.setScenario({ default: { stderr: 'HTTP 401: Bad credentials', code: 1 } });
  const unauthorizedChecks = await call(client, 'get_pr_checks', { repo: 'octo/repo', number: 1 });
  assert.equal(unauthorizedChecks.isError, true);
  assert.ok(unauthorizedChecks.text.includes('访问令牌无效'), unauthorizedChecks.text);

  fake.setScenario({ default: { stdout: 'not json at all', code: 0 } });
  const badJson = await call(client, 'get_repo', { repo: 'octo/repo' });
  assert.equal(badJson.isError, true);
  assert.ok(badJson.text.includes('不是合法 JSON'));
});

test('配置错误：缺少令牌 / 非法主机 / 找不到 gh 都返回可操作错误', async (t) => {
  const fake = createFakeGh(t);

  const noToken = await connect(fake, { GITHUB_CONN_TOKEN: '' });
  t.after(() => noToken.close());
  const missing = await call(noToken, 'list_repos');
  assert.equal(missing.isError, true);
  assert.ok(missing.text.includes('还没有填写访问令牌'));

  const badHost = await connect(fake, { GITHUB_CONN_HOST: 'https://github.com' });
  t.after(() => badHost.close());
  const hostResult = await call(badHost, 'list_repos');
  assert.equal(hostResult.isError, true);
  assert.ok(hostResult.text.includes('主机'));
  const listBadHost = await badHost.listTools();
  assert.ok(listBadHost.tools[0].description.startsWith('当前连接：（主机配置无效）。'));

  const missingGh = await connect(fake, { GITHUB_CONN_GH_PATH: path.join(fake.dir, 'no-such-gh') });
  t.after(() => missingGh.close());
  const ghResult = await call(missingGh, 'get_github_context');
  assert.equal(ghResult.isError, true);
  assert.ok(ghResult.text.includes('没有找到本机 GitHub CLI'), ghResult.text);
  assert.ok(ghResult.text.includes('brew install gh'));
  assert.ok(ghResult.text.includes('winget install'));
});

test('超时：超过 GITHUB_CONN_TIMEOUT_MS 中止子进程并提示', async (t) => {
  const fake = createFakeGh(t);
  fake.setScenario({ default: { stdout: '[]', delayMs: 5000 } });
  const client = await connect(fake, { GITHUB_CONN_TIMEOUT_MS: '300' });
  t.after(() => client.close());
  const started = Date.now();
  const result = await call(client, 'list_issues', { repo: 'octo/repo' });
  const elapsed = Date.now() - started;
  assert.equal(result.isError, true);
  assert.ok(result.text.includes('仍未结束'), result.text);
  assert.ok(result.text.includes('超时') || result.text.includes('中止'), result.text);
  assert.ok(elapsed < 4000, `应在超时后尽快返回，实际 ${elapsed}ms`);
});

test('取消：notifications/cancelled 立即中止 gh 子进程并返回已取消', async (t) => {
  const fake = createFakeGh(t);
  fake.setScenario({ default: { stdout: '[]', delayMs: 5000 } });
  const child = spawn(process.execPath, [serverPath], {
    env: makeEnv(fake),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode !== null) return;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 2000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        // 用 SIGTERM 而非 SIGKILL：让服务走 shutdown 清理私有配置目录。
        child.kill('SIGTERM');
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  let buffer = '';
  const messages = [];
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line !== '') messages.push(JSON.parse(line));
    }
  });
  const send = (message) => child.stdin.write(JSON.stringify(message) + '\n');
  const waitFor = async (predicate, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = messages.find(predicate);
      if (found !== undefined) return found;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('等待超时');
  };

  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  await waitFor((message) => message.id === 1, 3000);
  send({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'list_issues', arguments: { repo: 'octo/repo' } },
  });
  // 等 fake gh 真正开始执行（日志里出现 issue list）后再取消。
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (fake.calls().length > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(fake.calls().length > 0, 'fake gh 应已启动');
  const cancelAt = Date.now();
  send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
  const reply = await waitFor((message) => message.id === 2, 3000);
  const elapsed = Date.now() - cancelAt;
  assert.equal(reply.result?.isError, true);
  const text = reply.result?.content?.[0]?.text ?? '';
  assert.ok(text.includes('取消'), text);
  assert.ok(elapsed < 2500, `取消应迅速生效，实际 ${elapsed}ms`);
});

// ==== 8. 输入校验与选项注入 ====

test('输入校验：repo / 引用 / 工作流 / 参数边界被本地拦截', async (t) => {
  const fake = createFakeGh(t);
  const client = await connect(fake);
  t.after(() => client.close());
  fake.clearCalls();

  const cases = [
    ['get_repo', { repo: 'github.com/octo/repo' }],
    ['get_repo', { repo: 'octo/repo/extra' }],
    ['get_issue', { repo: 'octo/repo', number: -1 }],
    ['list_prs', { repo: 'octo/repo', state: 'bogus' }],
    ['list_prs', { repo: 'octo/repo', base: '-main' }],
    ['get_release', { repo: 'octo/repo', tag: 'v1..v2' }],
    ['get_commit', { repo: 'octo/repo', sha: 'not-hex' }],
    ['list_workflow_runs', { repo: 'octo/repo', status: 'BAD STATUS' }],
    ['list_workflow_runs', { repo: 'octo/repo', workflow: '-w' }],
    ['list_branches', { repo: 'octo/repo', per_page: 101 }],
    ['list_commits', { repo: 'octo/repo', ref: 'bad ref' }],
    ['merge_pr', { repo: 'octo/repo', number: 1, method: 'fast-forward' }],
    ['delete_release', { repo: 'octo/repo', tag: '-v1' }],
  ];
  for (const [name, args] of cases) {
    const result = await call(client, name, args);
    assert.equal(result.isError, true, `${name} 应拒绝 ${JSON.stringify(args)}`);
  }
  assert.equal(fake.calls().length, 0, '参数校验失败不应调用 gh');

  const unknown = await call(client, 'no_such_tool', {});
  assert.equal(unknown.isError, true);
  assert.ok(unknown.text.includes('未知工具'));
});

// ==== 9. 审查回归（M1–M3 / S1–S8 / P2） ====

test('get_release：--json 字段均为 gh release view 合法字段，详情映射正确（M1）', async (t) => {
  const fake = createFakeGh(t);
  const detail = {
    tagName: 'v1.2.3',
    name: 'Release 1.2.3',
    body: '## 变更\n- fix',
    isDraft: false,
    isPrerelease: false,
    publishedAt: '2026-01-02T03:04:05Z',
    createdAt: '2026-01-01T00:00:00Z',
    url: 'https://github.com/octo/repo/releases/tag/v1.2.3',
    author: { login: 'octo' },
    assets: [{ name: 'app.zip', size: 10 }],
    targetCommitish: 'main',
    isImmutable: true,
  };
  fake.setScenario({
    rules: [{ prefix: ['release', 'view'], stdout: JSON.stringify(detail) }],
    default: { stdout: '{}' },
  });
  const client = await connect(fake);
  t.after(() => client.close());
  fake.clearCalls();

  const result = await call(client, 'get_release', { repo: 'octo/repo', tag: 'v1.2.3' });
  assert.equal(result.isError, false, result.text);
  assert.equal(result.json.tagName, 'v1.2.3');
  assert.equal(result.json.name, 'Release 1.2.3');
  assert.equal(result.json.body, '## 变更\n- fix');
  assert.equal(result.json.publishedAt, '2026-01-02T03:04:05Z');
  assert.equal(result.json.createdAt, '2026-01-01T00:00:00Z');
  assert.equal(result.json.url, 'https://github.com/octo/repo/releases/tag/v1.2.3');
  assert.equal(result.json.author.login, 'octo');
  assert.equal(result.json.assets[0].name, 'app.zip');

  const argv = fake.calls().at(-1).argv;
  assert.deepEqual(argv.slice(0, 3), ['release', 'view', 'v1.2.3']);
  const fields = argv[argv.indexOf('--json') + 1].split(',');
  for (const field of ['tagName', 'name', 'body', 'publishedAt', 'createdAt', 'url', 'author', 'assets']) {
    assert.ok(fields.includes(field), '缺少字段 ' + field);
  }
  assert.ok(!fields.includes('isLatest'), 'gh release view 不支持 isLatest');
});

test('静态 --json 字段表：本机有 gh 时逐条对照 --help（无 gh 则跳过）', (t) => {
  let available = true;
  try {
    execFileSync('gh', ['--version'], { stdio: 'ignore' });
  } catch {
    available = false;
  }
  if (!available) {
    t.skip('本机未安装 gh');
    return;
  }
  for (const [key, fields] of Object.entries(GH_JSON_FIELDS)) {
    const [command, sub] = key.split(' ');
    let help;
    try {
      help = execFileSync('gh', [command, sub, '--help'], { encoding: 'utf8' });
    } catch (error) {
      help = String(error.stdout ?? '');
    }
    const helpText = typeof help === 'string' ? help : '';
    const index = helpText.indexOf('JSON FIELDS');
    assert.ok(index >= 0, key + ' 的 --help 缺少 JSON FIELDS');
    const block = helpText.slice(index + 'JSON FIELDS'.length).split('\n\n')[0];
    const allowed = new Set(block.split(/[,\n]/).map((item) => item.trim()).filter(Boolean));
    for (const field of fields) {
      assert.ok(allowed.has(field), key + ' 不允许字段 ' + field);
    }
  }
});

test('脱敏：小写 / 混合大小写 percent 编码、\\u002f、双重编码的令牌回显都被替换（M2）', async (t) => {
  const token = 'github_pat_AB/CD+EF"GH1234';
  const fake = createFakeGh(t);
  const encoded = encodeURIComponent(token);
  const variants = [
    token,
    token.toLowerCase(),
    encoded,
    encoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
    encoded.replace('%2F', '%2f').replace('%2B', '%2b'),
    token.replace(/\//g, '\\u002f'),
    token.replace(/\//g, '\\u002F'),
    encodeURIComponent(encoded),
  ];
  fake.setScenario({ default: { stdout: JSON.stringify({ echo: variants.join(' | ') }) } });
  const client = await connect(fake, { GITHUB_CONN_TOKEN: token });
  t.after(() => client.close());

  const result = await call(client, 'read_gh_api', { path: '/repos/o/r/echo' });
  assert.equal(result.isError, false, result.text);
  assert.equal(result.text.split('[REDACTED]').length - 1, variants.length, result.text);
  assert.ok(!result.text.includes('github_pat_AB'), result.text.slice(0, 300));
  assert.ok(!result.text.includes('AB%2f'), result.text.slice(0, 300));
  assert.ok(!result.text.includes('u002f'), result.text.slice(0, 300));

  // 纯文本输出里出现字面量 \u002f 形式也要脱敏。
  fake.setScenario({ default: { stdout: 'plain ' + token.replace(/\//g, '\\u002f') + ' tail\n' } });
  const textResult = await call(client, 'read_gh_api', { path: '/repos/o/r/text' });
  assert.equal(textResult.isError, false, textResult.text);
  assert.ok(!textResult.text.includes('github_pat_AB'), textResult.text);
  assert.ok(!textResult.text.includes('u002f'), textResult.text);
  assert.ok(textResult.text.includes('[REDACTED]'), textResult.text);
});

test('tools/list：备注（note）先脱敏再截断，误填令牌不会回显（M3）', async (t) => {
  const fake = createFakeGh(t);
  const note = '我的连接 ' + TOKEN + ' 备注';
  const client = await connect(fake, { GITHUB_CONN_NOTE: note });
  t.after(() => client.close());
  const { tools } = await client.listTools();
  const serialized = JSON.stringify(tools);
  assert.ok(!serialized.includes(TOKEN), 'tools/list 泄漏了备注里的令牌');
  assert.ok(!serialized.includes('ghp_testtoken'), 'tools/list 泄漏了令牌片段');
  assert.ok(tools[0].description.includes('[REDACTED]'), tools[0].description);
  const context = await call(client, 'get_github_context');
  assert.ok(!context.text.includes(TOKEN));
  assert.ok(!context.text.includes('ghp_testtoken'));

  // 令牌跨越备注 80 字符截断点时也不留下不完整片段。
  const boundaryNote = 'a'.repeat(75) + TOKEN;
  const client2 = await connect(fake, { GITHUB_CONN_NOTE: boundaryNote });
  t.after(() => client2.close());
  const listed = await client2.listTools();
  const boundarySerialized = JSON.stringify(listed.tools);
  assert.ok(!boundarySerialized.includes('ghp_testtoken'), '备注截断边界泄漏了令牌片段');
  assert.ok(listed.tools[0].description.startsWith('当前连接：'), listed.tools[0].description);
});

test('信号退出：SIGTERM 时清理私有 GH_CONFIG_DIR（S2）', async (t) => {
  const fake = createFakeGh(t);
  fake.setScenario({
    rules: [
      { prefix: ['--version'], stdout: 'gh version 2.89.0 (2026-03-26)\n' },
      { prefix: ['api', 'user'], stdout: JSON.stringify({ login: 'octo' }) },
    ],
    default: { stdout: '{}' },
  });
  const client = await connect(fake);
  t.after(() => client.close().catch(() => {}));
  const context = await call(client, 'get_github_context');
  assert.equal(context.isError, false, context.text);
  const configDir = fake.calls()[0].env.GH_CONFIG_DIR;
  assert.ok(existsSync(configDir), '运行期间应有私有配置目录');
  const pid = client.transport.pid;
  assert.ok(typeof pid === 'number' && pid > 0);
  process.kill(pid, 'SIGTERM');
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && existsSync(configDir)) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(existsSync(configDir), false, 'SIGTERM 后应清理私有配置目录');
});

test('退出中止在跑的子进程：SIGTERM / SIGINT / 关闭 stdin 都终止 gh 进程树并清理配置目录（N1）', async (t) => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (const trigger of ['SIGTERM', 'SIGINT', 'stdin']) {
    const fake = createFakeGh(t);
    const pidFile = path.join(fake.dir, 'gh.pid');
    const grandChildPidFile = path.join(fake.dir, 'child.pid');
    const exitMarker = path.join(fake.dir, 'gh-exit.txt');
    fake.setScenario({
      default: { stdout: '[]', delayMs: 8000 },
      pidFile,
      spawnChild: grandChildPidFile,
      exitMarker,
    });
    const child = spawn(process.execPath, [serverPath], {
      env: makeEnv(fake),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    t.after(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    });
    const exited = new Promise((resolve) => {
      child.on('exit', (code, signal) => resolve({ code, signal }));
    });
    const send = (message) => child.stdin.write(JSON.stringify(message) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'list_issues', arguments: { repo: 'octo/repo' } },
    });
    const waitForFile = async (file) => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (existsSync(file)) return true;
        await sleep(20);
      }
      return false;
    };
    assert.equal(await waitForFile(pidFile), true, trigger + '：fake gh 应已启动');
    assert.equal(await waitForFile(grandChildPidFile), true, trigger + '：应已派生子进程');
    const ghPid = Number(readFileSync(pidFile, 'utf8').trim());
    const grandChildPid = Number(readFileSync(grandChildPidFile, 'utf8').trim());
    const configDir = fake.calls()[0].env.GH_CONFIG_DIR;
    assert.ok(existsSync(configDir), '运行期间应有私有配置目录');
    assert.equal(alive(ghPid), true, 'gh 应仍在运行');

    const stopAt = Date.now();
    if (trigger === 'stdin') child.stdin.end();
    else child.kill(trigger);
    const exitInfo = await Promise.race([exited, sleep(5000).then(() => null)]);
    assert.notEqual(exitInfo, null, trigger + '：服务应在 5 秒内退出');

    // 延迟 8 秒的 gh 不应活到自然结束：现在（< 5s）就应已终止，连同它派生的子进程。
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && (alive(ghPid) || alive(grandChildPid))) await sleep(50);
    assert.equal(alive(ghPid), false, trigger + '：在跑的 gh 必须被终止（不能留孤儿）');
    assert.equal(alive(grandChildPid), false, trigger + '：gh 派生的子进程也必须被终止');
    assert.equal(existsSync(exitMarker), true, trigger + '：gh 应收到 SIGTERM 并被中止');
    assert.equal(existsSync(configDir), false, trigger + '：应在 gh 结束后清理私有配置目录');
    assert.ok(Date.now() - stopAt < 5000, trigger + '：中止应及时完成');
  }
});

test('编码分隔符 / 畸形多层编码 / 长度上限在本地拒绝且不调用 gh（S4 / S5）', async (t) => {
  const fake = createFakeGh(t);
  const client = await connect(fake);
  t.after(() => client.close());
  fake.clearCalls();

  const cases = [
    ['read_gh_api', { path: '/repos/o/r/%3Bfoo' }],
    ['read_gh_api', { path: '/repos/o/r%3Ffoo' }],
    ['read_gh_api', { path: '/repos/o/r%23foo' }],
    ['read_gh_api', { path: '/repos/o/r/%25%252e%25%252e/admin' }],
    ['read_gh_api', { path: '/repos/o/r/%c0%ae%c0%ae/admin' }],
    ['call_gh_api', { method: 'GET', path: '/repos/o/r/%3Bfoo' }],
    ['list_issues', { repo: 'octo/repo', search: 'x'.repeat(300) }],
    [
      'call_gh_api',
      { method: 'GET', path: '/repos/o/r/contents', query: { q: Array(5).fill('x'.repeat(1999)) } },
    ],
    [
      'trigger_workflow',
      {
        repo: 'octo/repo',
        workflow: 'ci.yml',
        ref: 'main',
        inputs: Object.fromEntries(Array.from({ length: 51 }, (_, i) => ['k' + i, 'v'])),
      },
    ],
    [
      'trigger_workflow',
      {
        repo: 'octo/repo',
        workflow: 'ci.yml',
        ref: 'main',
        inputs: Object.fromEntries(Array.from({ length: 5 }, (_, i) => ['k' + i, 'x'.repeat(1999)])),
      },
    ],
  ];
  for (const [name, args] of cases) {
    const result = await call(client, name, args);
    assert.equal(result.isError, true, name + ' 应拒绝：' + JSON.stringify(args).slice(0, 120));
  }
  assert.equal(fake.calls().length, 0, '本地拒绝不应调用 gh');
});

test('超时终止进程树：gh 派生的子进程也会被结束（S7）', async (t) => {
  const fake = createFakeGh(t);
  const pidFile = path.join(fake.dir, 'child.pid');
  fake.setScenario({ default: { stdout: '[]', delayMs: 20000 }, spawnChild: pidFile });
  const client = await connect(fake, { GITHUB_CONN_TIMEOUT_MS: '400' });
  t.after(() => client.close().catch(() => {}));
  const started = Date.now();
  const result = await call(client, 'list_issues', { repo: 'octo/repo' });
  assert.equal(result.isError, true, result.text);
  assert.ok(result.text.includes('超时') || result.text.includes('中止'), result.text);
  assert.ok(Date.now() - started < 5000, '应在超时后尽快返回');
  assert.ok(existsSync(pidFile), 'fake gh 应已派生子进程');
  const childPid = Number(readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(childPid) && childPid > 0);
  let alive = true;
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    try {
      process.kill(childPid, 0);
    } catch {
      alive = false;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(alive, false, 'gh 派生的子进程应在超时后被终止');
});

test('截断边界：diff / 文本输出里的令牌先脱敏再截断，不留不完整片段（P2）', async (t) => {
  const fake = createFakeGh(t);
  const diffText = 'x'.repeat(47985) + TOKEN + 'y'.repeat(500);
  fake.setScenario({ rules: [{ prefix: ['pr', 'diff'], stdout: diffText }], default: { stdout: '' } });
  const client = await connect(fake);
  t.after(() => client.close());
  const result = await call(client, 'get_pr_diff', { repo: 'octo/repo', number: 1 });
  assert.equal(result.isError, false, result.text);
  assert.equal(result.json.truncated, true);
  assert.ok(!result.text.includes('ghp_testtoken'), '截断边界泄漏了令牌片段');
  assert.ok(!result.text.includes('ABCDEFGH1234'));
  assert.ok(result.text.includes('[REDACTED]'));
});

test('构建确定性：从仓库根与插件目录运行 build.mjs，server.mjs 字节一致（S3）', () => {
  const dirRoot = mkdtempSync(path.join(os.tmpdir(), 'kepcup-mcp-github-cwd-root-'));
  const dirPlugin = mkdtempSync(path.join(os.tmpdir(), 'kepcup-mcp-github-cwd-plugin-'));
  try {
    execFileSync(process.execPath, [path.join(pluginDir, 'build.mjs'), '--no-zip', '--build-dir', dirRoot], {
      cwd: repoRoot,
      stdio: 'pipe',
    });
    execFileSync(process.execPath, [path.join(pluginDir, 'build.mjs'), '--no-zip', '--build-dir', dirPlugin], {
      cwd: pluginDir,
      stdio: 'pipe',
    });
    const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
    assert.equal(hash(path.join(dirRoot, 'server.mjs')), hash(path.join(dirPlugin, 'server.mjs')));
  } finally {
    rmSync(dirRoot, { recursive: true, force: true });
    rmSync(dirPlugin, { recursive: true, force: true });
  }
});
