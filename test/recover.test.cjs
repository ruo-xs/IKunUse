'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {handle}=require('../plugins/ikunuse/src/hook.cjs');
const {history,withDb}=require('../plugins/ikunuse/src/meter.cjs');
const {modelHistory}=require('../plugins/ikunuse/src/guard.cjs');
const {recover}=require('../plugins/ikunuse/src/recover.cjs');
const {dashboard}=require('../plugins/ikunuse/src/dashboard.cjs');
const {historyShare}=require('../plugins/ikunuse/src/report.cjs');
const {overview,features}=require('../plugins/ikunuse/src/features.cjs');
const account={userId:'test-user-id',accountId:'test-workspace',lifetime:99999};
const other={...account,accountId:'another'};
const sid='private-session', rid='private-response';
const usage={input_tokens:80,output_tokens:20,reasoning_output_tokens:10,cached_input_tokens:20,cache_write_input_tokens:5,total_tokens:100};
const event={session_id:sid,thread_id:sid,turn_id:'t',model:'gpt-5.4',request_id:'q',attempt_number:1};
const post={...event,hook_event_name:'PostModelRequest',response_id:rid,token_usage:usage,status:'completed'};
const ts=Date.now()-3600000;
const entry=(type,payload,time=ts)=>({type,payload,timestamp:new Date(time).toISOString()});
const meta=(id=sid,extra={})=>entry('session_meta',{id,creator_user_id:account.userId,creator_account_id:account.accountId,
  model_provider:'openai',base_instructions:'DO_NOT_KEEP',...extra});
const record=(extra={})=>entry('token_usage_record',{thread_id:sid,turn_id:'t',model:event.model,response_id:rid,usage,turn_token_usage:usage,...extra});
const ctx=entry('turn_context',{turn_id:'t',model:event.model,effort:'high'});
const start=entry('event_msg',{type:'task_started',turn_id:'t',model_context_window:16000});
const end=entry('event_msg',{type:'task_complete',turn_id:'t'},ts+20);
function setup(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'ikun-recovery-'));
  const dir=path.join(home,'ikunuse');
  fs.mkdirSync(dir);
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  function log(rows,id=sid,base='sessions'){
    const parent=path.join(home,base);
    fs.mkdirSync(parent,{recursive:true});
    const file=path.join(parent,'rollout-'+id+'.jsonl');
    fs.writeFileSync(file,rows.map(r=>JSON.stringify(r)).join('\n')+'\n{"partial":');
    return file;
  }
  const samples=()=>features(dir,db=>db.prepare('SELECT * FROM samples').all());
  const settings=days=>fs.writeFileSync(path.join(dir,'storage.json'),JSON.stringify({retentionDays:days}));
  return {dir,log,samples,settings};
}

test('请求立即持久化，补采恢复原时间和模型，重复与归档回放不再计数',async t=>{
  const {dir,log,samples}=setup(t);
  await handle({...event,hook_event_name:'PreModelRequest'},dir);
  await handle(post,dir);
  await handle(post,dir);
  assert.equal(samples().length,1);
  assert.equal(samples()[0].owner,null);
  assert.ok(samples()[0].duration_ms>=0);
  assert.equal(overview(dir,account).pending[0].n,1);
  const rows=[meta(),start,ctx,record(),record(),end];
  log(rows);
  assert.equal((await recover(dir,account)).history,1);
  assert.equal((await recover(dir,account)).unchanged,1);
  log(rows,sid,'archived_sessions');
  assert.equal((await recover(dir,account,{force:true})).history,0);
  assert.equal(samples().length,1);
  const saved=history(dir,account);
  assert.equal(saved.length,1);
  assert.equal(saved[0].ts,ts+20);
  assert.equal(saved[0].lifetime,null);
  assert.equal(saved[0].tokens,100);
  assert.equal(modelHistory(dir,account)[0].model,event.model);
  const {pending,rows:summary}=overview(dir,account);
  assert.equal(pending.length,0);
  assert.equal(summary[0].n,1);
  assert.equal(summary[0].reasoning_pct,50);
  assert.equal(summary[0].cached_pct,25);
  assert.equal(summary[0].output_pct,25);
  assert.equal(summary[0].writes,5);
  assert.equal(samples()[0].window,16000);
  assert.equal(samples()[0].effort,'high');
  await handle({...post,status:'failed'},dir);
  assert.equal(samples()[0].status,'completed');
  assert.equal(overview(dir,account).pending.length,0);
  for(const f of ['features.sqlite','meter.sqlite']){
    const bytes=fs.readFileSync(path.join(dir,f));
    for(const text of ['DO_NOT_KEEP',sid,rid,account.userId,account.accountId])assert.ok(!bytes.includes(text));
  }
});

test('身份不符只存本地待核验，换账号不能直接认领，原始日志核验后方可恢复',async t=>{
  const {dir,log}=setup(t);
  const file=log([meta(),start,ctx,record(),end]);
  await handle(post,dir);
  await handle({...event,hook_event_name:'Stop',transcript_path:file},dir,async()=>other);
  assert.equal(overview(dir,other).pending[0].reason,'待核验');
  assert.equal(dashboard(dir,account).rows[0].state,'pending');
  assert.equal((await recover(dir,other)).skipped,1);
  assert.deepEqual(history(dir,other),[]);
  assert.deepEqual(overview(dir,other).rows,[]);
  assert.deepEqual(history(dir,account),[]);
  await assert.rejects(recover(dir,{}),{code:'NO_OWNER'});
  await recover(dir,account);
  assert.equal(history(dir,account).length,1);
  assert.equal(dashboard(dir,account).rows[0].state,'done');
  assert.equal(dashboard(dir,account).rows[0].tokens,100);
  assert.deepEqual(dashboard(dir,other).rows,[]);
  assert.equal(overview(dir,account).pending.length,0);
  assert.deepEqual(overview(dir,other).rows,[]);
});

test('双设备独立，同响应不同轮次不串账，子代理和外部线程不叠加主账',async t=>{
  const a=setup(t),b=setup(t);
  a.log([meta(),record(),record({thread_id:'foreign',response_id:'x'}),end,
    record({turn_id:'next'}),entry('event_msg',{type:'turn_aborted',turn_id:'next'})]);
  a.log([meta('child',{source:{subagent:{}}}),record(),record({thread_id:'child',session_id:sid,response_id:'childresp'}),end],'child');
  b.log([meta(),record(),end]);
  await Promise.all([recover(a.dir,account),recover(b.dir,account)]);
  assert.equal(history(a.dir,account).length,2);
  assert.equal(history(b.dir,account).length,1);
  assert.equal(a.samples().length,3);
  assert.equal(a.samples().filter(s=>s.child).length,1);
  assert.notEqual(a.samples()[0].scope,b.samples()[0].scope);
});

test('同轮号但另一个会话的结束事件不结算本机主线程',async t=>{
  const {dir,log}=setup(t);
  const now=Date.now()-1000;
  log([meta(),entry('token_usage_record',record().payload,now),
    entry('event_msg',{type:'task_complete',turn_id:'t',session_id:'other'},now+1),
    entry('event_msg',{type:'turn_aborted',turn_id:'t',sessionId:'other'},now+2)]);
  assert.equal((await recover(dir,account)).incomplete,1);
  assert.deepEqual(history(dir,account),[]);
});

test('外部线程的匿名结束事件不能提前结算主线程，明确回到主线程后恢复结算',async t=>{
  const {dir,log}=setup(t);
  const now=Date.now()-1000;
  const rows=[meta(),entry('token_usage_record',record().payload,now),meta('other',{creator_user_id:'other'}),
    entry('event_msg',{type:'task_complete',turn_id:'t'},now+1)];
  log(rows);
  assert.equal((await recover(dir,account)).incomplete,1);
  assert.deepEqual(history(dir,account),[]);
  log([...rows,entry('event_msg',{type:'task_complete',thread_id:sid,turn_id:'t'},now+2)]);
  assert.equal((await recover(dir,account)).history,1);
  assert.equal(history(dir,account)[0].ts,now+2);
});

test('保存轮末原样百分比，补采修正合计后仍能区分原值，按账户隔离并随历史清理',async t=>{
  const {dir,log,settings}=setup(t);
  const file=log([meta(),record({turn_token_usage:{total_tokens:7627}}),end]);
  const logged={...account,lifetime:100000000};
  const result=await handle({...event,hook_event_name:'Stop',transcript_path:file},dir,async()=>logged);
  const original=history(dir,account)[0];
  assert.equal(original.shares[0].share,'0.007627%');
  assert.equal(historyShare(original),'占账户累计 0.007627%');
  assert.ok(result.systemMessage.includes(historyShare(original)));
  assert.deepEqual(history(dir,other),[]);
  log([meta(),record({turn_token_usage:{total_tokens:8100}}),end]);
  await recover(dir,account,{force:true});
  const corrected=history(dir,account)[0];
  assert.equal(corrected.tokens,8100);
  assert.equal(corrected.lifetime,null);
  assert.equal(historyShare(corrected),'原轮末占账户累计 0.007627%（按 7,627 token）');
  settings(1);
  withDb(dir,db=>db.exec('UPDATE history SET ts=1'));
  assert.deepEqual(history(dir,account),[]);
  assert.equal(withDb(dir,db=>db.prepare('SELECT count(*) n FROM account_shares').get().n),0);
});

test('旧版有累计值的轮次可恢复占比，缺分母的轮次不套用今天的累计值',async t=>{
  const {dir,log}=setup(t);
  const {key,ownerKey,ensureHistory}=require('../plugins/ikunuse/src/meter.cjs');
  withDb(dir,db=>{
    ensureHistory(db);
    db.prepare('INSERT INTO history VALUES(?,?,?,?,?,?,?)').run(ownerKey(account),key([sid]),key(['t']),ts,100,10000,0);
  });
  log([meta(),record(),end,record({turn_id:'next'}),entry('event_msg',{type:'task_complete',turn_id:'next'},ts+50)]);
  await recover(dir,account);
  const [late,early]=history(dir,account);
  assert.equal(early.shares[0].share,'1%');
  assert.equal(historyShare(early),'占账户累计 1%');
  assert.deepEqual(late.shares,[]);
  assert.equal(historyShare(late),'占账户累计 未记录');
});

test('补采不覆盖已核验分母、模型或不完整日志以外的用量',async t=>{
  const {dir,log}=setup(t);
  const file=log([meta(),start,ctx,record(),end]);
  await handle({...event,hook_event_name:'Stop',transcript_path:file},dir,async()=>account);
  const saved=history(dir,account),models=modelHistory(dir,account);
  await recover(dir,account);
  assert.deepEqual(history(dir,account),saved);
  assert.deepEqual(modelHistory(dir,account),models);
  assert.equal(saved[0].lifetime,99999);
  log([meta(),record(),meta(sid,{creatorAccountId:'spoof'}),end]);
  assert.equal((await recover(dir,account)).skipped,1);
});

test('旧的异常退出保留已知部分，正在运行的轮次等待结算，缺失指标不编造',async t=>{
  const {dir,log,samples}=setup(t);
  const now=entry('token_usage_record',{thread_id:sid,turn_id:'live',response_id:'two',usage,turn_token_usage:usage,model:event.model},Date.now());
  log([meta(),record({usage:{total_tokens:100}}),now]);
  assert.equal((await recover(dir,account)).incomplete,1);
  assert.equal(history(dir,account).length,1);
  assert.equal(history(dir,account)[0].observed,2);
  assert.equal(samples()[0].reasoning,null);
  assert.equal(samples()[0].duration_ms,null);
  const extra=record({model:'gpt-5.4-mini',response_id:'last',turn_token_usage:{total_tokens:200}});
  log([meta(),record(),extra,end,now,entry('event_msg',{type:'task_complete',turn_id:'live'},Date.now())]);
  await recover(dir,account);
  assert.ok(history(dir,account).every(r=>r.observed===0));
  assert.equal(history(dir,account).length,2);
  assert.ok(modelHistory(dir,account).some(m=>m.model==='gpt-5.4-mini' && m.summary.includes('实际模型 gpt-5.4-mini')));
  assert.ok(modelHistory(dir,account).every(m=>!/切换|降级|模型一致/.test(m.summary)));
});

test('长期保留和历史全量查看，可缩短保留周期，错误配置不误删',async t=>{
  const {dir,settings,log,samples}=setup(t);
  const old=Date.now()-120*86400000;
  const rows=[meta()];
  for(let i=0;i<23;i++)rows.push(entry('token_usage_record',{...record().payload,turn_id:String(i)},old),entry('event_msg',{type:'task_complete',turn_id:String(i)},old+1));
  log(rows);
  settings(0);
  await recover(dir,account);
  assert.equal(history(dir,account).length,20);
  assert.equal(history(dir,account,null,-1).length,23);
  assert.equal(modelHistory(dir,account,-1).length,23);
  assert.equal(samples().length,23);
  settings(-1);
  assert.equal(history(dir,account,null,-1).length,23);
  settings(7);
  await recover(dir,account,{force:true});
  assert.equal(history(dir,account).length,0);
  assert.equal(samples().length,0);
  settings(0);
  assert.equal((await recover(dir,account)).history,23);
  assert.equal(samples().length,23);
});

test('缺少响应标识时不把实时和补采的两路样本叠加',async t=>{
  const {dir,log,samples}=setup(t);
  await handle({...post,response_id:null},dir);
  log([meta(),record({response_id:null}),end]);
  await recover(dir,account);
  assert.equal(samples().length,1);
  assert.equal(history(dir,account)[0].tokens,100);
  assert.equal(overview(dir,account).rows[0].n,1);
  assert.deepEqual(overview(dir,account).pending,[]);
});

test('同轮匿名请求不阻止稳定响应的窗口和推理强度回填',async t=>{
  const {dir,log,samples}=setup(t);
  await handle({...post,response_id:null},dir);
  await handle({...post,request_id:'q2'},dir);
  log([meta(),start,ctx,record({response_id:null}),record({turn_token_usage:{total_tokens:200}}),end]);
  await recover(dir,account);
  assert.equal(samples().length,2);
  assert.equal(samples().find(r=>r.window===16000).effort,'high');
  assert.equal(overview(dir,account).rows[0].n,2);
});

test('较早的响应重放不回退累计用量，迟到失败状态不覆盖完成样本',async t=>{
  const {dir,log,samples}=setup(t);
  await handle(post,dir);
  await handle({...post,status:'failed'},dir);
  log([meta(),record(),record({response_id:'r2',turn_token_usage:{total_tokens:200}}),record(),end]);
  await recover(dir,account);
  assert.equal(history(dir,account)[0].tokens,200);
  assert.equal(samples().length,2);
  assert.equal(overview(dir,account).rows[0].n,2);
});

test('写入被短时占用时重试，错误日志只含阶段与原因',async t=>{
  const {dir,samples}=setup(t);
  const {DatabaseSync}=require('node:sqlite');
  const run=DatabaseSync.prototype.exec;
  let busy=0;
  DatabaseSync.prototype.exec=function(sql) {
    if (sql==='BEGIN IMMEDIATE' && !busy++) throw Object.assign(new Error('PRIVATE'),{code:'ERR_SQLITE_ERROR',errcode:5});
    return run.call(this,sql);
  };
  try { await handle(post,dir); } finally { DatabaseSync.prototype.exec=run; }
  assert.equal(samples().length,1);
  const text=fs.readFileSync(path.join(dir,'errors.log'),'utf8');
  assert.match(text,/capture ERR_SQLITE_ERROR\/5/);
  assert.ok(!text.includes('PRIVATE'));
});

test('写入失败记录脱敏错误，修复后重跑可以恢复，失败不阻塞回答',async t=>{
  const {dir,log,samples}=setup(t);
  const target=path.join(dir,'features.sqlite');
  fs.mkdirSync(target);
  const file=log([meta(),record(),end]);
  await handle(post,dir);
  const {systemMessage}=await handle({...event,hook_event_name:'Stop',transcript_path:file},dir,async()=>account);
  assert.match(systemMessage,/特征写入失败/);
  const logText=fs.readFileSync(path.join(dir,'errors.log'),'utf8');
  assert.match(logText,/capture ERR_SQLITE_ERROR/);
  assert.ok(!logText.includes(sid) && !logText.includes(dir));
  fs.rmdirSync(target);
  await recover(dir,account);
  assert.equal(samples().length,1);
});

test('缺失账户不把未核验轮次并入同步历史',async t=>{
  const {dir}=setup(t);
  await handle(post,dir);
  await handle({...event,hook_event_name:'Interrupt'},dir,async()=>({}));
  assert.deepEqual(history(dir,account),[]);
  assert.equal(overview(dir,account).pending[0].n,1);
  assert.equal(withDb(dir,db=>db.prepare('SELECT count(*) n FROM attempts WHERE turn IS NOT NULL').get().n),1);
  assert.equal(overview(dir,account).rows.length,0);
});
