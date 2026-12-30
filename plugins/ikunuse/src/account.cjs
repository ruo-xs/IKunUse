'use strict';
const { spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const { isAbsolute, join, delimiter } = require('node:path');
const { homedir } = require('node:os');
const { createInterface } = require('node:readline');
const { mergeIdentity } = require('./identity.cjs');

// Resolve only from absolute PATH entries, never the project containing the chat.
function executable() {
  if (isAbsolute(process.env.IKUNUSE_CODEX || '')) return [process.env.IKUNUSE_CODEX];
  const windows = process.platform === 'win32';
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const file = join(dir, windows ? 'codex.exe' : 'codex');
    if (existsSync(file)) return [file];
    if (windows) {
      const npm = join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      if (existsSync(npm)) return [process.execPath, npm];
    }
  }
  throw new Error('Codex CLI unavailable');
}

function readAccount(timeout = 9500, launch = executable, retry = true) {
  const deadline = Date.now() + timeout;
  return new Promise(resolve => {
    let child;
    try {
      const [file, ...args] = launch();
      child = spawn(file, [...args, 'app-server', '--listen', 'stdio://'], {
        cwd: homedir(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
      });
    } catch { return resolve({ error: '未找到 Codex CLI' }); }
    const replies = new Map(), timing={};
    const lines = createInterface({ input: child.stdout });
    const timer = setTimeout(() => finish(!replies.has(1) ? '账户查询超时' :
      fallback && !replies.has(4) ? '备用身份查询超时' : '用量查询超时'), timeout);
    let fallback = false, fallbackError;
    let closed = false;
    function finish(error, transient = false) {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.destroy();
      child.stdout.destroy();
      child.kill();
      // A retry must not reuse quota or identity from a previous login.
      const remaining = deadline - Date.now();
      if (transient && retry && remaining > 0) return resolve(readAccount(remaining, launch, false));
      const result=snapshot(replies.get(1),replies.get(2),replies.get(3),fallbackError || error,replies.get(4));
      if (result.userId && result.accountId) Object.assign(result,timing);
      resolve(result);
    }
    child.on('error', () => finish('Codex CLI 启动失败'));
    child.stdin.on('error', () => finish('账户连接中断'));
    lines.on('error', () => finish('账户连接中断'));
    lines.on('close', () => finish('账户连接中断'));
    const send = obj => child.stdin.write(JSON.stringify(obj) + '\n');
    lines.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (closed || ![0,1,2,3,4].includes(msg?.id) || msg.method || replies.has(msg.id)) return;
      if ((msg.id !== 0 && !replies.has(0)) || (msg.id === 4 && !fallback)) return;
      replies.set(msg.id, msg.error ? undefined : msg.result);
      // Quota and cumulative usage can arrive seconds apart, in either order.
      if (msg.id===2 && replies.get(2)) timing.limitsAt=Date.now();
      if (msg.id===3 && replies.get(3)) timing.lifetimeAt=Date.now();
      if (msg.id === 0) {
        if (!replies.get(0)) return finish('Codex 协议初始化失败');
        send({ method: 'initialized' });
        timing.queryStarted=Date.now();
        send({ id: 1, method: 'account/read', params: { refreshToken: false } });
        send({ id: 2, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } });
        send({ id: 3, method: 'account/usage/read', params: {} });
      } else if (msg.id === 1) {
        if (!replies.get(1)) return finish('登录身份查询失败', msg.error?.code === -32603);
        const current = snapshot(replies.get(1));
        if (current.error) return finish();
        if (!current.userId || !current.accountId) {
          fallback = true;
          send({ id: 4, method: 'accountSession/list', params: { refreshWorkspaceMetadata: false } });
        }
      } else if (msg.id === 4 && !replies.get(4)) {
        fallbackError = msg.error?.code === -32601 ? '备用身份接口不可用' : '备用身份查询失败';
      }
      if (replies.has(1) && replies.has(2) && replies.has(3) && (!fallback || replies.has(4))) finish();
    });
    send({ id: 0, method: 'initialize', params: {
      clientInfo: { name: 'ikunuse', version: require('../plugin.json').version }, capabilities: { experimentalApi: true }
    } });
  });
}

function activeLogin(list) {
  if (!Array.isArray(list?.sessions)) return null;
  const disagree = (a,b) => a != null && b != null && a !== b;
  if (disagree(list.activeSessionId,list.active_session_id) ||
      list.sessions.some(s=>disagree(s?.isActive,s?.is_active))) return null;
  const active = list.sessions.filter(s => (s?.isActive ?? s?.is_active) === true);
  if (!active.length) return {error:'未找到活动登录'};
  if (active.length > 1) return {error:'存在多个活动登录'};
  const session = active[0];
  const selected = list.activeSessionId ?? list.active_session_id;
  const id = session.sessionId ?? session.session_id;
  if (typeof id !== 'string' || !id.trim() || disagree(session.sessionId,session.session_id) ||
      (selected != null && selected !== id)) return null;
  const workspace = session.selectedWorkspaceAccountId ?? session.selected_workspace_account_id;
  if (!workspace || !(session.userId ?? session.user_id)) return {error:'活动登录身份字段不全'};
  if (session.workspaces != null && !Array.isArray(session.workspaces)) return null;
  if (session.workspaces?.length) {
    const matches = session.workspaces.filter(w => w?.accountId === workspace || w?.account_id === workspace);
    if (matches.length !== 1) return {error:'无法确定当前工作区'};
    const w = matches[0];
    if (disagree(w.accountId,w.account_id) || w.isDeactivated || w.is_deactivated ||
        w.canAccessWithSession === false || w.can_access_with_session === false)
      return {error:'工作区不可访问或信息冲突'};
  }
  return {session};
}

function snapshot(identity, limits, usage, error, list) {
  if (!identity) return { error: error || '无法确认登录状态' };
  if (identity.account?.type !== 'chatgpt') return { error: '请使用 ChatGPT 账号登录 Codex' };
  const ids = {};
  const {account,workspaceRouting,workspace_routing} = identity;
  mergeIdentity(ids, [identity.userId,identity.user_id,account.userId,account.user_id],
    [workspaceRouting?.chatgptAccountId,workspaceRouting?.chatgpt_account_id,
      workspace_routing?.chatgptAccountId,workspace_routing?.chatgpt_account_id,
      account.accountId,account.account_id,limits?.accountId,limits?.account_id]);
  const login = activeLogin(list);
  const active = login?.session;
  if (active) mergeIdentity(ids,[active.userId,active.user_id],
    [active.selectedWorkspaceAccountId,active.selected_workspace_account_id]);
  if (ids.identityConflict) return { error:'CLI 身份来源冲突', mismatch:true };
  if (list && !active && (!ids.userId || !ids.accountId))
    error = login?.error || '活动登录信息无效或冲突';
  const bucket = limits?.rateLimits ?? limits?.rate_limits;
  const plan = [account.planType,account.plan_type,bucket?.planType,bucket?.plan_type]
    .find(value=>typeof value==='string' && value.trim() && value.trim().toLowerCase()!=='unknown');
  return {
    ...ids, plan: plan?.trim(),
    limits: bucket, lifetime: usage?.summary?.lifetimeTokens ?? usage?.summary?.lifetime_tokens, error
  };
}

module.exports = { readAccount, snapshot, executable };
