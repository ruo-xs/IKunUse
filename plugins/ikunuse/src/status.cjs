'use strict';
const { readAccount } = require('./account.cjs');
const { accountText, historyShare } = require('./report.cjs');
const { sessionNames } = require('./session-names.cjs');
const { history, defaultDir } = require('./meter.cjs');
const { device, display } = require('./sync.cjs');
const { modelHistory } = require('./guard.cjs');
const { overview } = require('./features.cjs');

readAccount().then(account => {
  console.log(accountText(account));
  if (process.argv.includes('--history')) {
    console.log('本机',display(device(defaultDir())));
    const limit = process.argv.includes('--all') ? -1 : 20;
    const rows = history(defaultDir(),account,null,limit);
    const names = sessionNames(defaultDir(),rows);
    const checks = modelHistory(defaultDir(),account,-1);
    if (!rows.length) console.log('本机没有当前账号的已核验记录。');
    for (const row of rows) {
      console.log(new Date(row.ts).toLocaleString('zh-CN'), '会话', names[row.session] || row.session.slice(0,8),
        '轮次', row.turn.slice(0,8), ['合计','估算','已知部分'][row.observed], row.tokens, 'token',
        historyShare(row));
      for (const check of checks.filter(c => c.turn === row.turn && c.session === row.session)) {
        console.log('  模型锁定码',check.scope,check.model || '未知',check.summary);
      }
    }
  }
  if (process.argv.includes('--features') || process.argv.includes('--history')) {
    const {pending,rows}=overview(defaultDir(),account);
    if (pending.length) console.log('本机未结算（不计入账户）',pending.map(r=>r.reason+' '+r.n+' 轮').join('，'));
    if (process.argv.includes('--features')) console.table(rows);
  }
  if (!account.limits && account.lifetime == null) process.exitCode = 1;
});
