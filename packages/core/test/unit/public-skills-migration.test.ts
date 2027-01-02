import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { openDatabase, closeDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { migrationsUrl } from '../../src/start.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { mainVersionsAfter } from '../support/migration-versions.js';

/**
 * 0013_public_skills 升级路径：此前按 Bot 安装的预置技能（skill_library.
 * source_url = preset://... 的 bot_skills 行）整体转为公共技能；非预置来源的
 * 私有行不动。真实迁移目录 + user_version 回拨模拟旧库。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'public-skills-migration-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function openMainDb(): SqliteDatabase {
  const db = openDatabase({
    path: path.join(dir, `main-${Math.random().toString(36).slice(2, 8)}.db`),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  return db;
}

describe('0013 public_skills 迁移', () => {
  it('preset:// 的 bot_skills 行转为公共技能，私有行保留', () => {
    const db = openMainDb();
    // 1) 全量迁移到最新，再回拨到 0013 之前的形态（0013 之前也不存在 0014
    //    的 conversations 新列，一并摘除才能原样重放）
    runMigrations(db, migrationsUrl('main'));
    db.exec('drop table public_skills;');
    // 0077（团队服务器主体缝）的两张会话伴生表同样摘除（conversations 的子表，
    // 先于下面的 conversations 回退重建摘掉；回放 0077 时随重建恢复）。
    db.exec('drop table conversation_principals;');
    db.exec('drop table conversation_reads;');
    // 0040 重建了 conversations（goal / lead_bot_id、删 description / setup_state）：
    // 回退到 0002 的原始形态（project_id 也在其中），FK 关闭下重建，回放时才能原样重放。
    db.pragma('foreign_keys = OFF');
    db.exec(`create table conversations_old (
      id                TEXT PRIMARY KEY,
      type              TEXT NOT NULL CHECK (type IN ('direct', 'group')),
      title             TEXT,
      direct_bot_id     TEXT REFERENCES bots(id),
      project_id        TEXT,
      read_only         INTEGER NOT NULL DEFAULT 0,
      summary           TEXT,
      summary_upto_seq  INTEGER NOT NULL DEFAULT 0,
      last_seq          INTEGER NOT NULL DEFAULT 0,
      last_read_seq     INTEGER NOT NULL DEFAULT 0,
      last_message_at   INTEGER,
      created_at        INTEGER NOT NULL
    );`);
    db.exec(
      `insert into conversations_old
         (id, type, title, direct_bot_id, project_id, read_only, summary, summary_upto_seq,
          last_seq, last_read_seq, last_message_at, created_at)
       select id, type, title, direct_bot_id, workdir_id, read_only, summary, summary_upto_seq,
              last_seq, last_read_seq, last_message_at, created_at
         from conversations;`,
    );
    db.exec('drop table conversations;');
    db.exec('alter table conversations_old rename to conversations;');
    db.exec(
      "create unique index conversations_one_direct_per_bot on conversations(direct_bot_id) where type = 'direct' and read_only = 0;",
    );
    db.pragma('foreign_keys = ON');
    // 0016（管家与委派）的新增物同样摘除，回放时才能原样重建。
    db.exec('drop table delegations;');
    db.exec('drop index bots_one_active_butler;');
    db.exec('alter table bots drop column system_role;');
    // 0059（Bot 分类）也是增量列：回拨后要摘除，回放时才会重新 ADD COLUMN。
    db.exec('alter table bots drop column kind;');
    db.exec('alter table bots drop column avatar_mask;');
    // 0061（上传头像内边距）同为增量列，一并摘除。
    db.exec('alter table bots drop column avatar_padding;');
    // 0064（Bot 强调色）同样是在既有表上的增量列，回拨后要摘除，回放时才会重新
    // ADD COLUMN。
    db.exec('alter table bots drop column accent_color;');
    // 0065（左栏对话分组）的新表同样摘除（conversation_sidebar 指向 conversations，
    // 先删子表；回放时 0065 会重建并补上内置「未指定」行）。
    db.exec('drop table conversation_sidebar;');
    db.exec('drop table sidebar_sections;');
    // 0072（共享草稿）的新表同样摘除（回放时重建）。
    db.exec('drop table composer_drafts;');
    // 0073（按工具用量）的新表同样摘除（纯新增，回放时重建）。
    db.exec('drop table tool_usage_ledger;');
    // 0017（外部智能体）的新表同样摘除（approvals 重建可原样重放）。
    db.exec('drop table agent_sessions;');
    // 0024（连接应用）的新表同样摘除（纯新增，回放时重建）。
    // 0025（应用工具）的新表先摘除（外键指向 app_connections）。
    db.exec('drop table app_tool_grants;');
    db.exec('drop table app_connection_tools;');
    db.exec('drop table app_connections;');
    db.exec('drop table oauth_clients;');
    // 0022（D80）的 schedules 新列与 0037（D90 工作台）的重建同样回退：schedules 还原成
    // 0011 的形态（0037 的 todo_id 外键列不能直接 drop column），再摘掉工作台三表。
    db.exec(`create table schedules_old (
      id              TEXT PRIMARY KEY,
      bot_id          TEXT NOT NULL,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      kind            TEXT NOT NULL CHECK (kind IN ('once', 'cron')),
      run_at          INTEGER,
      cron            TEXT,
      timezone        TEXT NOT NULL,
      note            TEXT NOT NULL,
      commitment_id   TEXT,
      status          TEXT NOT NULL CHECK (status IN ('active', 'done', 'cancelled')),
      next_fire_at    INTEGER,
      last_fired_at   INTEGER,
      created_at      INTEGER NOT NULL
    );`);
    db.exec(
      `insert into schedules_old select id, bot_id, conversation_id, kind, run_at, cron, timezone,
         note, commitment_id, status, next_fire_at, last_fired_at, created_at from schedules;`,
    );
    db.exec('drop table schedules;');
    db.exec('alter table schedules_old rename to schedules;');
    db.exec('create index schedules_next on schedules(status, next_fire_at);');
    // main 0050（看板）的新表同样摘除（先卡片侧表再分栏；纯新增，回放时重建）。
    // board_cards 外键指向 todos，必须先于 todos 摘除。
    db.exec('drop table board_cards;');
    db.exec('drop table board_columns;');
    // main 0053（D104 插件系统）的两表同样摘除：plugin_items 外键指向 plugins，先摘账本。
    // main 0056（D105）的实例表同样摘除（config_json 列随 plugins 整表回退）。
    // mail_accounts.instance_id 外键指向 plugin_instances（0058），先摘 mail 侧再摘实例表。
    // main 0066（D107）的 im 账号表同样摘除（im_account_bots → im_accounts → plugin_instances，
    // 0066 重放时重建）。
    db.exec('drop table mail_account_bots;');
    db.exec('drop table mail_accounts;');
    db.exec('drop table im_account_bots;');
    db.exec('drop table im_accounts;');
    db.exec('drop table plugin_instances;');
    // main 0057（D105 P2）的项目叠加授权表同样摘除。
    db.exec('drop table project_plugins;');
    db.exec('drop table plugin_items;');
    db.exec('drop table plugins;');
    db.exec('drop table todo_runs;');
    db.exec('drop table todos;');
    // main 0063（D90 增强）的 memo_groups 表同样摘除（memos.group_id 的 FK 指向它）。
    db.exec('drop table memo_groups;');
    db.exec('drop table memos;');
    // main 0023（W7）的 watches 表同样摘除。
    db.exec('drop table watches;');
    // main 0024（辅助阅读便签）的 stickies 表同样摘除。
    db.exec('drop table stickies;');
    // main 0074（右栏对话便签）的 conversation_notes 表同样摘除（纯新增，回放时重建）。
    db.exec('drop table conversation_notes;');
    // main 0076（D125 插件运行时）的 plugin_storage 同样摘除（纯新增，回放时重建）。
    db.exec('drop table plugin_storage;');
    // main 0075（D124 能力模型插件化）给 usage_ledger 加的两列同样摘除
    // （ADD COLUMN 不可原样重放）；plugin_items / plugin_instances 随 0053/0056
    // 的摘除整表回退，0075 本体重放时重建。
    db.exec('alter table usage_ledger drop column capability;');
    db.exec('alter table usage_ledger drop column model_entry_id;');
    // 0080（团队服务器主体缝）给 usage_ledger 加的 principal_id 同为增量列。
    // 0078 给 messages 加的三列与触发器无需摘除：0018 重放按显式列拷贝重建
    // messages，触发器随旧表一并消失，0078 重放时再加。
    db.exec('alter table usage_ledger drop column principal_id;');
    // 0081（画像主体分桶）同样摘除：两个增量列直接 drop；profile_card 重建回
    // 0008 的单行形状（本夹具无画像行，回放 0081 时再重建）。
    db.exec('alter table profile_items drop column principal_key;');
    db.exec('alter table profile_proposals drop column principal_key;');
    db.exec('drop table profile_card;');
    db.exec(`create table profile_card (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  content     TEXT NOT NULL,
  compiled_at INTEGER NOT NULL
);`);
    // main 0026（D73 P2 污点外发）的 app_taint 表同样摘除（approvals 重建可原样重放）。
    db.exec('drop table app_taint;');
    // main 0043（污点外发的对话级放行）同样摘除（纯新增，回放时重建）。
    db.exec('drop table egress_allows;');
    // main 0044（git 远程持续授权）同样摘除（纯新增，回放时重建）。
    db.exec('drop table git_remote_grants;');
    // main 0047（D94 分享接收）的新表同样摘除（纯新增，回放时重建）。
    db.exec('drop table share_intakes;');
    // main 0049（D96 远程遥控）的新表同样摘除（纯新增，回放时重建；索引随表走）。
    db.exec('drop table remote_devices;');
    // main 0028（D81 bot widgets）的三表与 0029（P2 查询模板）同样摘除（先子后父）。
    db.exec('drop table widget_queries;');
    db.exec('drop table widget_docs;');
    db.exec('drop table widget_versions;');
    db.exec('drop table widgets;');
    // main 0069（D112 微应用用量）与 0070（P2 四表 + 审计）的新表同样摘除（回放时重建）。
    db.exec('drop table micro_app_usage;');
    // 0071（审查修复：推送去重持久化 + 审计补外键）同样摘除，回放时重建。
    db.exec('drop table micro_app_diag_pushes;');
    db.exec('drop table micro_app_files;');
    db.exec('drop table micro_app_collections;');
    db.exec('drop table micro_app_context;');
    db.exec('drop table micro_app_diagnostics;');
    db.exec('drop table micro_app_audit;');
    // main 0084（AI 内容举报）的两张表同样摘除，回放时重建。
    db.exec('drop table report_outbox;');
    db.exec('drop table message_reactions;');
    // main 0031（D84 邮件）的新表同样摘除，回放时才能重建（0058 的 instance_id 列
    // 已随整表摘除，回放 0058 时重建）。
    // main 0036（D88 资产移交）的两张表同样摘除（先子后父）。
    db.exec('drop table bot_handover_items;');
    db.exec('drop table bot_handovers;');
    // main 0038（D92 T0-2）的改名同样回退，回放时才能原样重放。
    db.exec('alter table workdirs rename to projects;');
    // conversations 的 project_id 已在上面的回退重建中恢复；这里只回退 run_changes。
    db.exec('alter table run_changes rename column workdir_id to project_id;');
    // main 0041（D92 T1a WP2）DROP 掉 chains 换成 episodes：与其它新表相反，
    // 回放要求 chains 以 0006 的原形态**存在**、episodes **不存在**——首轮全量
    // 已经把 chains 删掉、把 episodes 建了出来，这里恢复 / 摘除。
    db.exec('drop table episodes;');
    db.exec(`create table chains (
      id              TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      root_batch_id   TEXT NOT NULL,
      max_depth_seen  INTEGER NOT NULL,
      tokens_used     INTEGER NOT NULL DEFAULT 0,
      created_at      INTEGER NOT NULL
    );`);
    db.exec('create index chains_by_conversation on chains(conversation_id);');
    // main 0030（直发，无待发送队列）已删掉 drafts 表与 attachments.draft_id，
    // 而 0018 的 attachments 重建按列名引用 draft_id——按 0002 的原始形态补回，
    // 才能原样重放 0013 之后的迁移。
    db.exec(`create table drafts (
      id               TEXT PRIMARY KEY,
      conversation_id  TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      position         INTEGER NOT NULL,
      text             TEXT NOT NULL,
      mentions_json    TEXT NOT NULL DEFAULT '[]',
      reply_to         TEXT,
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL
    );`);
    db.exec('alter table attachments add column draft_id TEXT;');
    db.exec(
      `insert into skill_library (id, name, source_url, commit_oid, content_hash, rel_path, scan_json, imported_at)
       values ('skl_preset', 'docx', 'preset://docx', '1.0.0', 'hashpreset', 'skills-library/docx@hashpreset', '{}', 1),
              ('skl_private', 'docx', 'https://example.com/docx.git', '${'a'.repeat(40)}', 'hashprivate', 'skills-library/docx@hashprivate', '{}', 2);`,
    );
    db.exec(
      `insert into bot_skills (bot_id, name, kind, library_id, status, status_reason, created_at, updated_at) values
         ('bot_a', 'docx', 'imported', 'skl_preset', 'active', null, 10, 10),
         ('bot_b', 'docx', 'imported', 'skl_preset', 'active', null, 11, 11),
         ('bot_a', 'deploy', 'imported', 'skl_private', 'active', null, 12, 12);`,
    );
    // 0085（Bot 条件触发器）同样摘除：两张表整个删掉，0085 重放时原样重建。
    db.exec('drop table triggers;');
    db.exec('drop table host_boots;');
    // 0086（本机技能扫描结果）同位置摘除；if exists：该迁移尚未落地时夹具照样可用。
    db.exec('drop table if exists local_skills;');
    // 0088（项目组插件连接授权）同位置摘除；if exists：该迁移尚未落地时夹具照样可用。
    db.exec('drop table if exists project_plugin_connections;');
    // 0089（D151 对话压缩记录）同位置摘除；if exists：该迁移尚未落地时夹具照样可用。
    db.exec('drop table if exists conversation_compactions;');
    // 0090（对话级权限级别）同位置摘除；if exists：该迁移尚未落地时夹具照样可用。
    db.exec('drop table if exists permission_modes;');
    // 0091（D152 SSH 运维）同位置摘除；if exists：该迁移尚未落地时夹具照样可用。
    // 先子表后主表，避免 FK 引用。
    db.exec('drop table if exists ssh_host_grants;');
    db.exec('drop table if exists ssh_known_hosts;');
    db.exec('drop table if exists ssh_host_bots;');
    db.exec('drop table if exists ssh_host_jumps;');
    db.exec('drop table if exists ssh_hosts;');
    // 0093（D156 双向历史）的新表同样摘除；im_accounts / im_account_bots 随
    // 0066 整表回退（上面的 im 侧摘除），history_seq 列随之消失。
    db.exec('drop table if exists im_history;');
    // 0094（多工作目录）的新表同位置摘除，否则回拨后重放 0094 会因表已存在失败。
    db.exec('drop table if exists conversation_workdirs;');
    // 0095（远程推送登记）的新表同位置摘除，否则回拨后重放 0095 会因表已存在失败。
    db.exec('drop table if exists remote_push_tokens;');
    db.exec('drop table if exists bot_chat_state;');
    // 0097（跨实例委派）的新表同位置摘除，否则回放 0097 会因表已存在失败；
    // delegations 随 0016 整表回退，0097/0098 的增量列与索引随之消失，无需另摘。
    db.exec('drop table if exists remote_delegations;');
    // 0100（Connect 真人会话左栏映射）的新表同位置摘除，否则回放 0100 会因表已存在失败。
    db.exec('drop table if exists connect_conversation_sidebar;');
    // 0101（委派 follow-up outbox）的新表同位置摘除，否则回放 0101 会因表已存在失败。
    db.exec('drop table if exists delegation_followups;');
    // 0105（工作台待办清单）新表同位置摘除，否则回放 0105 会因表已存在失败。
    db.exec('drop table if exists checklist_items;');
    // 0106（Bot OKR）新表同位置摘除。
    db.exec('drop table if exists okr_key_results; drop table if exists okr_goals;');
    // 0107（工作台待办反馈）新表同位置摘除。
    db.exec('drop table if exists checklist_feedback;');
    db.pragma('user_version = 12');

    // 2) 升级：应用 0013 与其后新增的迁移
    const applied = runMigrations(db, migrationsUrl('main'));
    expect(applied.map((m) => m.version)).toEqual(mainVersionsAfter(12));

    // 3) 断言：预置引用 → 一条公共行；bot_skills 的预置行清掉，私有行保留
    const pub = db.prepare('select name, library_id, status from public_skills').all() as Array<{
      name: string;
      library_id: string;
      status: string;
    }>;
    expect(pub).toEqual([{ name: 'docx', library_id: 'skl_preset', status: 'active' }]);
    const botRows = db
      .prepare('select bot_id, name, library_id from bot_skills order by bot_id, name')
      .all() as Array<{ bot_id: string; name: string; library_id: string }>;
    expect(botRows).toEqual([{ bot_id: 'bot_a', name: 'deploy', library_id: 'skl_private' }]);
    // 库条目都还在（引用计数由运行时 GC 负责，迁移不删内容）
    const libs = db.prepare('select count(*) as n from skill_library').get() as { n: number };
    expect(libs.n).toBe(2);
    closeDatabase(db);
  });

  it('全新库直接迁移：public_skills 表存在且为空', () => {
    const db = openMainDb();
    runMigrations(db, migrationsUrl('main'));
    const rows = db.prepare('select count(*) as n from public_skills').get() as { n: number };
    expect(rows.n).toBe(0);
    closeDatabase(db);
  });
});
