'use strict';
const fs = require('node:fs');
const { defaultDir, ownerKey } = require('../plugins/ikunuse/src/meter.cjs');
const { historyNames } = require('../plugins/ikunuse/src/session-names.cjs');
const { device, display, sync, pair, clientPath } = require('../plugins/ikunuse/src/sync.cjs');
const { readAccount } = require('../plugins/ikunuse/src/account.cjs');
const { missingIdentity } = require('../plugins/ikunuse/src/identity.cjs');
const { percent, historyShare } = require('../plugins/ikunuse/src/report.cjs');
const { initialize, server } = require('./hub.cjs');

function printSummary(result, local, names={}) {
  if (result.expired || result.future) console.warn('同步端已过期',result.expired,'条，时间超前待重试',result.future,'条。请核对设备时钟。');
  const total = result.devices.reduce((sum,d)=>sum + d.tokens,0);
  console.log('近 7 天已同步、去重的用量合计',total.toLocaleString('en-US'),'token');
  console.table(result.devices.map(d=>({
    设备:display(d) + (d.id===local.id ? ' 本机':''),
    会话:d.sessions,轮次:d.turns,token:d.tokens,占已同步用量:percent(d.tokens,total) || '—',
    估算轮次:d.estimates,多端上报:d.shared,最近连接:new Date(d.seen).toLocaleString('zh-CN')
  })));
  if (result.history.length) console.log('最近的轮次（最多 100 条）');
  for (const r of result.history) {
    console.log(new Date(r.ts).toLocaleString('zh-CN'), '设备',r.device.slice(0,8),
      '会话',names[r.session] || r.session.slice(0,8),'轮次',r.turn.slice(0,8),
      ['合计','估算','已知部分'][r.observed],r.tokens,'token',
      historyShare(r),r.shared ? '多端上报，已去重':'');
  }
}

async function run([command,arg,port]) {
  const dir = defaultDir();
  if (command === 'device') {
    const d = device(dir,arg);
    console.log(display(d),d.id);
    return;
  }
  if (command === 'unpair') {
    fs.rmSync(clientPath(dir),{force:true});
    console.log('本机已停止同步。已上传的历史按同步端的保留期限清理。');
    return;
  }
  if (command === 'hub') {
    const {app,host,port} = server(dir);
    app.on('error', err => { console.error('启动失败',err.code); process.exitCode=1; });
    app.listen(port,host,()=>console.log('同步服务已启动 https://' + host + ':' + port + ' ，按 Ctrl+C 停止'));
    return;
  }
  if (command === 'pair' && !arg) throw new Error('请提供配对文件路径');
  const account = await readAccount();
  if (!ownerKey(account)) throw new Error(account.error || missingIdentity('CLI ',account));
  if (command === 'init') {
    const path = initialize(dir,account,arg,port ? Number(port):undefined);
    console.log('请妥善保管配对文件',path);
    console.log('运行 npm run hub 后，在每台设备上使用 npm run pair -- "配对文件路径"');
    return;
  }
  if (command === 'pair') {
    await pair(dir,account,arg);
    console.log('配对成功',display(device(dir)));
  }
  const filter = command === 'devices' ? (arg || '') : '';
  if (filter && !/^[a-f0-9-]{8,36}$/.test(filter)) throw new Error('请使用设备 ID 前 8 位或完整 ID');
  const result = await sync(dir,account,{manual:true,filter});
  if (!result) throw new Error('当前账户未配对。请先运行 npm run pair，或用 npm run history 查看本机记录');
  printSummary(result,device(dir),historyNames(dir,account));
}

if (require.main === module) run(process.argv.slice(2)).catch(e=>{
  console.error('IKunUse',e.code || e.message);
  process.exitCode=1;
});
module.exports = { printSummary };
