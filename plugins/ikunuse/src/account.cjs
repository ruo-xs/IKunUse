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

function readAccount(timeout = 9500, launch = executable) {
  return new Promise(resolve => {
    let child;
    try {
      const [file, ...args] = launch();
      child = spawn(file, [...args, 'app-server', '--listen', 'stdio://'], {
        cwd: homedir(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
      });
    } catch { return resolve({ error: '未找到 Codex CLI' }); }
    const replies = new Map();
    const lines = createInterface({ input: child.stdout });
    const timer = setTimeout(() => finish('账户查询超时'), timeout);
    let fallbackTimer;
    let closed = false;
    function finish(error) {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      clearTimeout(fallbackTimer);
      lines.close();
      child.stdin.destroy();
      child.stdout.destroy();
      child.kill();
      resolve(snapshot(replies.get(1), replies.get(2), replies.get(3), error, replies.get(4)));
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
      if (msg.id === 4 && !fallbackTimer) return;
      replies.set(msg.id, msg.result);
      if (msg.id === 0) {
        if (!msg.result) return finish('Codex 协议初始化失败');
        send({ method: 'initialized' });
        send({ id: 1, method: 'account/read', params: { refreshToken: false } });
        send({ id: 2, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } });
        send({ id: 3, method: 'account/usage/read', params: {} });
      }
      if (![1, 2, 3].every(id => replies.has(id))) return;
      if (!fallbackTimer) {
        const current = snapshot(replies.get(1),replies.get(2),replies.get(3));
        if (!current.error && (!current.userId || !current.accountId)) {
          fallbackTimer = setTimeout(() => finish('备用身份查询超时'), 1000);
          send({ id: 4, method: 'accountSession/list', params: { refreshWorkspaceMetadata: false } });
          return;
        }
      }
      finish();
    });
    send({ id: 0, method: 'initialize', params: {
      clientInfo: { name: 'ikunuse', version: '1.1.1' }, capabilities: { experimentalApi: true }
    } });
  });
}

function activeLogin(list) {
  if (!Array.isArray(list?.sessions)) return null;
  const disagree = (a,b) => a != null && b != null && a !== b;
  if (disagree(list.activeSessionId,list.active_session_id) ||
      list.sessions.some(s=>disagree(s?.isActive,s?.is_active))) return null;
  const active = list.sessions.filter(s => (s?.isActive ?? s?.is_active) === true);
  if (active.length !== 1) return null;
  const session = active[0];
  const selected = list.activeSessionId ?? list.active_session_id;
  const id = session.sessionId ?? session.session_id;
  if (typeof id !== 'string' || !id.trim() || disagree(session.sessionId,session.session_id) ||
      (selected != null && selected !== id)) return null;
  const workspace = session.selectedWorkspaceAccountId ?? session.selected_workspace_account_id;
  if (!workspace || !(session.userId ?? session.user_id)) return null;
  if (session.workspaces != null && !Array.isArray(session.workspaces)) return null;
  if (session.workspaces?.length) {
    const matches = session.workspaces.filter(w => w?.accountId === workspace || w?.account_id === workspace);
    if (matches.length !== 1) return null;
    const w = matches[0];
    if (disagree(w.accountId,w.account_id) || w.isDeactivated || w.is_deactivated ||
        w.canAccessWithSession === false || w.can_access_with_session === false) return null;
  }
  return session;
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
  const active = activeLogin(list);
  if (active) mergeIdentity(ids,[active.userId,active.user_id],
    [active.selectedWorkspaceAccountId,active.selected_workspace_account_id]);
  if (ids.identityConflict) return { error:'CLI 身份来源冲突', mismatch:true };
  const bucket = limits?.rateLimits ?? limits?.rate_limits;
  return {
    ...ids, plan: bucket?.planType ?? bucket?.plan_type ?? account.planType ?? account.plan_type,
    limits: bucket, lifetime: usage?.summary?.lifetimeTokens ?? usage?.summary?.lifetime_tokens, error
  };
}

module.exports = { readAccount, snapshot };
