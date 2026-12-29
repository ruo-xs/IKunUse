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
const { history, withDb, key, retention } = require('../plugins/ikunuse/src/meter.cjs');
const { handle } = require('../plugins/ikunuse/src/hook.cjs');
const { initialize, server } = require('../scripts/hub.cjs');
const { createLive,frame } = require('../plugins/ikunuse/src/live.cjs');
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
