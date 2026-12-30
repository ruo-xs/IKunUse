'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {handle}=require('../plugins/ikunuse/src/hook.cjs');
const {sample,quota}=require('../plugins/ikunuse/src/tasks.cjs');
const {dashboard,refreshAccount}=require('../plugins/ikunuse/src/dashboard.cjs');
const {history,turnKey,key}=require('../plugins/ikunuse/src/meter.cjs');
const {recover,setupFollow}=require('../plugins/ikunuse/src/recover.cjs');
test('会话名按本机已核验的完整摘要匹配，改名、重名、残行和索引丢失不改变记账',t=>{
  const {sessionNames,indexStamp,historyNames}=require('../plugins/ikunuse/src/session-names.cjs');
  const {home,dir}=fixture(t);
  const file=path.join(home,'session_index.jsonl');
  for (const id of ['a','b','c']) history(dir,account(),{event:{session_id:id,turn_id:'t'},meter:{tokens:10}});
  const rows=dashboard(dir,account()).rows;
  const [a,b,c]=['a','b','c'].map(id=>key([id]));
  const line=(id,thread_name)=>JSON.stringify({id,thread_name});
  assert.deepEqual(sessionNames(dir,rows),{});
  fs.writeFileSync(file,['\ufeff'+line('a','第一版'),'{bad',line('other','不可见的标题'),
    line('b','  日报\n汇总  '),line('c','日报 汇总'),line('a','改名 & 复核'),'{'].join('\n'));
  const before=indexStamp(dir);
  const names=sessionNames(dir,rows);
  assert.equal(names[a],'改名 & 复核');
  assert.deepEqual([names[b],names[c]].sort(),['1 · 日报 汇总','2 · 日报 汇总']);
  assert.deepEqual(sessionNames(dir,[...rows].reverse()),names);
  assert.deepEqual(historyNames(dir,account()),names);
  assert.deepEqual(historyNames(dir,{...account(),accountId:'elsewhere'}),{});
  assert.equal(Object.keys(names).length,3);
  assert.deepEqual(sessionNames(dir,dashboard(dir,{...account(),userId:'different'}).rows),{});
  fs.appendFileSync(file,'\n'+line('a','')+'\n'+line('c','新标题'));
  assert.notEqual(indexStamp(dir),before);
  assert.deepEqual(sessionNames(dir,rows),{[b]:'日报 汇总',[c]:'新标题'});
  assert.deepEqual(dashboard(dir,account()).rows,rows);
  const prefix='{"id":"a","thread_name":"1 · ';
  fs.writeFileSync(file,'x'.repeat(256*1024-2-Buffer.byteLength(prefix))+'\n'+prefix+'日报"}\n'+line('b','日报')+'\n'+line('c','日报'));
  const unique=sessionNames(dir,rows);
  assert.equal(unique[a],'1 · 日报');
  assert.deepEqual([unique[b],unique[c]].sort(),['2 · 日报','3 · 日报']);
  fs.unlinkSync(file);
  assert.deepEqual(sessionNames(dir,rows),{});
});
test('首次自动跟随只使用匹配的本地市场，已有偏好不再触发，失败可重试',t=>{
  const {home,dir}=fixture(t);
  const old={LOCALAPPDATA:process.env.LOCALAPPDATA,PATH:process.env.PATH};
  t.after(()=>{for (const [k,v] of Object.entries(old)) if(v==null) delete process.env[k]; else process.env[k]=v});
  process.env.LOCALAPPDATA=home;
  process.env.PATH='.'+path.delimiter+home;
  const root=path.join(home,'local install');
  const src=path.join(root,'plugins','ikunuse','src');
  fs.cpSync(path.resolve(__dirname,'../plugins/ikunuse/src'),src,{recursive:true});
  const calls=[];
  const exec=(file,args,opts)=>{
    calls.push([file,args,opts.cwd]);
    return JSON.stringify({marketplaces:[{name:'ikun-local',root}]});
  };
  const run=()=>setupFollow(dir,exec,()=>['cli']);
  run();
  assert.match(fs.readFileSync(path.join(dir,'errors.log'),'utf8'),/desktop-setup NO_PYTHON/);
  for (const bin of ['python.exe','pythonw.exe']) fs.writeFileSync(path.join(home,bin),'');
  run();
  assert.deepEqual(calls.at(-1),[path.join(home,'python.exe'),['-B',path.join(src,'windows_follow.py'),'--default'],src]);
  fs.appendFileSync(path.join(src,'desktop.py'),'# changed');
  run();
  assert.match(fs.readFileSync(path.join(dir,'errors.log'),'utf8'),/desktop-setup SOURCE_MISMATCH/);
  assert.equal(calls.length,4);
  fs.mkdirSync(path.join(home,'IKunUse'),{recursive:true});
  for (const choice of ['on','off']) {
    fs.writeFileSync(path.join(home,'IKunUse','follow-choice'),choice);
    run();
  }
  assert.equal(calls.length,4);
});
const reset=Math.floor(Date.now()/1000)+86400;
function account(used=40,expires=reset) {
  return {userId:'private-user',accountId:'workspace',lifetime:100000,limits:{
    primary:{windowDurationMins:300,usedPercent:15,resetsAt:reset},
    secondary:{window_minutes:10080,used_percent:used,resets_at:expires}}};
}
function fixture(t,session='private-session',home=fs.mkdtempSync(path.join(os.tmpdir(),'ikun-ui-'))) {
  const dir=path.join(home,'ikunuse');
  fs.mkdirSync(path.join(home,'sessions'),{recursive:true});
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const file=path.join(home,'sessions',session+'.jsonl');
  const event={session_id:session,turn_id:'private-turn',transcript_path:file};
  function log(type,payload) {
    fs.appendFileSync(file,JSON.stringify({type,payload,timestamp:new Date().toISOString()})+'\n');
  }
  log('session_meta',{id:session,creator_user_id:account().userId,creator_account_id:account().accountId});
  log('event_msg',{type:'task_started',turn_id:event.turn_id,model_context_window:10000});
  const send=(name,extra={},cli=account(),launch)=>handle({...event,hook_event_name:name,model:'hidden-model',...extra},dir,async()=>cli,launch);
  const post=(id,n)=>send('PostModelRequest',{status:'completed',response_id:id,token_usage:{total_tokens:n}});
  const start=async()=>{await send('UserPromptSubmit');await sample(dir,turnKey(event),async()=>account())};
  const rows=(cli=account())=>dashboard(dir,cli).rows;
  return {event,dir,home,log,send,post,start,rows};
}

test('周窗口按时长识别，缺失与异常额度不显示为零',()=>{
  assert.deepEqual(quota(account().limits),{left:60,reset});
  assert.equal(quota(account().limits,300).left,85);
  assert.equal(quota({primary:account(100).limits.secondary}).left,0);
  for (const used of [-1,110,NaN,null]) assert.equal(quota(account(used).limits),null);
  assert.equal(quota({primary:{usedPercent:10}}),null);
});
test('桌面刷新区分连接超时、未登录、身份冲突及缺字段，临时失败只重试一次',async t=>{
  const {dir,rows}=fixture(t);
  let n=0;
  const recovered=await refreshAccount(dir,async()=>++n===1 ? {error:'账户查询超时'} : account());
  assert.equal(n,2);
  assert.ok(recovered.userId);
  n=0;
  const timeout=await refreshAccount(dir,async()=>{n++;return {error:'账户查询超时'}});
  assert.equal(n,2);
  assert.match(dashboard(dir,timeout).error,/超时/);
  assert.deepEqual(rows(timeout),[]);
  for(const [a,label] of [[{...account(),mismatch:true},/冲突/],
    [{error:'请使用 ChatGPT 账号登录 Codex'},/登录/],[{userId:'private-user'},/工作区/]]) {
    n=0;
    const failed=await refreshAccount(dir,async()=>{n++;return a});
    assert.equal(n,1);
    assert.match(dashboard(dir,failed).error,label);
    assert.deepEqual(rows(failed),[]);
  }
  assert.doesNotMatch(fs.readFileSync(path.join(dir,'errors.log'),'utf8'),/private-user|workspace|private-session/);
});
test('长时间没有结束事件时标为未结算，区别于身份核验失败',async t=>{
  const a=fixture(t);
  await a.start();
  require('../plugins/ikunuse/src/meter.cjs').withDb(a.dir,db=>db.exec('UPDATE tasks SET updated=updated-1900000'));
  assert.equal(a.rows()[0].state,'unfinished');
  assert.equal(history(a.dir,account()).length,0);
});
test('同轮中断后继续运行，较早的历史不能替代未结算或待核验的新进度',async t=>{
  const a=fixture(t);
  await a.start();
  await a.post('one',100);
  await a.send('Interrupt');
  await a.post('two',70);
  const {withDb}=require('../plugins/ikunuse/src/meter.cjs');
  withDb(a.dir,db=>db.exec('UPDATE history SET ts=ts-3600000; UPDATE tasks SET updated=updated-1900000; UPDATE attempts SET ts=ts-1900000'));
  assert.equal(a.rows()[0].state,'unfinished');
  assert.equal(a.rows()[0].tokens,170);
  await a.send('Stop',{}, {});
  assert.equal(a.rows()[0].state,'pending');
  assert.equal(a.rows()[0].tokens,170);
  assert.equal(a.rows()[0].share,undefined);
});
test('启动只采样一次，进度按响应去重，结束按宿主合计，重复停止不改额度差',async t=>{
  const {send,post,rows,dir,event,log}=fixture(t);
  let launched=0;
  for(const name of ['UserPromptSubmit','PreModelRequest']) await send(name,{},account(),()=>launched++);
  assert.equal(launched,1);
  await sample(dir,turnKey(event),async()=>account());
  await post('r',120);await post('r',120);await post('s',180);
  const [active]=rows();
  assert.equal(active.tokens,300);
  assert.equal(active.used,180);
  assert.equal(active.capacity,10000);
  assert.equal(active.share,'0.3%');
  assert.equal(active.opening,60);
  assert.equal(active.state,'active');
  log('token_usage_record',{thread_id:event.session_id,turn_id:event.turn_id,usage:{total_tokens:190},turn_token_usage:{total_tokens:310}});
  await send('Stop',{},account(42));
  const [done]=rows();
  assert.equal(done.share,'0.31%');
  assert.equal(done.delta,2);
  assert.equal(dashboard(dir,account(42)).weekly.shares[done.session+done.turn].units,2000000);
  assert.equal(done.state,'done');
  assert.equal(done.used,190);
  await send('Stop',{},account(50));
  assert.deepEqual(rows(),[done]);
  assert.equal(history(dir,account()).length,1);
  assert.doesNotMatch(JSON.stringify(rows()),/hidden-model|private-user|private-turn|private-session/);
});
test('中断后新请求恢复实时更新，迟到快照、跨周和不同用户不算差额',async t=>{
  const a=fixture(t);
  await a.start();await a.post('r',100);
  await a.send('Interrupt',{},account(43));
  assert.equal(a.rows()[0].state,'interrupted');
  await a.send('PreModelRequest',{request_id:'next'});
  await a.post('new',70);
  const [active]=a.rows();
  assert.equal(active.state,'active');
  assert.equal(active.tokens,170);
  assert.equal(active.closing,null);
  await a.send('Stop',{},account(45,reset+604800));
  assert.equal(a.rows()[0].delta,undefined);
  const b=fixture(t);
  await b.send('UserPromptSubmit');
  await b.post('r',600);
  await sample(b.dir,turnKey(b.event),async()=>account());
  await b.send('Stop',{},account(50));
  assert.equal(b.rows()[0].opening,null);
  for (const other of [{...account(),userId:'other'},{...account(),accountId:'other'},{}, {...account(),mismatch:true}])
    assert.deepEqual(b.rows(other),[]);
});
test('多设备同轮互不干扰，多会话分别展示，子线程不计入主账',async t=>{
  const a=fixture(t),b=fixture(t),c=fixture(t,'other-session',a.home);
  for(const [i,app] of [a,b,c].entries()){
    await app.start();await app.post('same',i+1);
    await app.send('PostModelRequest',{agent_id:'side',response_id:'agent',status:'completed',token_usage:{total_tokens:999}});
    await app.send('Stop');
  }
  assert.deepEqual(a.rows().map(r=>r.tokens).sort(),[1,3]);
  assert.deepEqual(b.rows().map(r=>r.tokens),[2]);
  assert.equal(new Set(a.rows().map(r=>r.session)).size,2);
});
test('请求已返回但日志仍滞后时显示最新消耗，旧补采不回退进度',async t=>{
  const a=fixture(t);
  await a.start();
  a.log('token_usage_record',{thread_id:a.event.session_id,turn_id:a.event.turn_id,response_id:'one',
    usage:{total_tokens:100},turn_token_usage:{total_tokens:100}});
  await a.post('one',100);
  await a.post('two',200);
  await a.post('two',200);
  assert.equal(a.rows()[0].tokens,300);
  assert.equal(a.rows()[0].used,200);
  await recover(a.dir,account(),{force:true});
  assert.equal(a.rows()[0].tokens,300);
  await a.send('Stop');
  assert.equal(a.rows()[0].tokens,300);
  assert.equal(a.rows()[0].observed,1);
  assert.equal(history(a.dir,account())[0].tokens,300);
});
test('宿主累计已包含日志缺失的早期请求，不重复补入或回退上下文',async t=>{
  const a=fixture(t);
  await a.start();
  await a.post('one',100);
  a.log('token_usage_record',{thread_id:a.event.session_id,turn_id:a.event.turn_id,
    response_id:'two',usage:{total_tokens:200},turn_token_usage:{total_tokens:300}});
  await a.post('two',200);
  await a.send('Stop');
  const [done]=a.rows();
  assert.equal(done.tokens,300);
  assert.equal(done.used,200);
  assert.equal(done.share,'0.3%');
  assert.equal(history(a.dir,account())[0].tokens,300);
});
test('日志中出现同一轮中断后的新消耗时，恢复最新状态，不复用旧结束额度',async t=>{
  const a=fixture(t);
  const request=(n,id)=>a.log('token_usage_record',{thread_id:a.event.session_id,turn_id:a.event.turn_id,
    response_id:id,usage:{total_tokens:n},turn_token_usage:{total_tokens:n}});
  await a.start();
  request(100,'one');
  a.log('event_msg',{type:'turn_aborted',turn_id:a.event.turn_id});
  await a.send('Interrupt',{},account(41));
  request(300,'two');
  a.log('event_msg',{type:'task_complete',turn_id:a.event.turn_id});
  await recover(a.dir,account(),{force:true});
  const [done]=a.rows();
  assert.equal(done.tokens,300);
  assert.equal(done.state,'done');
  assert.equal(done.closing,null);
});
test('仅有开始和中断的任务也能补采留档，不虚构消耗，不生成账户历史',async t=>{
  const a=fixture(t);
  a.log('event_msg',{type:'turn_aborted',turn_id:a.event.turn_id});
  await recover(a.dir,account());
  const [r]=a.rows();
  assert.equal(r.state,'interrupted');
  assert.equal(r.tokens,null);
  assert.equal(r.opening,null);
  assert.equal(history(a.dir,account()).length,0);
});
