'use strict';
const { transcript, attempts, selectMeter, defaultDir, history, ownerKey, issue } = require('./meter.cjs');
const { capture, settle, includeUnflushed } = require('./features.cjs');
const { observe, guard } = require('./guard.cjs');
const { readAccount } = require('./account.cjs');
const { report, verified } = require('./report.cjs');
const { device, display, pairing, sync } = require('./sync.cjs');
const { track, launchSample } = require('./tasks.cjs');

async function footer(dir, account, meter, interrupted, saved) {
  const text = report(meter, account, interrupted);
  let label;
  try { label = display(device(dir)); } catch { return text + ' · 本机存储不可用'; }
  const local = text + ' · ' + label;
  if (!verified(meter, account) || meter.tokens == null) return local;
  if (!saved) return local + ' · 历史写入失败';
  try {
    const cfg = pairing(dir, account);
    if (!cfg) return local;
    if (interrupted) return local + ' · 待同步';
    const result = await sync(dir, account, { cfg });
    if (result.future || result.expired) return local + ' · 部分记录过期或时间异常，请核对设备时钟';
    return local + (result.more ? ' · 部分待同步' : ' · 已同步');
  } catch { return local + ' · 同步失败，已保留本机记录'; }
}

function write(dir,stage,action) {
  try { return action(); } catch (e) {
    issue(dir,stage,e);
    if (![5,6].includes(e.errcode) && !['EBUSY','EAGAIN'].includes(e.code)) return;
    try { return action(); } catch (retry) { issue(dir,stage+'-retry',retry); }
  }
}

async function handle(event, dir = defaultDir(), read = readAccount, launch) {
  if (event?.hook_event_name==='SessionStart') {
    if (event.agent_id || event.source==='compact') return {};
    const child=require('node:child_process').spawn(process.execPath,
      ['--no-warnings',require.resolve('./recover.cjs'),'--startup'],
      {windowsHide:true,detached:true,stdio:'ignore',env:{...process.env,CODEX_HOME:require('node:path').dirname(dir)}});
    child.on('error',e=>issue(dir,'startup',e));
    child.unref();
    return {};
  }
  if (![event?.session_id, event?.turn_id].every(id => typeof id === 'string' && id.trim())) return {};
  const name = event.hook_event_name;
  if (['UserPromptSubmit','PreModelRequest','PostModelRequest'].includes(name)) {
    if (name !== 'UserPromptSubmit') write(dir,'capture',()=>capture(dir,event));
    if (name === 'PostModelRequest') write(dir,'attempt',()=>attempts(event,dir));
    write(dir,'observe',()=>observe(event,dir));
    if (!event.agent_id && (!event.thread_id || event.thread_id===event.session_id)) {
      const trace = name==='PostModelRequest' ? {requests:[],selections:[]} : null;
      const record = name==='PreModelRequest' ? {} : await transcript(event,trace).catch(()=>({}));
      if (trace && !trace.requests.some(r=>r.id===event.response_id))
        write(dir,'progress',()=>includeUnflushed(dir,event,record,trace));
      write(dir,'task',()=>track(dir,event,record,null,launch));
    }
    return {};
  }
  if (!['Stop','Interrupt'].includes(name)) return {};
  const started = performance.now();
  const local = write(dir,'attempts',()=>attempts(event,dir)) || {};
  const interrupted = name === 'Interrupt';
  const trace = { requests:[], selections:[event.selected_model], end:event.model };
  const record = await transcript(event,trace).catch(e => {issue(dir,'transcript',e);return {};});
  write(dir,'progress',()=>includeUnflushed(dir,event,record,trace));
  // Codex caps Interrupt at 3s. Reserve a second for process startup and local settlement.
  const budget = interrupted ? Math.floor(2000 - (performance.now() - started)) : 9500;
  const account = budget > 0 ? await read(budget).catch(() => ({ error: '账户查询失败' }))
    : { error: '账户查询超时' };
  const meter = selectMeter(record, local);
  const owner = verified(meter,account) ? ownerKey(account) : null;
  if (!meter.mismatch) {
    if (!meter.model && event.model) {
      meter.model = event.model;
      meter.modelLabel = '轮末模型';
    }
    trace.window = meter.contextWindow;
    trace.contextModel = meter.model;
    const check = write(dir,'guard',()=>guard(event,dir,trace,owner));
    meter.guard = check?.summary || '模型核验不可用';
    if (check) {
      if (check.resetContext) {
        meter.contextUsed = null;
        meter.contextWindow = null;
      }
      if ('current' in check) {
        meter.model = check.modelInSummary ? null : check.current;
        meter.modelLabel = check.label;
      }
    }
  }
  const saved = meter.tokens != null && owner ? write(dir,'history',()=>history(dir,account,{event,meter})) : null;
  write(dir,'task',()=>track(dir,event,meter,account));
  const stored = write(dir,'features',()=>{settle(dir,event,trace,owner,meter,saved?.tokens!=null);return true;});
  if (!stored) meter.guard = (meter.guard || '')+' · 特征写入失败，可运行 npm run recover';
  else if (!owner && !meter.mismatch) meter.guard += ' · 本机待核验';
  if (saved?.tokens != null) {
    const lifetime = saved.lifetime ?? (saved.tokens === meter.tokens ? account.lifetime : null);
    if (saved.tokens !== meter.tokens) meter.thread = null;
    meter.tokens = saved.tokens;
    meter.share = saved.share;
    meter.observed = saved.observed > 0;
    meter.partial = saved.observed === 2;
    return { systemMessage: await footer(dir, { ...account, lifetime }, meter, interrupted, true) };
  }
  return { systemMessage: await footer(dir, account, meter, interrupted, false) };
}

async function run() {
  let raw = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) raw += chunk;
  // Keep the report local. Writing it to stdout creates a second, in-chat banner.
  await handle(JSON.parse(raw),defaultDir(),readAccount,launchSample);
}

// A metering failure must never block a response or cause a continuation.
if (require.main === module || !require.main) run().catch(e => issue(defaultDir(),'hook',e));
module.exports = { handle };
