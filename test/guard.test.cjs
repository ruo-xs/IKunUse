'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { handle } = require('../plugins/ikunuse/src/hook.cjs');
const { modelHistory } = require('../plugins/ikunuse/src/guard.cjs');
const { withDb, retention } = require('../plugins/ikunuse/src/meter.cjs');

const A = 'gpt-5.4', B = 'gpt-5.4-mini', C = 'gpt-6.3-astra';
const account = {userId:'alice',accountId:'team',lifetime:1000};
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'ikun-guard-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const event = {session_id:'thread-one',turn_id:'t1',hook_event_name:'Stop'};
  function config(value) { fs.writeFileSync(path.join(dir,'models.json'),JSON.stringify(value)); }
  function post(model,response_id,extra={}) {
    return handle({...event,hook_event_name:'PostModelRequest',model,response_id,status:'completed',
      prompt:'SECRET_PROMPT',token_usage:{total_tokens:10},...extra},dir,async()=>assert.fail('unexpected read'));
  }
  async function stop(models,extra={},owner=account) {
    const e = {...event,...extra};
    if (models) {
      const thread_id = e.thread_id || e.session_id;
      const turn_id = e.turn_id;
      const lines = [
        {type:'session_meta',payload:{id:thread_id,creator_user_id:'alice',creator_account_id:'team',model_provider:'openai'}},
        {type:'event_msg',payload:{type:'task_started',turn_id,model_context_window:8000}},
        {type:'turn_context',payload:{turn_id,model:e.baseline || A,effort:e.effort || 'high'}},
        ...models.map((m,i)=>({type:'token_usage_record',payload:{thread_id,turn_id,
          response_id:'r'+i,turn_token_usage:{total_tokens:10*(i+1)},...(typeof m==='object' ? m : {model:m})}}))
      ];
      e.transcript_path = path.join(dir,'fixture.jsonl');
      fs.writeFileSync(e.transcript_path,lines.map(x=>JSON.stringify(x)).join('\n'));
    }
    return (await handle(e,dir,async()=>owner)).systemMessage;
  }
  return {dir,post,stop,config,history:()=>modelHistory(dir,account)};
}

test('界面选择缺失时只报告观察结果，轮末 model 不能证明用户选择',async t=>{
  const {stop}=setup(t);
  const result=await stop([A,A],{model:A});
  assert.match(result,/无法核验所选模型.*未见切换（2 次）/);
  assert.doesNotMatch(result,/模型一致/);
  assert.match(await stop([A,A],{selected_model:A}),/与所选模型一致（2\/2）/);
  assert.match(await stop([B],{selected_model:A,model:B}),/疑似模型降级.*gpt-5.4-mini/);
});

test('双来源响应去重，切换后恢复仍标出偏离请求与原有用量',async t=>{
  const {stop,post}=setup(t);
  const models=[A,A,A,B,B,A,A];
  for (const [i,m] of models.entries()) await post(m,'r'+i);
  await post(B,'r4');
  const result=await stop(models,{selected_model:A});
  assert.match(result,/本轮 70 token.*疑似模型降级.*第 4、5 次，共 2\/7 次偏离.*已恢复.*占账户累计 7%/);
  assert.doesNotMatch(result,/冲突|有差异/);
});

test('无日志时逐请求回退，失败重试与中断不记作已完成模型',async t=>{
  const {stop,post}=setup(t);
  await post(A,'one');
  await post(B,'fail',{status:'failed'});
  await post(B,'cancel',{status:'cancelled'});
  await post(C,'two');
  await post(A,'three');
  const text=await stop(null,{hook_event_name:'Interrupt'});
  assert.match(text,/中断.*无法核验所选模型.*模型切换.*1\/3.*已恢复.*2 次失败或取消/);
  assert.doesNotMatch(text,/降级/);
});

test('已核验账户的锁、别名与降级表仅在本机本会话生效',async t=>{
  const a=setup(t), b=setup(t);
  await a.stop([A]);
  const scope=a.history()[0].scope;
  a.config({locks:{[scope]:A},aliases:{fast:A},downgrades:{[A]:[C]}});
  assert.match(await a.stop(['fast'],{turn_id:'t2'}),/与锁定模型一致/);
  assert.match(await a.stop([C],{turn_id:'t3'}),/疑似模型降级.*锁定/);
  assert.match(await a.stop([C],{turn_id:'t4',selected_model:C}),/与所选模型一致/);
  assert.match(await a.stop([A],{session_id:'other'}),/无法核验所选模型/);
  assert.match(await b.stop([A]),/无法核验所选模型/);
  assert.match(await a.stop([A],{}, {...account,accountId:'elsewhere'}),/无法核验所选模型/);
  assert.deepEqual(modelHistory(a.dir,{...account,userId:'bob'}),[]);
  assert.deepEqual(modelHistory(a.dir,{...account,accountId:'elsewhere'}),[]);
});

test('交错子代理、设备、会话、轮次和线程互不污染',async t=>{
  const a=setup(t), b=setup(t);
  for(const extra of [{agent_id:'child'},{thread_id:'child'},{session_id:'other'},{turn_id:'later'}])
    await a.post(B,'other',extra);
  await b.post(B,'r0');
  await a.post(A,'r0');
  const text=await a.stop([A,{model:B,thread_id:'foreign'},{model:B,turn_id:'later'},{model:B,agent_id:'child'},{model:B,agentId:'child'}],{selected_model:A});
  assert.match(text,/本轮 10 token.*gpt-5.4 上下文/);
  assert.match(text,/与所选模型一致（1\/1）/);
  assert.match(await b.stop(null,{selected_model:A}),/疑似模型降级/);
});

test('升档后恢复原模型与主动选择小模型不能误报，真实降级定位到正确请求',async t=>{
  const {stop}=setup(t);
  await stop([A]);
  const change=await stop([B,A,B],{selected_model:B,turn_id:'t2'});
  assert.match(change,/较上轮模型变化.*模型切换.*已恢复/);
  assert.doesNotMatch(change,/降级/);
  assert.match(await stop([C,B,A],{selected_model:A,turn_id:'t3'}),/第 2 次疑似模型降级至 gpt-5.4-mini/);
});

test('独立响应 ID 不按同名合并，选择证据冲突不能判定通过',async t=>{
  const {stop,post}=setup(t);
  await post(A,'independent');
  const partial=await stop([A],{selected_model:A});
  assert.match(partial,/无法完整对齐/);
  assert.doesNotMatch(partial,/一致|已恢复/);
  await post(A,'r0',{turn_id:'t2',selected_model:B});
  const conflict=await stop([A],{turn_id:'t2',selected_model:A});
  assert.match(conflict,/所选模型记录冲突/);
  assert.doesNotMatch(conflict,/模型一致|已恢复/);
});

test('重放旧轮不引用未来模型或以残缺证据覆盖旧告警',async t=>{
  const {stop,history}=setup(t);
  await stop([A,B,A]);
  await stop([C],{baseline:C,turn_id:'later'});
  assert.doesNotMatch(await stop([A,B,A]),/较上轮/);
  await stop([]);
  assert.ok(history().some(r=>r.summary.includes('已恢复')));
  await stop([B],{turn_id:'selected',baseline:B,selected_model:A});
  await stop([B],{turn_id:'selected',baseline:B});
  assert.ok(history().some(r=>r.summary.includes('所选 gpt-5.4 → gpt-5.4-mini')));
});

test('相同响应重复上报不同模型时只报告冲突，不推断降级方向',async t=>{
  const {post,stop}=setup(t);
  await post(A,'r0');
  const mixed=await stop([B],{selected_model:A});
  await post(B,'r0');
  for (const result of [mixed,await stop(null,{selected_model:A})]) {
    assert.match(result,/请求记录冲突.*gpt-5.4.*gpt-5.4-mini/);
    assert.doesNotMatch(result,/降级|一致|已恢复/);
  }
});

test('已知取消或失败的响应即使有用量也不冒充成功请求',async t=>{
  const {post,stop}=setup(t);
  await post(B,'r0',{status:'failed'});
  await post(B,'r1',{status:'cancelled'});
  const result=await stop([B,B,A],{selected_model:A});
  assert.match(result,/本轮 30 token.*一致（1\/1）.*2 次失败或取消/);
  assert.doesNotMatch(result,/降级|切换/);
});

test('跨轮比较仅报告变化，不把推理强度变化或未知等级视为降级',async t=>{
  const {stop}=setup(t);
  await stop([A]);
  assert.match(await stop([A],{turn_id:'t2',effort:'low'}),/推理强度变化 high → low/);
  const result=await stop([C],{turn_id:'t3',baseline:C});
  assert.match(result,/较上轮模型变化/);
  assert.doesNotMatch(result,/降级/);
});

test('缺失字段、日志冲突和无效配置不能给出通过结论或影响统计',async t=>{
  const {post,stop,config}=setup(t);
  assert.match(await stop([A,{}],{selected_model:A}),/1 次缺少模型/);
  await post(B,'r0');
  const conflict=await stop([A],{selected_model:A});
  assert.match(conflict,/请求记录冲突/);
  assert.doesNotMatch(conflict,/模型一致|已恢复/);
  config({aliases:{[A]:B}});
  assert.match(await stop([A],{turn_id:'t2'}),/本轮 10 token.*模型配置无效.*占账户累计 1%/);
});

test('长日志丢失轮初记录时，不把末尾请求当成完整核验',async t=>{
  const {dir}=setup(t);
  const file=path.join(dir,'long.jsonl');
  fs.writeFileSync(file,[
    {type:'session_meta',payload:{id:'s'}},
    {type:'event_msg',payload:{type:'task_started',turn_id:'t'}},
    {type:'token_usage_record',payload:{thread_id:'s',turn_id:'t',model:B}},
    {type:'response_item',payload:{text:'x'.repeat(9*1024*1024)}},
    {type:'token_usage_record',payload:{thread_id:'s',turn_id:'t',model:A}}
  ].map(e=>JSON.stringify(e)).join('\n'));
  const {systemMessage}=await handle({session_id:'s',turn_id:'t',hook_event_name:'Stop',selected_model:A,transcript_path:file},dir,async()=>({}));
  assert.match(systemMessage,/仅核对部分日志/);
  assert.doesNotMatch(systemMessage,/模型一致/);
});

test('本机不保留对话、身份原文或响应 ID，七天后删除旧模型记录',async t=>{
  const {dir,post,stop,history,config}=setup(t);
  await post(A,'sensitive-response-id');
  await stop([A]);
  const bytes=fs.readFileSync(path.join(dir,'meter.sqlite'));
  for(const needle of ['SECRET_PROMPT','thread-one','sensitive-response-id','alice']) assert.ok(!bytes.includes(needle));
  assert.equal(history().length,1);
  withDb(dir,db=>{
    for(const table of ['model_attempts','model_history']) db.prepare('UPDATE '+table+' SET ts=?').run(Date.now()-retention-1);
  });
  config({models:false});
  await stop(null);
  assert.equal(history().length,0);
  assert.equal(withDb(dir,db=>db.prepare('SELECT count(*) AS n FROM model_attempts').get().n),0);
  assert.equal(withDb(dir,db=>db.prepare('SELECT count(*) AS n FROM model_history').get().n),0);
});
