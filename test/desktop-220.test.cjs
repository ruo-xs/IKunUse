'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {once}=require('node:events');
const {spawn}=require('node:child_process');
const {createInterface}=require('node:readline');
const WebSocket=require('ws');
const {initialize,server}=require('../scripts/hub.cjs');
const {config,pair}=require('../plugins/ikunuse/src/sync.cjs');
const {key,history}=require('../plugins/ikunuse/src/meter.cjs');
const {frame,overview}=require('../plugins/ikunuse/src/live.cjs');
const {windows,accountText}=require('../plugins/ikunuse/src/report.cjs');

const a={userId:'user-test',accountId:'workspace-test-A',lifetime:1000};
const b={...a,accountId:'workspace-test-B'};
async function setup(t) {
  const dir=fs.mkdtempSync(join(tmpdir(),'ikunuse-desktop-'));
  const file=initialize(dir,a,'127.0.0.1'),cfg=config(file);
  const app=server(dir).app,cleanup=[];
  t.after(async()=>{
    for (const stop of cleanup) await stop();
    await new Promise(resolve=>{app.closeAllConnections();app.close(resolve);});
    fs.rmSync(dir,{force:true,recursive:true});
  });
  app.listen(0,cfg.host);
  await once(app,'listening');
  cfg.port=app.address().port;
  fs.writeFileSync(file,JSON.stringify(cfg));
  return {dir,file,cfg,cleanup};
}

test('在线切换工作区、失验与重试不向桌面管道重发旧标题或任务',{timeout:20000},async t=>{
  const {dir,file,cleanup}=await setup(t);
  const home=join(dir,'home'),local=join(home,'ikunuse');
  await pair(local,a,file);
  for (const [session,account] of [['A',a],['B',b]]) {
    history(local,account,{event:{session_id:session,turn_id:'t'},meter:{tokens:20}});
    fs.appendFileSync(join(home,'session_index.jsonl'),JSON.stringify({id:session,thread_name:'标题'+session})+'\n');
  }
  // Mark each read in the same pipe so even a single stale publication is observable.
  const stub=join(dir,'account-stub.cjs');
  const results=[a,b,{...b,plan:'plus'},{error:'账户查询超时'},b,{...b,mismatch:true},a];
  fs.writeFileSync(stub,`
    const results=${JSON.stringify(results)};
    require(${JSON.stringify(require.resolve('../plugins/ikunuse/src/account.cjs'))}).readAccount=async()=>{
      process.stdout.write('{"reading":true}\\n');
      return results.shift();
    };`);
  const child=spawn(process.execPath,['--no-warnings','-r',stub,require.resolve('../plugins/ikunuse/src/dashboard.cjs')],
    {env:{...process.env,CODEX_HOME:home},windowsHide:true});
  cleanup.push(async()=>{if (child.exitCode===null) {child.stdin.end();await once(child,'exit');}});
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const next=async()=>JSON.parse((await lines.next()).value);
  async function read() {
    child.stdin.write('refresh\n');
    while (!(await next()).reading) {}
    return next();
  }
  let online;
  do {
    online=await next();
    assert.equal(online.error,undefined);
    if (online.network) assert.ok(['connecting','online'].includes(online.network.status));
  } while (online.network?.status!=='online');
  assert.equal(online.sessionNames[key(['A'])],'标题A');
  const switched=await read();
  assert.deepEqual(switched.rows.map(r=>r.session),[key(['B'])]);
  assert.deepEqual(switched.sessionNames,{[key(['B'])]:'标题B'});
  assert.equal(switched.network,undefined);
  assert.ok(Number.isSafeInteger(online.accountGeneration) && switched.accountGeneration>online.accountGeneration);
  assert.equal((await read()).accountGeneration,switched.accountGeneration);
  const retry=await read();
  assert.deepEqual(retry.rows,[]);
  assert.deepEqual(retry.sessionNames,{});
  assert.ok(retry.accountGeneration>switched.accountGeneration);
  assert.ok((await next()).reading);
  const refreshed=await next();
  assert.ok(refreshed.accountGeneration>retry.accountGeneration);
  const conflict=await read();
  assert.deepEqual(conflict.rows,[]);
  assert.ok(conflict.accountGeneration>refreshed.accountGeneration);
  const back=await read();
  assert.ok(back.accountGeneration>conflict.accountGeneration);
  assert.equal(back.sessionNames[key(['A'])],'标题A');
});

test('命令行所有套餐使用相同的有效性检查并保留其他时长',()=>{
  const primary={windowDurationMins:300,usedPercent:0};
  const secondary={window_minutes:45,used_percent:55};
  for (const plan of ['Team',undefined]) {
    for (const invalid of [{resetsAt:1},{usedPercent:240},{usedPercent:NaN},{usedPercent:-1},
                           {window_minutes:10080},{used_percent:23},{windowDurationMins:2.5}])
      assert.equal(windows({primary:{...primary,...invalid},secondary},plan),'45分钟额度已用 55%');
    assert.equal(windows({primary,secondary:primary},plan),'5小时额度已用 0%');
    assert.equal(windows({primary,secondary:{...primary,usedPercent:1}},plan),'');
    assert.equal(windows({primary,secondary},plan),'5小时额度已用 0% · 45分钟额度已用 55%');
  }
  assert.match(accountText({plan:'plus',limits:{primary:{...primary,resetsAt:1}}}),/5小时额度 — · 周额度 —/);
  assert.equal(windows({primary},'ProLite',true),'周额度 —');
});

test('周余额兼容无重置时间的旧帧，过滤非法余额及过期时间，不带出本地代次和标题',()=>{
  const send=week=>JSON.parse(frame('owner',{id:'A'},{rows:[],week,accountGeneration:7,sessionNames:{a:'私有标题'}}));
  const reset=Math.floor(Date.now()/1000)+3600;
  assert.equal(send({left:63,reset:null}).left,63);
  assert.equal(send({left:0,reset}).weekReset,reset);
  for (const week of [{left:63,reset:1},{left:101},{left:-1},{left:0,reset:'bad'},{left:0,reset:reset+.1}]) {
    assert.equal(send(week).left,null);
    assert.equal(send(week).weekReset,undefined);
  }
  assert.doesNotMatch(JSON.stringify(send({left:0,reset})),/accountGeneration|sessionNames|私有标题/);
  const read=attrs=>overview('B',{history:[],devices:[]},[{id:'A',left:63,...attrs}],a).devices[0];
  assert.equal(read({}).left,63);
  assert.equal(read({weekReset:reset}).weekReset,reset);
  assert.equal(read({weekReset:1}).left,null);
});

test('WSS 转发周重置时间并独立使周余额过期，拒绝非法重置时间',{timeout:10000},async t=>{
  const {cfg,cleanup}=await setup(t);
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const ws=new WebSocket('wss://'+cfg.host+':'+cfg.port+'/v1/live',
    {ca:cfg.ca,headers:{Authorization:'Bearer '+cfg.token}});
  cleanup.push(()=>ws.terminate());
  await once(ws,'open');
  const reset=Math.floor(now/1000)+300;
  const msg={owner:cfg.owner,device:{id:'11111111-1111-4111-a111-111111111111',name:'A'},
    tasks:[],left:0,weekReset:reset,short:{left:17,reset:reset+600}};
  async function roundtrip(packet) {
    ws.send(JSON.stringify(packet));
    return JSON.parse((await once(ws,'message'))[0]).live[0];
  }
  assert.equal((await roundtrip(msg)).weekReset,reset);
  now=reset*1000;
  const expired=await roundtrip(msg);
  assert.equal(expired.left,null);
  assert.equal(expired.short.left,17);
  now+=1000;
  assert.equal((await roundtrip({...msg,left:63,weekReset:undefined})).left,63);
  now+=1000;
  ws.send(JSON.stringify({...msg,weekReset:'bad'}));
  assert.equal((await once(ws,'close'))[0],1008);
});
