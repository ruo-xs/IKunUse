'use strict';
const { transcript, attempts, selectMeter, defaultDir, history, ownerKey } = require('./meter.cjs');
const { observe, guard } = require('./guard.cjs');
const { readAccount } = require('./account.cjs');
const { report, verified } = require('./report.cjs');
const { device, display, pairing, sync } = require('./sync.cjs');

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

async function handle(event, dir = defaultDir(), read = readAccount) {
  if (![event?.session_id, event?.turn_id].every(id => typeof id === 'string' && id.trim())) return {};
  const name = event.hook_event_name;
  if (!['PostModelRequest','Stop','Interrupt'].includes(name)) return {};
  let local = {};
  try { local = attempts(event, dir); } catch { /* transcript is independent of storage */ }
  if (name === 'PostModelRequest') {
    try { observe(event, dir); } catch { /* The host log is independent. */ }
    return {};
  }
  const interrupted = name === 'Interrupt';
  const trace = { requests:[], selections:[event.selected_model] };
  const [record, account] = await Promise.all([
    transcript(event,trace).catch(() => ({})),
    read(interrupted ? 1400 : 9500).catch(() => ({ error: '账户查询失败' }))
  ]);
  const meter = selectMeter(record, local);
  if (!meter.mismatch) {
    trace.window = meter.contextWindow;
    try {
      const summary = guard(event, dir, trace, verified(meter,account) ? ownerKey(account) : null);
      meter.guard = typeof summary === 'string' ? summary : '模型核验不可用';
    } catch { meter.guard = '模型核验不可用'; }
  }
  if (meter.tokens != null && verified(meter, account)) {
    let saved;
    try { saved = history(dir, account, { event, meter }); } catch { /* The footer still works. */ }
    if (saved?.tokens != null) {
      if (saved.tokens !== meter.tokens) meter.thread = null;
      meter.tokens = saved.tokens;
      meter.observed = saved.observed > 0;
      meter.partial = saved.observed === 2;
      return { systemMessage: await footer(dir, { ...account, lifetime: saved.lifetime ?? account.lifetime }, meter, interrupted, true) };
    }
  }
  return { systemMessage: await footer(dir, account, meter, interrupted, false) };
}

async function run() {
  let raw = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) raw += chunk;
  const result = await handle(JSON.parse(raw));
  if (result.systemMessage) console.log(JSON.stringify(result));
}

// A metering failure must never block a response or cause a continuation.
if (require.main === module || !require.main) run().catch(() => {});
module.exports = { handle };
