'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {handle}=require('../plugins/ikunuse/src/hook.cjs');
const {transcript,history,key,ownerKey,withDb,attempts}=require('../plugins/ikunuse/src/meter.cjs');
const {dashboard}=require('../plugins/ikunuse/src/dashboard.cjs');
const {recover}=require('../plugins/ikunuse/src/recover.cjs');
const {features}=require('../plugins/ikunuse/src/features.cjs');

const account={userId:'test-user',accountId:'team',lifetime:100000};
const header={id:'session',creator_user_id:account.userId,creator_account_id:account.accountId};
function fixture(t,meta=header) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'ikunuse-context-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const dir=path.join(home,'ikunuse'), file=path.join(home,'sessions','session.jsonl');
  fs.mkdirSync(path.dirname(file));
  const event={session_id:'session',turn_id:'t',transcript_path:file};
  let time=Date.now()-2000;
  const log=(type,payload,ts=++time)=>
    fs.appendFileSync(file,JSON.stringify({type,payload,timestamp:new Date(ts).toISOString()})+'\n');
  const msg=(type,extra={})=>log('event_msg',{type,turn_id:'t',...extra});
  const start=()=>msg('task_started',{model_context_window:8000,model:'m1'});
  const request=(extra={})=>log('token_usage_record',{thread_id:'session',turn_id:'t',response_id:'r',
    model:'m1',usage:{total_tokens:7000},turn_token_usage:{total_tokens:7000},...extra});
  const send=(hook_event_name,extra={})=>handle({...event,hook_event_name,...extra},dir,async()=>account);
  const post=(response_id='r',tokens=7000)=>send('PostModelRequest',{response_id,status:'completed',token_usage:{total_tokens:tokens}});
  const db=action=>withDb(dir,action);
  const row=(id='t')=>db(d=>d.prepare(`SELECT t.*,m.revision,s.revision shortRevision,s.data evidence
    FROM tasks t JOIN task_meta m USING(scope) LEFT JOIN task_short s USING(scope) WHERE t.turn=?`).get(key([id])));
  const context=()=>{const r=row();return [r.used,r.capacity];};
  const scan=async(force=false,owner=account)=>{
    const r=await recover(dir,owner,{force});
    assert.equal(r.errors,0);
    return r;
  };
  const legacy=v=>features(dir,(d,scope,installation)=>{
    const stat=fs.statSync(file);
    d.prepare('INSERT INTO imports VALUES(?,?,?,90)').run(key(['tasks-v'+v,installation,ownerKey(account),file]),stat.size,stat.mtimeMs);
  });
  log('session_meta',meta);
  return {dir,file,event,log,msg,start,request,send,post,db,row,context,scan,legacy};
}

for (const [label,invalidate,capacity,tokens=7000] of [
  ['compacted',f=>f.log('compacted',{}),8000],
  ['context_compacted',f=>f.msg('context_compacted'),8000],
  ['新上限',f=>f.log('turn_context',{turnId:'t',modelContextWindow:16000}),16000],
  ['换模型',f=>f.log('turn_context',{turnId:'t',model:'m2'}),null],
  ['同轮下一段',f=>{f.msg('turn_aborted');f.msg('task_started');},null,null]
]) test('上下文失效持久化与重复响应隔离 · '+label,async t=>{
  const f=fixture(t);
  f.start();f.request();await f.post();
  assert.deepEqual(f.context(),[7000,8000]);
  invalidate(f);f.request();
  await f.post();
  assert.deepEqual(f.context(),[null,capacity]);
  f.msg('task_complete');await f.send('Stop');
  assert.deepEqual(f.context(),[null,capacity]);
  // A replay in a new segment supplies neither context nor a new terminal count.
  assert.equal(f.row().tokens,tokens);
  await f.scan(true);
  assert.equal(f.row().tokens,tokens);
  assert.deepEqual(f.context(),[null,capacity]);
});

test('补采修正旧终态，压缩、快照与截断回放均不改变基础和 5 小时修订',async t=>{
  const f=fixture(t);
  f.start();f.request();
  f.msg('token_count',{rate_limits:{primary:{window_minutes:300,used_percent:5,resets_at:Math.floor(Date.now()/1000)+3600}}});
  f.msg('task_complete');await f.scan();
  const before=f.row();
  assert.ok(before.shortRevision);
  f.log('compacted',{});f.request();
  await f.scan();
  assert.deepEqual({...f.row()},{...before,used:null});
  const old=fs.readFileSync(f.file);
  f.msg('token_count',{info:{modelContextWindow:16000,lastTokenUsage:{totalTokens:500}}});
  await f.scan();
  assert.deepEqual({...f.row()},{...before,capacity:16000,used:500});
  fs.writeFileSync(f.file,old);
  await f.scan(true);
  assert.deepEqual({...f.row()},{...before,capacity:16000,used:500});
});

test('模型核验强制清空后历史重扫不能复活失效上下文',async t=>{
  const f=fixture(t);
  f.start();f.request();await f.post();
  f.msg('task_complete');await f.send('Stop',{model:'m2'});
  assert.deepEqual(f.context(),[null,null]);
  await f.scan(true);
  assert.deepEqual(f.context(),[null,null]);
});

test('旧快照迟到不会覆盖已收到的新请求，压缩仍能失效',async t=>{
  const f=fixture(t);
  f.start();f.request();await f.post();await f.post('second',900);
  assert.deepEqual(f.context(),[900,8000]);
  f.msg('token_count',{info:{last_token_usage:{total_tokens:7000}}});
  f.msg('task_complete');await f.send('Stop');
  assert.deepEqual(f.context(),[900,8000]);
  await f.scan(true);
  assert.equal(f.row().tokens,7900);
  assert.deepEqual(f.context(),[900,8000]);
  f.msg('context_compacted');
  await f.scan(true);
  assert.deepEqual(f.context(),[null,8000]);
});

for (const field of ['agent_id','agentId','responseId']) test('子代理标头或冲突响应别名不进入主账 '+field,async t=>{
  const f=fixture(t,field==='responseId'?header:{...header,[field]:'sub'});
  f.start();
  f.request({thread_id:undefined,session_id:'session',...(field==='responseId'?{responseId:'conflict'}:{})});
  f.msg('task_complete');
  const record=await transcript(f.event);
  assert.equal(record.tokens,undefined);
  await f.send('Stop');
  await f.scan(true);
  assert.deepEqual(history(f.dir,account),[]);
});

test('早于压缩的未刷盘样本可补 token，不能填回上下文',async t=>{
  const f=fixture(t);
  f.start();f.request();await f.post();await f.post('late',900);
  assert.deepEqual(f.context(),[900,8000]);
  f.log('compacted',{},Date.now()+10);
  f.log('event_msg',{type:'task_complete',turn_id:'t'},Date.now()+15);
  await f.send('Stop');
  assert.equal(f.row().tokens,7900);
  assert.deepEqual(f.context(),[null,8000]);
  await f.scan(true);
  assert.deepEqual(f.context(),[null,8000]);
});

for(const version of [4,5]) test('旧 v'+version+' 索引定向修正 session 别名和上下文，保留无关轮次',async t=>{
  const f=fixture(t);
  f.start();f.request();f.msg('task_complete');
  await f.send('Stop');
  const before=f.row();
  f.log('compacted',{});
  for(const field of ['session_id','sessionId']) {
    f.msg('task_started',{turn_id:field});
    f.request({thread_id:undefined,turn_id:field,[field]:'session'});
    f.msg('task_complete',{turn_id:field});
  }
  f.request({turn_id:'unrelated'});f.msg('task_complete',{turn_id:'unrelated'});
  f.legacy(version);
  assert.equal((await f.scan()).history,2);
  assert.deepEqual({...f.row()},{...before,used:null});
  assert.equal(f.row('unrelated'),undefined);
  for(const id of ['session_id','sessionId']) assert.equal(f.row(id).tokens,7000);
  assert.equal((await f.scan()).unchanged,1);
  assert.equal((await f.scan(false,{...account,userId:'other'})).skipped,1);
  assert.equal(history(f.dir,account).length,3);
});

test('仅核验后的主线程可以省略线程字段，实时与补采一致',async t=>{
  const f=fixture(t);
  f.start();
  for (const bad of [
    {session_id:'other'},{threadId:'other'},{turnId:'other'},
    {thread_id:undefined,session_id:'session',sessionId:'other'},
    {thread_id:undefined,sessionId:'session',agentId:'child'},
    {thread_id:undefined,sessionId:'session',source:{subagent:{}}}
  ]) f.request({...bad,response_id:JSON.stringify(bad)});
  f.log('session_meta',{...header,id:'foreign'});
  f.request({thread_id:undefined,session_id:'session',response_id:'foreign'});
  f.request({session_id:'session',threadId:'session',response_id:'good',turn_token_usage:undefined});
  f.request({thread_id:undefined,sessionId:'session',response_id:'also-good',turn_token_usage:undefined});
  f.msg('task_complete');
  const trace={requests:[],selections:[]};
  assert.equal((await transcript(f.event,trace)).tokens,14000);
  assert.deepEqual(trace.requests.map(r=>r.id),['good','also-good']);
  await f.scan();
  assert.equal(f.row().tokens,14000);
  assert.equal(features(f.dir,d=>d.prepare('SELECT count(*) n FROM samples').get().n),2);
});

for (const field of ['agentId','agent_id']) test('只有与子线程头一致的显式代理进入独立样本 '+field,async t=>{
  const f=fixture(t,{...header,[field]:'worker',source:{subagent:{}}});
  f.start();
  f.request({[field]:'worker',session_id:'parent'});
  f.request({[field]:'other',session_id:'parent',response_id:'other'});
  f.msg('task_complete');
  await f.scan();
  assert.deepEqual(history(f.dir,account),[]);
  const rows=features(f.dir,d=>d.prepare('SELECT child,tokens FROM samples').all());
  assert.deepEqual(rows.map(r=>[r.child,r.tokens]),[[1,7000]]);
});

test('无身份、矛盾文件头或子线程不能凭 session 字段入账',async t=>{
  for (const meta of [{id:'session'},{...header,sessionId:'foreign'},{...header,source:{subagent:{}}}]) {
    const f=fixture(t,meta);
    f.request({thread_id:undefined,session_id:'session'});f.msg('task_complete');
    assert.equal((await transcript(f.event)).tokens,undefined);
    await f.scan();
    assert.deepEqual(history(f.dir,account),[]);
  }
});

test('v5 已完成空值补回用量和上下文，原轮末时间与空分母不变',async t=>{
  const f=fixture(t);
  f.start();
  await handle({...f.event,hook_event_name:'Stop'},f.dir,async()=>({...account,lifetime:null}));
  const before=f.row();
  assert.equal(before.tokens,null);
  f.request({thread_id:undefined,sessionId:'session'});
  f.msg('task_complete');
  f.legacy(5);
  await f.scan();
  assert.deepEqual(f.context(),[7000,8000]);
  assert.equal(f.row().updated,before.updated);
  assert.equal(f.row().tokens,7000);
  assert.equal(history(f.dir,account)[0].lifetime,null);
});

test('旧触发器升级后纯上下文修复不推进计量修订，其他字段仍会推进',async t=>{
  const f=fixture(t);
  f.start();f.request();f.msg('task_complete');
  await f.send('Stop');
  const before=f.row();
  f.db(db=>db.exec(`DROP TABLE task_context;
    DROP TRIGGER bump_tasks_UPDATE;
    CREATE TRIGGER bump_tasks_UPDATE AFTER UPDATE ON tasks BEGIN
      UPDATE task_meta SET revision=revision+1 WHERE scope=NEW.scope;
    END`));
  f.log('compacted',{});
  f.legacy(5);
  await f.scan();
  assert.deepEqual({...f.row()},{...before,used:null});
  f.db(db=>db.exec('UPDATE tasks SET used=NULL,capacity=8000'));
  assert.equal(f.row().revision,before.revision);
  f.db(db=>db.exec('UPDATE tasks SET state=state'));
  assert.equal(f.row().revision,before.revision+1);
});

test('新请求与快照按采样时间更新上下文，晚写入的旧采样不得回滚',async t=>{
  const f=fixture(t);
  f.start();f.request();f.log('compacted',{});
  f.request({response_id:'new',usage:{total_tokens:400},turn_token_usage:{total_tokens:7400}});
  f.log('event_msg',{type:'token_count',info:{modelContextWindow:8000,lastTokenUsage:{totalTokens:7000}}},Date.now()-5000);
  f.msg('task_complete');
  assert.equal((await transcript(f.event)).contextUsed,400);
  await f.scan();
  assert.deepEqual(f.context(),[400,8000]);
});

test('主线程未刷盘的请求在日志新增压缩后清空，同响应重放不能复活',async t=>{
  const f=fixture(t);
  f.start();await f.post();
  assert.deepEqual(f.context(),[7000,8000]);
  f.log('compacted',{});
  await f.post();
  f.msg('task_complete');
  await f.send('Stop');
  assert.deepEqual(f.context(),[null,8000]);
});

test('中断续跑无新请求时清空旧段，迟来的旧请求不能回填',async t=>{
  const f=fixture(t);
  f.start();f.request();f.msg('turn_aborted');
  await f.send('Interrupt');
  assert.deepEqual(f.context(),[7000,8000]);
  await f.send('PreModelRequest');
  assert.deepEqual(f.context(),[null,null]);
  await f.send('Stop');
  await f.scan(true);
  assert.deepEqual(f.context(),[null,null]);
});

test('面板在请求先入库、钩子尚未核验上下文时只提前刷新 token 合计',async t=>{
  const f=fixture(t);
  f.start();f.request();await f.post();
  f.log('turn_context',{turn_id:'t',model:'m2'});
  await f.post();
  assert.deepEqual(f.context(),[null,null]);
  attempts({...f.event,hook_event_name:'PostModelRequest',response_id:'new',token_usage:{total_tokens:900}},f.dir);
  const [r]=dashboard(f.dir,account).rows;
  assert.equal(r.tokens,7900);
  assert.equal(r.used,null);
  assert.equal(r.capacity,null);
});

test('未刷盘的新模型请求只使用随该请求提供的窗口',async t=>{
  const f=fixture(t);
  f.start();f.request();await f.post();
  await f.send('PostModelRequest',{response_id:'new',status:'completed',model:'m2',model_context_window:16000,
    token_usage:{total_tokens:900}});
  assert.deepEqual(f.context(),[900,16000]);
  f.request({response_id:'new',model:'m2',model_context_window:16000,
    usage:{total_tokens:900},turn_token_usage:{total_tokens:7900}});
  f.msg('task_complete');
  await f.send('Stop');
  assert.deepEqual(f.context(),[900,16000]);
});

test('仅有累计值的日志仍可用同响应的 Post 补上下文，压缩后不再采用',async t=>{
  const f=fixture(t);
  f.start();f.request({usage:undefined});await f.post();
  assert.deepEqual(f.context(),[7000,8000]);
  f.log('compacted',{});await f.post();
  assert.deepEqual(f.context(),[null,8000]);
});

test('日志缺第一段开始事件，明确续跑依旧使旧占用和上限失效',async t=>{
  const f=fixture(t);
  f.request({model_context_window:8000});f.msg('turn_aborted');
  f.msg('task_started');f.msg('task_complete');
  const m=await transcript(f.event);
  assert.deepEqual([m.contextUsed,m.contextWindow],[null,null]);
  await f.scan();
  assert.deepEqual(f.context(),[null,null]);
});

test('预请求单独给出新上限时，即使旧日志未刷新也不拼接旧占用',async t=>{
  const f=fixture(t);
  f.start();f.request();await f.post();
  await f.send('PreModelRequest',{model:'m1',model_context_window:16000});
  assert.deepEqual(f.context(),[null,16000]);
  await f.send('Stop');
  assert.deepEqual(f.context(),[null,16000]);
});

test('模型核验同毫秒强制失效后，只有新快照可以恢复占用',async t=>{
  const f=fixture(t);
  const at=Date.now();
  t.mock.method(Date,'now',()=>at);
  f.start();f.request();f.log('turn_context',{turn_id:'t',model:'m2'});
  const snapshot=n=>({type:'token_count',turn_id:'t',info:{modelContextWindow:16000,lastTokenUsage:{totalTokens:n}}});
  f.log('event_msg',snapshot(400),at);
  await f.post();
  assert.deepEqual(f.context(),[400,16000]);
  f.log('event_msg',{type:'task_complete',turn_id:'t'},at);
  await f.send('Stop');
  assert.deepEqual(f.context(),[null,null]);
  await f.scan();
  assert.deepEqual(f.context(),[null,null]);
  f.log('event_msg',snapshot(500),at+1);
  await f.scan(true);
  assert.deepEqual(f.context(),[500,16000]);
});
