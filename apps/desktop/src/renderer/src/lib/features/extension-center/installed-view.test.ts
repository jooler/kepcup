import { describe, expect, it } from 'vitest';
import { connectionsManageExit, installedManageExit, installedManageView } from './installed-view';

/**
 * 扩展中心「已安装」页插件卡管理流的视图 / 收尾判断（回归：OAuth 连接两次跳回插件网格）。
 *
 * 关键背景：首连期间 core 的临时行（`status: 'connecting'`）不在 `apps.connections.list`
 * 里，界面看到的连接数恒为 0——「流程进行中」必须压过「0 账号」与「该应用没有连接 = 被删」，
 * 否则面板（连同「在浏览器中继续」/「确认并完成连接」）会被卸载，用户被弹回插件网格。
 */

const CLOUDFLARE = { id: 'conn_cf', connectorId: 'cloudflare' };
const PH = { id: 'conn_ph', connectorId: 'producthunt' };

describe('installedManageView', () => {
  it('未点管理：插件网格', () => {
    expect(
      installedManageView({
        managingConnectorId: null,
        detailConnectionId: null,
        connections: [CLOUDFLARE],
        connecting: false,
      }),
    ).toEqual({ kind: 'grid' });
  });

  it('账号详情优先于管理流', () => {
    expect(
      installedManageView({
        managingConnectorId: 'producthunt',
        detailConnectionId: 'conn_ph',
        connections: [PH],
        connecting: false,
      }),
    ).toEqual({ kind: 'detail', connectionId: 'conn_ph' });
  });

  it('0 账号：首连面板（应用里另有别的连接也一样）', () => {
    expect(
      installedManageView({
        managingConnectorId: 'producthunt',
        detailConnectionId: null,
        connections: [CLOUDFLARE],
        connecting: false,
      }),
    ).toEqual({ kind: 'connect', connectorId: 'producthunt' });
  });

  it('流程进行中（连接行还是临时行，账号数 0）：留在首连面板', () => {
    expect(
      installedManageView({
        managingConnectorId: 'producthunt',
        detailConnectionId: null,
        connections: [CLOUDFLARE],
        connecting: true,
      }),
    ).toEqual({ kind: 'connect', connectorId: 'producthunt' });
  });

  it('流程进行中但账号已落库（重新授权 / 合并到既有账号）：仍留在面板，不换层', () => {
    expect(
      installedManageView({
        managingConnectorId: 'producthunt',
        detailConnectionId: null,
        connections: [PH],
        connecting: true,
      }),
    ).toEqual({ kind: 'connect', connectorId: 'producthunt' });
  });

  it('1 个账号：直进详情（流程结束后收口）', () => {
    expect(
      installedManageView({
        managingConnectorId: 'producthunt',
        detailConnectionId: null,
        connections: [CLOUDFLARE, PH],
        connecting: false,
      }),
    ).toEqual({ kind: 'detail', connectionId: 'conn_ph' });
  });

  it('多个账号：账号列表', () => {
    expect(
      installedManageView({
        managingConnectorId: 'producthunt',
        detailConnectionId: null,
        connections: [PH, { id: 'conn_ph2', connectorId: 'producthunt' }],
        connecting: false,
      }),
    ).toEqual({ kind: 'accounts', connectorId: 'producthunt' });
  });
});

describe('installedManageExit', () => {
  it('连接流程进行中：连接数恒为 0 也不算被删（第 1、2 次跳回的根因）', () => {
    expect(
      installedManageExit({
        connections: [CLOUDFLARE],
        managingConnectorId: 'producthunt',
        detailConnectionId: null,
        connecting: true,
      }),
    ).toEqual({ dropDetail: false, dropManage: false });
  });

  it('流程已结束、应用里仍有别的连接而该应用连接全没了：退出管理流（失败的首次连接保持在网格）', () => {
    expect(
      installedManageExit({
        connections: [CLOUDFLARE],
        managingConnectorId: 'producthunt',
        detailConnectionId: null,
        connecting: false,
      }),
    ).toEqual({ dropDetail: false, dropManage: true });
  });

  it('0 账号但应用里一条连接都没有：首连面板仍可达，不清管理态', () => {
    expect(
      installedManageExit({
        connections: [],
        managingConnectorId: 'producthunt',
        detailConnectionId: null,
        connecting: false,
      }),
    ).toEqual({ dropDetail: false, dropManage: false });
  });

  it('删掉应用里唯一的账号：退出已失效的详情，管理流留在首连面板', () => {
    expect(
      installedManageExit({
        connections: [],
        managingConnectorId: 'producthunt',
        detailConnectionId: 'conn_ph',
        connecting: false,
      }),
    ).toEqual({ dropDetail: true, dropManage: false });
  });

  it('账号行被删（断开 / 合并到别的行）：退出详情，管理流保留', () => {
    expect(
      installedManageExit({
        connections: [CLOUDFLARE, PH],
        managingConnectorId: 'producthunt',
        detailConnectionId: 'conn_gone',
        connecting: false,
      }),
    ).toEqual({ dropDetail: true, dropManage: false });
  });

  it('账号还在：什么都不动', () => {
    expect(
      installedManageExit({
        connections: [CLOUDFLARE, PH],
        managingConnectorId: 'producthunt',
        detailConnectionId: 'conn_ph',
        connecting: false,
      }),
    ).toEqual({ dropDetail: false, dropManage: false });
  });
});

describe('connectionsManageExit（「连接」分组）', () => {
  it('流程进行中：账号列表不被当成「账号全没了」', () => {
    expect(
      connectionsManageExit({
        connections: [],
        managingConnectorId: 'producthunt',
        detailConnectionId: null,
        connecting: true,
      }),
    ).toEqual({ dropDetail: false, dropManage: false });
  });

  it('账号全没了：退出列表（这里不存在 0 账号的首连面板，不用留）', () => {
    expect(
      connectionsManageExit({
        connections: [],
        managingConnectorId: 'producthunt',
        detailConnectionId: null,
        connecting: false,
      }),
    ).toEqual({ dropDetail: false, dropManage: true });
  });
});
