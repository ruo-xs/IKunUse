'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { once } = require('node:events');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { device, sync, pair, pairing, config, clientPath } = require('../plugins/ikunuse/src/sync.cjs');
const { history, withDb, key, retention, turnKey } = require('../plugins/ikunuse/src/meter.cjs');
const { dashboard } = require('../plugins/ikunuse/src/dashboard.cjs');
const { sample } = require('../plugins/ikunuse/src/tasks.cjs');
const { handle } = require('../plugins/ikunuse/src/hook.cjs');
const { initialize, server } = require('../scripts/hub.cjs');
const { createLive,frame,overview } = require('../plugins/ikunuse/src/live.cjs');
const { setTimeout:wait } = require('node:timers/promises');
const account = { userId:'mock-user',accountId:'mock-workspace',lifetime:10000 };
const localHost = '127.0.0.1';
const query = {manual:true};
function temp(t) {
  const dir = fs.mkdtempSync(join(tmpdir(),'ikunuse-sync-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function save(dir,session,tokens,turn='same-turn',meter={},user=account) {
  history(dir,user,{event:{session_id:session,turn_id:turn},meter:{tokens,...meter}});
}
async function open(app,port=0) {
  app.listen(port,localHost);
  await once(app,'listening');
  return app.address().port;
}
async function setup(t) {
  const dir=temp(t),a=join(dir,'a'),b=join(dir,'b');
  const file=initialize(dir,account,localHost);
  const {app}=server(dir);
  t.after(()=>{app.closeAllConnections();app.close()});
  const port=await open(app);
  fs.writeFileSync(file,JSON.stringify({...config(file),port}));
  device(a,'公司');device(b,'家里');
  await Promise.all([pair(a,account,file),pair(b,account,file)]);
  return {dir,a,b,file,app,port};
}

const id=s=>key([s])+key(['same-turn']);

// The two devices use different sessions but intentionally reuse the same turn ID.
for (const [name,endA,startB,endB,lifetimeA,lifetimeB,ratioA,ratioB,unitsA] of [
  ['B 先结束',15,5,10,1040000,1035000,'0.961538','2.898551',2272727],
  ['A 先结束',10,5,15,1025000,1040000,'0.975610','2.884615',2043478],
  ['同时结束',15,5,15,1040000,1040000,'0.961538','2.884615',1842105],
  ['完全无重叠',5,10,15,1010000,1040000,'0.990099','2.884615',1000000],
  ['同时结束但 A 的账户快照延迟',15,5,15,1030000,1040000,'0.970874','2.884615',1842105],
]) for (const dual of [false,true]) test('双端真实钩子与同步账本：'+name+(dual?'（双额度）':''),async t=>{
  const {a,b}=await setup(t);
  const base=Date.now()-1200000,reset=Math.floor(base/1000)+86400;
  let clock=base;
  t.mock.method(Date,'now',()=>clock);
  const shortReset=Math.floor(base/1000)+3600;
  const snapshot=(left,lifetime)=>({...account,lifetime,limits:{
    primary:dual?{window_minutes:300,used_percent:20+(80-left)*2,resets_at:shortReset}:null,
    secondary:{windowDurationMins:10080,usedPercent:100-left,resetsAt:reset}
  }});
  function client(dir,session,lifetime,tokens,ratio) {
    const file=join(dir,'session.jsonl');
    const event={session_id:session,turn_id:'same-turn',transcript_path:file};
    const log=(type,payload)=>fs.appendFileSync(file,JSON.stringify({type,payload,timestamp:new Date(clock).toISOString()})+'\n');
    log('session_meta',{id:session,creator_user_id:account.userId,creator_account_id:account.accountId});
    const send=(hook_event_name,extra,account)=>handle({...event,hook_event_name,...extra},dir,async()=>account);
    let cumulative=0;
    return {
      async start(left) {
        log('event_msg',{type:'task_started',turn_id:event.turn_id});
        await send('UserPromptSubmit');
        await sample(dir,turnKey(event),async()=>snapshot(left,1000000));
      },
      async progress(total) {
        const usage={total_tokens:total-cumulative}, response_id='response-'+total;
        log('token_usage_record',{thread_id:session,turn_id:event.turn_id,response_id,usage,turn_token_usage:{total_tokens:total}});
        await send('PostModelRequest',{token_usage:usage,response_id,status:'completed'});
        cumulative=total;
      },
      async finish(left) {
        await this.progress(tokens);
        const result=await send('Stop',{},snapshot(left,lifetime));
        assert.match(result.systemMessage,/已同步/);
        this.check();
      },
      replay:()=>send('Stop',{},snapshot(60,2000000)),
      check(ledger) {
        const later=snapshot(60,2000000);
        const rows=history(dir,later);
        assert.equal(rows.length,1);
        assert.equal(rows[0].lifetime,lifetime);
        assert.equal(rows[0].tokens,tokens);
        assert.equal(rows[0].shares.length,1);
        const saved=rows[0].shares[0].share;
        assert.equal(Number.parseFloat(saved).toFixed(6),ratio);
        assert.equal(dashboard(dir,later).rows[0].share,saved);
        if (ledger) {
          // HTTPS can settle before the next desktop frame arrives.
          const old={session:key([session]),turn:key(['same-turn']),state:'active',ts:rows[0].ts-1,tokens};
          const peer={...device(dir),tasks:[old]};
          const view=overview('viewer',ledger,[peer],later);
          const remote=view.devices.find(d=>d.id===peer.id);
          assert.equal(remote.rows[0].share,saved);
          assert.equal(remote.rows[0].lifetime,lifetime);
          assert.equal(view.active,0);
          assert.deepEqual(view.weekly.pending,[]);
          assert.equal(ledger.weekly.shares[id(session)].device,remote.id);
        }
      }
    };
  }
  const A=client(a,'A',lifetimeA,10000,ratioA),B=client(b,'B',lifetimeB,30000,ratioB);
  await A.start(80);
  clock=base+5*60000;
  if (endA===5) await A.finish(79);
  else await A.progress(2000);
  if (startB===5) await B.start(79);
  clock=base+10*60000;
  if (startB===10) await B.start(79);
  if (endB===10) {
    await A.progress(5000);
    await B.finish(76);
  } else if (endA===10) {
    await B.progress(15000);
    await A.finish(76);
  }
  clock=base+15*60000;
  await Promise.all([endA===15 && A.finish(75),endB===15 && B.finish(75)]);
  clock+=60000;
  await Promise.all([A.replay(),B.replay()]);
  const report=await sync(b,account,query);
  assert.equal(report.history.length,2);
  A.check(report);
  B.check(report);
  assert.deepEqual(report.weekly.totals,[{reset,drop:5000000,unassigned:0}]);
  assert.equal(report.weekly.shares[id('A')].units,unitsA);
  assert.equal(report.weekly.shares[id('B')].units,5000000-unitsA);
  if (dual) {
    // Round each interval in its own ledger. Scaling the rounded week is off by one.
    const shortA=endB===10 ? 4545455 : endA===10 ? 4086957 : endA===5 ? 2000000 : 3684211;
    assert.deepEqual(report.fiveHour.totals,[{reset:shortReset,drop:10000000,unassigned:0}]);
    assert.equal(report.fiveHour.shares[id('A')].units,shortA);
    assert.equal(report.fiveHour.shares[id('B')].units,10000000-shortA);
    assert.equal(dashboard(a,account).rows[0].shortPending,undefined);
    assert.equal(dashboard(b,account).rows[0].shortPending,undefined);
  }
});

function complete(dir,s,tokens,end=Date.now()-5000) {
    const start=end-60000,reset=Math.floor(end/1000)+86400;
    save(dir,s,tokens);
    withDb(dir,db=>{
      require('../plugins/ikunuse/src/tasks.cjs').tasks(db);
      db.prepare('UPDATE history SET ts=? WHERE session=?').run(end,key([s]));
      db.prepare(`INSERT INTO tasks(scope,session,turn,owner,started,updated,state,tokens,
        startOwner,startLeft,startReset,sampled,endLeft,endReset)
        SELECT ?,session,turn,owner,?,?,'done',tokens,owner,80,?,?,76,? FROM history WHERE session=?`)
        .run(s,start,end,reset,start,reset,key([s]));
    });
    return reset;
}
test('中断后相同用量重新结算，缺少快照的补采轮次保留重叠区间',async t=>{
  const {a,b}=await setup(t);
  const end=Date.now()-900000;
  complete(a,'first',100,end);
  withDb(a,db=>db.exec("UPDATE tasks SET state='interrupted'"));
  const estimate=async()=> (await sync(a,account,query)).weekly.shares[id('first')];
  assert.equal((await estimate()).units,4000000);
  withDb(a,db=>db.exec("UPDATE tasks SET updated=updated+600000,state='done',endLeft=75"));
  assert.equal((await estimate()).units,5000000);
  complete(b,'partial',50,end+630000);
  withDb(b,db=>db.exec("UPDATE tasks SET state='partial',tokens=30; UPDATE history SET observed=2"));
  await sync(b,account,query);
  assert.equal((await estimate()).partial,true);
  assert.equal((await estimate()).units,0);
});

test('双端周额度补传重算，镜像及再次同步不重复扣减',async t=>{
  const {a,b}=await setup(t);
  const end=Date.now()-5000;
  const reset=complete(a,'outer',100,end);
  await sync(a,account,{weekly:false});
  assert.equal((await sync(a,account,query)).weekly.shares[id('outer')].units,4000000);
  complete(b,'other',300,end);
  complete(b,'outer',100,end);
  const result=await sync(b,account,query);
  const {shares,totals}=result.weekly;
  assert.equal(shares[id('outer')].units,1000000);
  assert.equal(shares[id('outer')].device,device(a).id);
  assert.equal(shares[id('other')].units,3000000);
  assert.deepEqual(totals,[{reset,drop:4000000,unassigned:0}]);
  assert.deepEqual((await sync(a,account,query)).weekly,result.weekly);
  assert.equal((await sync(b,account,query)).accepted,0);
});

test('WSS 两台设备先后完成，先结束方从等待变为双方一致的周额度分摊',async t=>{
  const {a,b}=await setup(t);
  let left,right;
  const ca=createLive(a,v=>left=v),cb=createLive(b,v=>right=v);
  t.after(()=>{ca.close();cb.close();});
  const end=Date.now()-5000;
  const active={session:key(['slow']),turn:key(['same-turn']),ts:end-30000,started:end-60000,state:'active',tokens:100};
  complete(a,'fast',100,end);
  ca.update(account,{rows:[]});
  cb.update(account,{rows:[active]});
  await until(()=>left?.weekly?.pending[0]?.[0]===active.started && left.weekly.shares[id('fast')]);
  await wait(350);
  complete(b,'slow',300,end);
  cb.update(account,{rows:[{...active,state:'done',tokens:300,ts:end}]});
  await until(()=>!left?.weekly?.pending.length && !right?.weekly?.pending.length &&
    left?.weekly?.shares[id('fast')]?.units===1000000 && right?.weekly?.shares[id('slow')]?.units===3000000);
  assert.deepEqual(left.weekly.shares,right.weekly.shares);
});

test('设备 ID 重启后稳定，可改名，两个安装独立',t=>{
  const a=temp(t),b=temp(t);
  assert.notEqual(device(a).id,device(b).id);
  const id=device(a).id;
  assert.equal(device(a,'工作站').id,id);
  assert.equal(device(a).name,'工作站');
  assert.throws(()=>device(a,'invalid\nlabel'));
});

async function until(check) {
  const end=Date.now()+7000;
  while (!check() && Date.now()<end) await wait(40);
  assert.ok(check());
}
test('WSS 双端实时进度与历史分开、镜像去重、拒绝未核验和切换账户',async t=>{
  const {a,b}=await setup(t);
  let av,bv;
  const ca=createLive(a,v=>av=v), cb=createLive(b,v=>bv=v);
  t.after(()=>{ca.close();cb.close();});
  const task={session:key(['s']),turn:key(['t']),tokens:120,used:90,capacity:1000,ts:Date.now(),state:'active',text:'DO_NOT_UPLOAD'};
  const hidden={...task,session:key(['hidden']),state:'pending'};
  const expired={...task,session:key(['expired']),state:'done',ts:Date.now()-retention-5000};
  const view={rows:[task,hidden,expired],week:{left:35}};
  const packet=frame(pairing(a,account).owner,device(a),view);
  assert.ok(!packet.includes(hidden.session) && !packet.includes(task.text) && !packet.includes(expired.session));
  ca.update(account,view);
  cb.update(account,{rows:[task,{...task,turn:key(['b'])}]});
  await until(()=>av?.online===2 && bv?.online===2);
  assert.equal(bv.active,2);
  const remote=()=>bv.devices.find(d=>!d.local);
  assert.equal(remote().left,35);
  assert.equal(remote().tokens,0);
  assert.equal(remote().rows[0].used,90);
  assert.equal(remote().rows[0].share,'1.2%');
  await wait(350);
  save(a,'s',120,'t');
  ca.update(account,{rows:[{...task,state:'interrupted'}]});
  await until(()=>remote().tokens===120);
  assert.equal(remote().rows.length,1);
  assert.equal(remote().rows[0].state,'interrupted');
  let duplicate;
  const extra=createLive(a,v=>duplicate=v);
  t.after(()=>extra.close());
  extra.update(account,view);
  await until(()=>duplicate?.status==='duplicate');
  assert.equal(av.status,'online');
  ca.update({...account,accountId:'other'},view);
  assert.equal(av,null);
  await until(()=>bv.online===1);
  assert.equal(remote().online,false);
  assert.equal(remote().rows[0].state,'synced');
  fs.unlinkSync(clientPath(b));
  cb.update(account,view);
  assert.equal(bv,null);
});

test('断线期间写入的轮次在 WSS 连接恢复后自动补传',async t=>{
  const {a,b,app,port,dir}=await setup(t);
  await new Promise(resolve=>app.close(resolve));
  const next=server(dir).app;
  let view;
  const client=createLive(a,v=>view=v);
  t.after(()=>{client.close();next.close();});
  client.update(account,{rows:[]});
  await until(()=>view?.status==='offline');
  save(a,'offline',318);
  await open(next,port);
  await wait(2100);
  client.update(account,{rows:[]});
  await until(()=>view?.devices?.some(d=>d.tokens===318));
  const report=await sync(b,account,query);
  assert.deepEqual(report.history.map(r=>r.tokens),[318]);
});

test('实时服务拒绝未授权连接和错误的工作区',async t=>{
  const {file,port}=await setup(t);
  const {ca,token}=config(file);
  const WebSocket=require('ws');
  const connect=secret=>new WebSocket('wss://127.0.0.1:'+port+'/v1/live',{ca,headers:{authorization:'Bearer '+secret}});
  const denied=connect('wrong');
  const [error]=await once(denied,'error');
  assert.match(error.message,/403/);
  const bad=connect(token);
  await once(bad,'open');
  bad.send(JSON.stringify({owner:key(['other']),tasks:[]}));
  const [code]=await once(bad,'close');
  assert.equal(code,1008);
});
test('两台独立 Node 客户端通过 HTTPS 并发上报四个会话，交叉查询并校验去重',async t=>{
  const {a,b}=await setup(t);
  const script = "const {sync}=require('./plugins/ikunuse/src/sync.cjs');" +
    "sync(process.argv[1], JSON.parse(process.argv[2]), {manual:true}).then(r=>console.log(r.accepted))";
  save(a,'s1',100);save(a,'s2',200);save(b,'s3',300);save(b,'s4',400);
  const results=await Promise.all([a,b].map(dir=>promisify(execFile)(process.execPath,
    ['--no-warnings','-e',script,dir,JSON.stringify(account)],{cwd:join(__dirname,'..'),windowsHide:true})));
  for (const r of results) assert.equal(r.stdout.trim(),'2');
  const report=await sync(a,account,query);
  assert.equal(report.accepted,0);
  assert.deepEqual(report.devices.map(d=>[d.name,d.tokens,d.sessions,d.turns]),[['家里',700,2,2],['公司',300,2,2]]);
  assert.equal(report.history.length,4);
  const filtered=await sync(b,account,{manual:true,filter:device(a).id.slice(0,8)});
  assert.deepEqual(filtered.history.map(r=>r.tokens).sort(),[100,200]);
  assert.ok(!JSON.stringify(filtered).includes(account.userId));
  await assert.rejects(sync(a,account,{manual:true,filter:'not-an-id'}));
});
test('同一轮镜像仅归首报设备，可信合计可纠正其他设备估算',async t=>{
  const {a,b}=await setup(t);
  save(a,'mirror',180,'turn',{observed:true});
  await sync(a,account);
  save(b,'mirror',120,'turn');
  await Promise.all([sync(b,account),sync(b,account)]);
  save(a,'mirror',500,'turn',{observed:true});
  const result=await sync(a,account,query);
  assert.equal(result.history.length,1);
  assert.equal(result.history[0].device,device(a).id);
  assert.equal(result.history[0].shared,1);
  assert.equal(result.history[0].tokens,120);
  assert.equal(result.devices.reduce((sum,d)=>sum+d.tokens,0),120);
  assert.equal(result.devices[0].estimates,0);
  save(b,'mirror',155,'turn');
  assert.equal((await sync(b,account,query)).history[0].tokens,155);
});
test('服务离线时照常显示轮末统计，服务恢复后补传并跨进程保留',async t=>{
  const {dir,a,b,app,port}=await setup(t);
  await new Promise(resolve=>app.close(resolve));
  const file=join(a,'session.jsonl');
  fs.writeFileSync(file,[
    {type:'session_meta',payload:{id:'chat',creator_user_id:account.userId,creator_account_id:account.accountId}},
    {type:'token_usage_record',payload:{thread_id:'chat',turn_id:'one',model:'local-model-test',turn_token_usage:{total_tokens:127}}},
    {type:'response_item',payload:{text:'PRIVATE_TEXT'}}
  ].map(x=>JSON.stringify(x)).join('\n'));
  const event={session_id:'chat',turn_id:'one',hook_event_name:'Stop',transcript_path:file};
  const output=await handle(event,a,async()=>account);
  assert.match(output.systemMessage,/本轮 127 token.*1.27%.*公司.*同步失败/);
  assert.equal(history(a,account).length,1);
  await open(app,port);
  const online=await handle(event,a,async()=>account);
  assert.match(online.systemMessage,/已同步/);
  assert.ok(fs.readFileSync(join(a,'meter.sqlite')).includes('local-model-test'));
  await new Promise(resolve=>app.close(resolve));
  const restarted=server(dir).app;
  t.after(()=>restarted.close());
  await open(restarted,port);
  const report=await sync(b,account,query);
  assert.deepEqual(report.history.map(r=>r.tokens),[127]);
  const bytes=fs.readFileSync(join(dir,'hub','meter.sqlite'));
  for(const s of ['local-model-test','PRIVATE_TEXT',account.userId,account.accountId,'chat']) assert.ok(!bytes.includes(s));
});
test('账户切换、配对密钥不符及证书不符不会上传用量',async t=>{
  const {a,b,file}=await setup(t);
  const other={...account,accountId:'another'};
  save(a,'secret',700,'turn',{},other);
  assert.equal(pairing(a,other),null);
  assert.equal(await sync(a,other),null);
  await assert.rejects(pair(b,other,file),/不匹配/);
  const cfg=config(file);
  await assert.rejects(sync(a,account,{cfg:{...cfg,token:'0'.repeat(64)}}),/401/);
  await assert.rejects(sync(a,account,{cfg:{...cfg,ca:'invalid'}}));
  assert.equal((await sync(b,account,query)).history.length,0);
  fs.rmSync(clientPath(a));
  assert.equal(await sync(a,account),null);
});
test('已配对时仍拒绝未核验或身份冲突的轮次，兼容字段核验后才同步',async t=>{
  const {a,b}=await setup(t);
  const file=join(a,'session.jsonl');
  const event={session_id:'chat',turn_id:'same',hook_event_name:'Stop',transcript_path:file};
  const header={id:'chat',creatorUserId:account.userId,creatorAccountId:account.accountId};
  const run = async meta=>{
    fs.writeFileSync(file,[
      {type:'session_meta',payload:meta},
      {type:'token_usage_record',payload:{threadId:'chat',turnId:'same',turnTokenUsage:{totalTokens:100}}}
    ].map(e=>JSON.stringify(e)).join('\n'));
    return (await handle(event,a,async()=>account)).systemMessage;
  };
  assert.match(await run({...header,creatorUserId:null}),/会话缺少用户 ID/);
  assert.match(await run({...header,creator_account_id:'other'}),/身份来源冲突/);
  assert.match(await run({...header,creatorAccountId:'other'}),/工作区 ID 不同/);
  assert.equal(history(a,account).length,0);
  assert.equal((await sync(b,account,query)).history.length,0);
  assert.match(await run(header),/占账户累计 1%.*已同步/);
  assert.equal((await sync(b,account,query)).history.length,1);
});
test('超过一批的离线历史支持手动补齐，升级前的表仍可同步且排除过期项',async t=>{
  const {a,b}=await setup(t);
  withDb(a,db=>{
    db.exec('CREATE TABLE history (owner TEXT, session TEXT, turn TEXT, ts INTEGER, tokens INTEGER, lifetime INTEGER, observed INTEGER, PRIMARY KEY(owner,session,turn))');
    const insert=db.prepare('INSERT INTO history VALUES(?,?,?,?,?,?,?)');
    const owner=key([account.userId,account.accountId]);
    for (let i=0;i<201;i++) insert.run(owner,key(['s']),key([i]),Date.now(),1,10000,0);
    insert.run(owner,key(['s']),key(['expired']),Date.now()-retention-5000,999,10000,0);
  });
  assert.equal((await sync(a,account)).more,true);
  const result=await sync(a,account,query);
  assert.equal(result.history.length,100);
  assert.equal(result.devices[0].tokens,201);
  assert.equal(result.devices[0].sessions,1);
  assert.equal((await sync(b,account,query)).devices[0].turns,201);
});
test('超前记录不影响正常上传，校时后可补传',async t=>{
  const {a}=await setup(t);
  save(a,'early',30);
  withDb(a,db=>db.prepare('UPDATE history SET ts=?').run(Date.now()+3600000));
  save(a,'now',90);
  const result=await sync(a,account,query);
  assert.equal(result.future,1);
  assert.equal(result.accepted,1);
  assert.equal(result.more,true);
  assert.equal(result.devices[0].tokens,90);
  withDb(a,db=>db.prepare('UPDATE history SET ts=? WHERE ts>?').run(Date.now(),Date.now()));
  const fixed=await sync(a,account,query);
  assert.equal(fixed.more,false);
  assert.equal(fixed.devices[0].tokens,120);
});
test('服务端过期与成功回执分开',async t=>{
  const {a,file}=await setup(t);
  const cfg=config(file);
  const payload={owner:cfg.owner,device:device(a),query:true,filter:'',
    rows:[{session:key(['old']),turn:key(['turn']),ts:Date.now()-retention-1000,tokens:100,lifetime:500,observed:0}]};
  const response=await new Promise((resolve,reject)=>{
    const req=require('node:https').request({host:cfg.host,port:cfg.port,ca:cfg.ca,path:'/v1/sync',method:'POST',
      headers:{authorization:'Bearer '+cfg.token}},res=>{
      let text='';
      res.on('data',chunk=>text+=chunk);
      res.on('end',()=>resolve(JSON.parse(text)));
    });
    req.on('error',reject);
    req.end(JSON.stringify(payload));
  });
  assert.deepEqual(response.statuses,['expired']);
  assert.equal(response.history.length,0);
});
test('证书生成失败可原地重试，不覆盖已有同步配置',async t=>{
  const dir=temp(t);
  const program="require('./scripts/hub.cjs').initialize(process.argv[1],JSON.parse(process.argv[2]),'127.0.0.1')";
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>k.toLowerCase()!=='path'));
  env.PATH=dir;
  await assert.rejects(promisify(execFile)(process.execPath,['-e',program,dir,JSON.stringify(account)],{
    env,cwd:join(__dirname,'..'),windowsHide:true
  }),/初始化失败/);
  assert.deepEqual(fs.readdirSync(dir),[]);
  const path=initialize(dir,account,localHost);
  assert.ok(fs.existsSync(path));
  assert.throws(()=>initialize(dir,account,localHost),/未覆盖/);
});
