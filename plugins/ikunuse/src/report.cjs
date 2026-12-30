'use strict';
const { count, percent } = require('./meter.cjs');
const { missingIdentity } = require('./identity.cjs');
const { quota } = require('./short-samples.cjs');
const fmt = n => n.toLocaleString('en-US');
function historyShare(row) {
  const shares=row.shares || [];
  const current=shares.find(s=>s.shareTokens===row.tokens);
  const ratio=current?.share || percent(row.tokens,row.lifetime);
  const parts=ratio ? ['占账户累计 ' + ratio] : [];
  for (const s of shares) if (s!==current)
    parts.push('原轮末占账户累计 ' + s.share + '（按 ' + fmt(s.shareTokens) + ' token）');
  return parts.join(' · ') || '占账户累计 未记录';
}

function contextText(meter) {
  const model = typeof meter.model === 'string' && /^[\w.:/-]{1,100}$/.test(meter.model) ?
    (meter.modelLabel ? meter.modelLabel + ' ' : '') + meter.model + ' ' : '';
  const size = count(meter.contextWindow);
  const used = count(meter.contextUsed);
  if (!size) return model + '上下文上限未知';
  if (used === null) return model + '上下文上限 ' + fmt(size) + ' token（占用未知）';
  const share = percent(used,size,2) || '超出上限';
  return model + '上下文约 ' + fmt(used) + ' / ' + fmt(size) + ' token（' + share + '）';
}

// Only presentation depends on the plan. Both windows remain available to the ledger.
function quotaLayout(plan) {
  const name=typeof plan==='string' ? plan.trim().toLowerCase() : '';
  if (/^pro(?:[ _-]?lite)?$/.test(name)) return 'week';
  return name==='plus' ? 'dual' : 'auto';
}

function windows(limits,plan,placeholders=false) {
  const layout=quotaLayout(plan);
  let slots=[limits?.primary,limits?.secondary];
  if (layout!=='auto') {
    slots=(layout==='dual' ? [300,10080] : [10080]).map(minutes=>{
      const balance=quota(limits,minutes);
      return {windowDurationMins:minutes,resetsAt:balance?.reset,
        usedPercent:balance ? Number((100-balance.left).toFixed(6)) : null};
    });
  }
  return slots.map((w,i) => {
    const mins=w?.windowDurationMins ?? w?.window_minutes;
    const label = !count(mins) ? ['主窗口', '次窗口'][i] :
      mins === 10080 ? '周额度' : mins % 60 ? mins + '分钟额度' : mins / 60 + '小时额度';
    const used=w?.usedPercent ?? w?.used_percent;
    if (!Number.isFinite(used) || used < 0) return placeholders && layout!=='auto' ? label+' —' : undefined;
    const reset=w.resetsAt ?? w.resets_at;
    const date = new Date(reset * 1000);
    const when = count(reset) && Number.isFinite(date.getTime()) ?
      '（' + date.toLocaleString('zh-CN', { month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hourCycle:'h23' }) + ' 重置）' : '';
    return label + '已用 ' + used + '%' + when;
  }).filter(Boolean).join(' · ');
}

function accountText(account) {
  return [account.plan, count(account.lifetime) !== null ? '账户累计 ' + fmt(account.lifetime) + ' token' : '账户累计不可用',
    windows(account.limits,account.plan,true) || '订阅额度不可用', account.error || missingIdentity('CLI ',account)].filter(Boolean).join(' · ');
}

function verified(meter, account) {
  return !meter.mismatch && !meter.identityConflict && !account.mismatch && (!meter.provider || meter.provider === 'openai') &&
    !!meter.accountId && !!meter.userId &&
    meter.accountId === account.accountId && meter.userId === account.userId;
}

function report(meter, account, interrupted = false) {
  const parts = [interrupted ? 'IKunUse 中断' : 'IKunUse'];
  if (meter.mismatch) return parts[0] + ' · 会话标识不匹配，未统计';
  const tokens = count(meter.tokens);
  const prefix = meter.partial ? '本轮已知部分 ' : meter.observed ? '本轮本机估算 ' : '本轮 ';
  parts.push(tokens === null ? '本轮 token 不可用' : prefix + fmt(tokens) + ' token');
  const threadShare = percent(tokens, meter.thread);
  if (threadShare) parts.push('占会话 ' + threadShare);
  parts.push(contextText(meter));
  if (meter.guard) parts.push(meter.guard);
  if (meter.conflict) parts.push('本机计数有差异，采用宿主合计');
  if (meter.identityConflict) return parts.join(' · ') + ' · 会话身份来源冲突，未关联订阅';
  if (account.mismatch) return parts.join(' · ') + ' · CLI 身份来源冲突，未关联订阅';
  if (meter.provider && meter.provider !== 'openai') return parts.join(' · ') + ' · 非 OpenAI 提供方，未关联订阅';
  if (meter.userId && account.userId && meter.userId !== account.userId)
    return parts.join(' · ') + ' · 登录账户与会话不符（用户 ID 不同），未关联订阅';
  if (meter.accountId && account.accountId && meter.accountId !== account.accountId)
    return parts.join(' · ') + ' · 登录账户与会话不符（工作区 ID 不同），未关联订阅';
  const fallback = windows(meter.limits,account.plan);
  if (!verified(meter, account)) {
    const reasons = [meter.headerTooLarge ? '会话日志首行超限' : missingIdentity('会话',meter),
      missingIdentity('CLI ',account), account.error];
    parts.push(reasons.filter(Boolean).join('、') + '，未计算账户占比');
    if (fallback) parts.push('会话快照 ' + fallback);
    return parts.join(' · ');
  }
  const ratio = meter.share === undefined ? percent(tokens, account.lifetime) : meter.share;
  if (ratio) {
    parts.push('占账户累计 ' + ratio + '（快照 ' + fmt(account.lifetime) + '，可能延迟）');
  } else if (tokens !== null) parts.push(count(account.lifetime) == null ? '账户累计不可用' : '账户累计占比待同步');
  const current = windows(account.limits,account.plan);
  parts.push(current || (fallback ? '会话快照 ' + fallback : '订阅额度不可用'));
  if (account.error) parts.push(account.error);
  return parts.join(' · ');
}
module.exports = { report, accountText, percent, historyShare, windows, verified, quotaLayout };
