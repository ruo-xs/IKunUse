'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const root = path.resolve(__dirname, '../plugins/ikunuse');
const { total, attempts, history, transcript, selectMeter } = require('../plugins/ikunuse/src/meter.cjs');
const { report, percent, windows, historyShare } = require('../plugins/ikunuse/src/report.cjs');
const { handle } = require('../plugins/ikunuse/src/hook.cjs');
const { readAccount, snapshot } = require('../plugins/ikunuse/src/account.cjs');
const account = { userId:'user1', accountId:'workspace1', lifetime:10000, limits:{
  primary:{ usedPercent:21, windowDurationMins:300, resetsAt:1893456000 },
  secondary:{ usedPercent:35, windowDurationMins:10080 }
} };
const read = async () => account;
const stop = { session_id:'session-a', turn_id:'t', hook_event_name:'Stop' };
const post = (n, id, extra = {}) => ({ ...stop, hook_event_name:'PostModelRequest', response_id:id,
  token_usage:{ total_tokens:n }, status:'completed', ...extra });
const meta = { type:'session_meta', payload:{ id:'session-a', creator_user_id:'user1',
  creator_account_id:'workspace1', model_provider:'openai' } };
const record = (tokens, extra = {}) => ({ type:'token_usage_record', payload:{
  thread_id:'session-a', session_id:'session-a', turn_id:'t', turn_token_usage:{total_tokens:tokens},
  thread_token_usage:{total_tokens:400}, ...extra
} });
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ikunuse-test-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  return dir;
}
function fixture(dir, entries) {
  const file = path.join(dir, 'fixture.jsonl');
  fs.writeFileSync(file, entries.map(obj => JSON.stringify(obj)).join('\n') + '\n{"partial":');
  return { ...stop, transcript_path:file };
}

const start = (size,turn_id='t') => ({type:'event_msg',payload:{type:'task_started',turn_id,model_context_window:size}});
const context = model => ({type:'turn_context',payload:{turn_id:'t',model}});
const usage = (size,last,fields={}) => ({type:'event_msg',payload:{type:'token_count',info:{
  model_context_window:size,last_token_usage:{total_tokens:last},total_token_usage:{total_tokens:900000}
},...fields}});

test('上下文使用最新请求与有效窗口，独立于本轮及会话累计',async t=>{
  const dir=temp(t);
  const event=fixture(dir,[meta,start(16000),context('model-a'),usage(16000,1000),
    record(55000,{usage:{total_tokens:2000},thread_token_usage:{total_tokens:900000}}),usage(20000,2000)]);
  const {systemMessage}=await handle(event,dir,read);
  assert.match(systemMessage,/本轮 55,000 token/);
  assert.match(systemMessage,/model-a 上下文约 2,000 \/ 20,000 token（10%）/);
});
test('最后请求记录先于用量快照落盘，缓存和推理不重复累加',async t=>{
  const event=fixture(temp(t),[start(8000),usage(8000,1000),record(12000,{model:'model-b',
    usage:{input_tokens:2500,cached_input_tokens:2000,output_tokens:500,reasoning_output_tokens:250}})]);
  const meter=await transcript(event);
  assert.match(report(meter,{}),/model-b 上下文约 3,000 \/ 8,000 token（37.5%）/);
});
test('切换模型、交错线程与不同轮次的计数不污染当前上下文',async t=>{
  const event=fixture(temp(t),[start(10000,'previous'),usage(10000,9000),start(20000),context('old'),
    usage(20000,15000),context('new'),usage(32000,4000),usage(500,100,{turn_id:'other'}),
    usage(64000,50000,{thread_id:'child'}),record(100,{thread_id:'child',usage:{total_tokens:50}}),
    usage(64000,20000)]);
  assert.match(report(await transcript(event),{}),/new 上下文约 4,000 \/ 32,000 token（12.5%）/);
});
test('缺少已完成模型时保留最新会话模型和对应的上下文',async t=>{
  const dir=temp(t);
  const event=fixture(dir,[meta,start(10000),context('old'),context('new'),usage(32000,4000)]);
  const result=await handle(event,dir,read);
  assert.match(result.systemMessage,/会话模型 new 上下文约 4,000 \/ 32,000 token（12.5%）.*未取得已完成请求的模型/);
});
test('压缩后清空旧占用，新的驼峰格式快照可在中断时显示',async t=>{
  const dir=temp(t);
  const entries=[start(8000),context('model-a'),usage(8000,7000),{type:'compacted',payload:{}}];
  assert.match(report(await transcript(fixture(dir,entries)),{}),/上下文上限 8,000 token（占用未知）/);
  const event=fixture(dir,[...entries,{type:'event_msg',payload:{type:'token_count',info:{
    modelContextWindow:16000,lastTokenUsage:{totalTokens:800}
  }}}]);
  const output=await handle({...event,hook_event_name:'Interrupt'},dir,async()=>({error:'离线'}));
  assert.match(output.systemMessage,/中断.*上下文约 800 \/ 16,000 token（5%）.*离线/);
});
test('未知窗口、未知用量和超限计数均不伪造百分比',async t=>{
  const dir=temp(t);
  const meter=await transcript(fixture(dir,[start(10000,'previous'),usage(10000,9000),context('new'),
    record(4000),usage(0,500)]));
  assert.match(report(meter,{}),/上下文上限未知/);
  assert.match(report(await transcript(fixture(dir,[start(10000),record(20)])),{}),/上下文上限 10,000 token（占用未知）/);
  assert.match(report(await transcript(fixture(dir,[start(10000),usage(10000,11000)])),{}),/超出上限/);
});
test('窗口调整后不能继续用旧请求的占用，仅额度变化时保留原值',async t=>{
  const dir=temp(t);
  const entries=[start(10000),usage(10000,8000)];
  const update=size=>({type:'event_msg',payload:{type:'token_count',info:{model_context_window:size},rate_limits:{}}});
  assert.match(report(await transcript(fixture(dir,[...entries,update(10000)])),{}),/8,000 \/ 10,000 token（80%）/);
  assert.match(report(await transcript(fixture(dir,[...entries,update(16000)])),{}),/上限 16,000 token（占用未知）/);
});
test('其他线程或轮次之后的匿名快照需等待明确的当前轮标记',async t=>{
  const dir=temp(t);
  for (const other of [{thread_id:'child',turn_id:'t'},{turn_id:'other'}]) {
    const entries=[start(10000),usage(10000,3000),usage(10000,7000,other),usage(10000,9000)];
    assert.equal((await transcript(fixture(dir,entries))).contextUsed,3000);
    entries.push(usage(10000,4500,{thread_id:'session-a',turn_id:'t'}),usage(10000,5500));
    assert.equal((await transcript(fixture(dir,entries))).contextUsed,5500);
  }
});

test('只计一次缓存和推理 token，缺失值不当作 0', () => {
  assert.equal(total({ input_tokens:80, cached_input_tokens:50, output_tokens:20, reasoning_output_tokens:5 }), 100);
  assert.equal(total({ totalTokens:0 }), 0);
  for (const v of [-1, 3.5, Number.MAX_SAFE_INTEGER + 1, null]) assert.equal(total({total_tokens:v}), null);
});
test('百分比包含小数、极小值、空值和滞后的分母', () => {
  assert.equal(percent(1,3),'33.333333%');
  assert.equal(percent(1,10000000000),'<0.000001%');
  assert.equal(percent(0,20),'0%');
  for (const n of [0,null,1,-5,NaN]) assert.equal(percent(2,n),null);
});
test('窗口长度取自接口，周额度也能是主窗口', () => {
  assert.match(windows(account.limits), /5小时额度已用 21%.*重置.*周额度已用 35%/);
  assert.equal(windows({primary:{used_percent:0,window_minutes:10080}}),'周额度已用 0%');
});
test('登录账户的明确套餐优先，空白和未知字段不遮盖其他来源', () => {
  const plan=(identity,limits)=>snapshot({account:{type:'chatgpt',...identity}},{rateLimits:limits}).plan;
  assert.equal(plan({planType:'prolite'},{planType:'unknown'}),'prolite');
  assert.equal(plan({plan_type:'plus'},{planType:'pro'}),'plus');
  assert.equal(plan({planType:'pro'},{plan_type:'plus'}),'pro');
  assert.equal(plan({planType:'  ',plan_type:'plus'},{plan_type:'pro'}),'plus');
  assert.equal(plan({planType:' Unknown '},{planType:0,plan_type:'prolite'}),'prolite');
  assert.equal(plan({planType:'team'},{planType:'plus'}),'team');
});
test('同会话多轮和子线程交错，按宿主最后一条匹配的合计统计', async t => {
  const dir = temp(t);
  const event = fixture(dir,[meta,record(12),record(100),record(999,{thread_id:'other'}),
    record(888,{turn_id:'other'})]);
  attempts(post(200,'a'),dir);
  const output = await handle(event,dir,read);
  assert.deepEqual(Object.keys(output), ['systemMessage']);
  assert.match(output.systemMessage,/本轮 100 token.*占会话 25%.*采用宿主合计.*占账户累计 1%.*5小时额度/);
  assert.equal(selectMeter({tokens:100,thread:200},{tokens:200}).tokens,100);
  await handle(event,dir,read);
  assert.equal(history(dir, account).length,1);
  assert.equal(history(dir, {...account, userId:'user2'}).length,0);
  assert.equal(history(dir, {...account, accountId:'workspace2'}).length,0);
});
test('双设备、双会话、子代理和重复请求独立计数', t => {
  const a = temp(t), b = temp(t);
  for (const event of [post(20,'1'),post(20,'1'),post(10,'2'),post(40,'1',{session_id:'b'}),
    post(90,'1',{agent_id:'child'}),post(50,'3',{thread_id:'child'}),post(120,'4',{turn_id:'u'})]) attempts(event,a);
  attempts(post(71,'1'),b);
  assert.equal(attempts(stop,a).tokens,30);
  assert.equal(attempts({...stop,session_id:'b'},a).tokens,40);
  assert.equal(attempts(stop,b).tokens,71);
  assert.equal(attempts({...stop,turn_id:'u'},a).tokens,120);
});
test('并发结束时用同一个全账户分母，各自的分子独立', async t => {
  const dirs = [temp(t),temp(t)];
  const events = [fixture(dirs[0],[meta,record(100)]),fixture(dirs[1],[meta,record(300)])];
  const results = await Promise.all(events.map((event,i) => handle(event,dirs[i],read)));
  assert.match(results[0].systemMessage,/占账户累计 1%/);
  assert.match(results[1].systemMessage,/占账户累计 3%/);
});
test('无稳定 ID 时回退明确标记，失败重试不丢失已知用量', async t => {
  const dir = temp(t);
  attempts(post(10,null,{status:'failed',request_id:'req',attempt_number:1}),dir);
  attempts(post(25,null,{request_id:'req',attempt_number:2}),dir);
  attempts(post(25,null,{request_id:'req',attempt_number:2}),dir);
  const result = await handle(stop,dir,read);
  assert.match(result.systemMessage,/本轮本机估算 35 token/);
  assert.doesNotMatch(result.systemMessage,/10,000|21%/);
  attempts(post(null,'x'),dir);
  assert.equal(attempts(stop,dir).partial,true);
});
test('缺少身份、切换用户或工作区时不披露 CLI 账户快照', () => {
  for (const m of [{},{userId:'user1'}, {accountId:'workspace1'}, {userId:'other'}, {accountId:'other'}]) {
    assert.doesNotMatch(report({...m,tokens:50},account),/10,000|21%|35%|0.5%/);
  }
  assert.match(report({tokens:20, provider:'local'},account), /未关联订阅/);
  assert.match(report({mismatch:true},account),/未统计/);
});
test('空记录、错误会话、超长记录和截断末行均能处理', async t => {
  const dir = temp(t);
  assert.deepEqual(await transcript({...stop,transcript_path:null}),{});
  assert.equal((await transcript(fixture(dir,[{...meta,payload:{id:'b'}},record(42)]))).mismatch,true);
  const data = await transcript(fixture(dir,[meta,{x:'x'.repeat(9*1024*1024)},record(56)]));
  assert.equal(data.tokens,56);
  assert.equal(data.accountId,'workspace1');
  assert.deepEqual(await handle({turn_id:'bad'},dir,read),{});
  assert.match((await handle({...stop,transcript_path:path.join(dir,'absent')},dir,read)).systemMessage,/不可用/);
});
test('大日志读取完整的会话首行，超限时禁止采用后续身份', async t => {
  const dir=temp(t);
  const large=n=>({...meta,payload:{padding:'x'.repeat(n*1024*1024),...meta.payload}});
  const meter=await transcript(fixture(dir,[large(2),{x:'x'.repeat(7*1024*1024)},record(20)]));
  assert.equal(meter.userId,account.userId);
  assert.equal(meter.tokens,20);
  const over=await transcript(fixture(dir,[large(9),meta,record(30)]));
  assert.equal(over.userId,undefined);
  assert.match(report(over,account),/首行超限/);
});
test('主线程日志夹带其他线程头时隔离外部身份、用量与匿名快照', async t => {
  const foreign={...meta,payload:{id:'b',creator_user_id:'other'}};
  const meter=await transcript(fixture(temp(t),[meta,record(42),foreign,record(99,{thread_id:'b'}),
    start(9000),usage(9000,3000)]));
  assert.equal(meter.userId,account.userId);
  assert.equal(meter.tokens,42);
  assert.ok(!meter.contextUsed);
});
test('中断遵守宿主 3 秒上限，慢查询保留本轮快照且不污染下一轮', async t => {
  const hooks=require('../plugins/ikunuse/hooks/hooks.json').hooks;
  assert.equal(hooks.Interrupt[0].hooks[0].timeout,3);
  assert.equal(hooks.Stop[0].hooks[0].timeout,14);
  const dir = temp(t);
  const limits = {type:'event_msg',payload:{type:'token_count',rate_limits:{primary:{used_percent:5,window_minutes:300}}}};
  const event = fixture(dir,[meta,record(2),limits]);
  let budget;
  const output = await handle({...event,hook_event_name:'Interrupt'},dir,async timeout => {
    budget=timeout;
    return {error:'账户查询超时'};
  });
  assert.ok(budget > 0 && budget <= 2000);
  assert.match(output.systemMessage,/中断.*超时.*快照.*5%/);
  assert.match(output.systemMessage,/待核验/);
  assert.deepEqual(history(dir,account),[]);
  assert.doesNotMatch((await handle({...event,turn_id:'later'},dir,async()=>({}))).systemMessage,/5%/);
});
test('账户身份与限额来自不同工作区时拒绝组合', () => {
  const a = {account:{type:'chatgpt'},workspaceRouting:{chatgptAccountId:'a'}};
  assert.equal(snapshot(a,{accountId:'b'},{}).mismatch,true);
  assert.match(snapshot({account:{type:'apiKey'}}).error,/登录/);
});
test('真实子进程协议可处理乱序、通知和部分接口失败', async () => {
  const mock = "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{"+
    "const {id}=JSON.parse(line); if(id===0)console.log(JSON.stringify({id,result:{}}));"+
    "if(id===4)console.log(JSON.stringify({id,error:{code:-32601}}));"+
    "if(id===3)for(const msg of [{method:'account/updated'},{id:3,result:{summary:{lifetimeTokens:512}}},"+
    "{id:2,error:{code:-1}},{id:1,result:{account:{type:'chatgpt'},userId:'u'}}])console.log(JSON.stringify(msg))})";
  const result = await readAccount(4000,()=>[process.execPath,'-e',mock]);
  assert.equal(result.lifetime,512);
  assert.equal(result.userId,'u');
  assert.equal(result.limits,undefined);
  assert.equal(result.accountId,undefined);
  assert.equal(result.error,'备用身份接口不可用');
});
test('查询超时和进程启动失败时返回可读状态', async () => {
  assert.match((await readAccount(80,()=>[process.execPath,'-e','setInterval(()=>{},2000)'])).error,/超时/);
  assert.match((await readAccount(2000,()=>['missing-ikunuse-test-bin'])).error,/启动失败/);
});
test('真实插件命令跨进程并发写入，不保存对话文本', async t => {
  const home = temp(t);
  const { hooks } = require('../plugins/ikunuse/hooks/hooks.json');
  const run = async event => {
    const command = hooks[event.hook_event_name][0].hooks[0].command;
    const child = spawn(command,{shell:true,windowsHide:true,env:{...process.env,
      PLUGIN_ROOT:root,CODEX_HOME:home,IKUNUSE_CODEX:path.join(home,'no-cli')}});
    let output = '';
    child.stdout.on('data', chunk => output += chunk);
    const exit = once(child,'close');
    child.stdin.end(JSON.stringify(event));
    assert.equal((await exit)[0],0);
    return output;
  };
  await Promise.all(Array.from({length:8},(_,i) => run(post(i+1,'r'+i,{prompt:'DONOTSTORE_TEST'}))));
  assert.equal(await run(stop),'');
  assert.equal(await run({...stop,hook_event_name:'Interrupt'}),'');
  assert.equal(hooks.Stop[0].hooks[0].statusMessage,undefined);
  assert.equal(attempts(stop,path.join(home,'ikunuse')).tokens,36);
  const file = fs.readFileSync(path.join(home,'ikunuse','meter.sqlite'));
  assert.ok(!file.includes('DONOTSTORE_TEST') && !file.includes('session-a'));
});

test('迟到的有效计数可以补齐空值，仅计入一次', t => {
  const dir = temp(t);
  for (const n of [null,85,85,null]) attempts(post(n,'same'),dir);
  assert.deepEqual(attempts(stop,dir), {tokens:85,partial:false});
});
test('重复结束不改变历史分母或时间，降级估算不可覆盖宿主合计和提示', async t => {
  const dir = temp(t);
  const event = fixture(dir,[meta,record(100)]);
  await handle(event,dir,read);
  const first = history(dir,account);
  const later = async () => ({...account,lifetime:30000});
  assert.match((await handle(event,dir,later)).systemMessage,/占账户累计 1%/);
  attempts(post(45,'1'),dir);
  attempts(post(null,'2'),dir);
  const degraded = fixture(dir,[meta]);
  assert.match((await handle(degraded,dir,later)).systemMessage,/本轮 100 token.*占账户累计 1%/);
  assert.deepEqual(history(dir,account),first);
});
test('中断后续跑保留两次显示过的占比，重放不重复，历史只计一轮',async t=>{
  const dir=temp(t);
  const first=fixture(dir,[meta,record(100)]);
  await handle({...first,hook_event_name:'Interrupt'},dir,read);
  const next=fixture(dir,[meta,record(200)]);
  await handle(next,dir,read);
  await handle(next,dir,read);
  const rows=history(dir,account);
  assert.equal(rows.length,1);
  assert.equal(rows[0].tokens,200);
  assert.equal(historyShare(rows[0]),'占账户累计 2% · 原轮末占账户累计 1%（按 100 token）');
});
test('账户累计滞后时仍提示待同步，不保存虚构的比例',async t=>{
  const dir=temp(t);
  const out=await handle(fixture(dir,[meta,record(100)]),dir,async()=>({...account,lifetime:50}));
  assert.match(out.systemMessage,/账户累计占比待同步/);
  assert.equal(historyShare(history(dir,account)[0]),'占账户累计 未记录');
});
test('历史保留部分标记且允许更完整来源、同轮续写和延迟分母', t => {
  const dir = temp(t);
  const save = (meter,lifetime) => history(dir,{...account,lifetime},{event:stop,meter});
  assert.equal(save({tokens:45,partial:true,observed:true},30000).observed,2);
  assert.equal(save({tokens:100,observed:true},30000).observed,1);
  assert.deepEqual({...save({tokens:90},10000)},{tokens:90,lifetime:10000,observed:0,share:'0.9%'});
  assert.equal(save({tokens:200},null).lifetime,null);
  assert.equal(save({tokens:200},11000).lifetime,11000);
  assert.equal(history(dir,account).length,1);
});

const activeLogin = {
  activeSessionId:'active',
  sessions:[
    {sessionId:'old',isActive:false,userId:'other',selectedWorkspaceAccountId:'old'},
    {sessionId:'active',isActive:true,userId:'user1',selectedWorkspaceAccountId:'workspace1'}
  ]
};
const login = {account:{type:'chatgpt'}};
test('逐项指出缺失字段，仍显示会话快照，不泄露身份或误记历史', async t => {
  const dir = temp(t);
  const limits = {type:'event_msg',payload:{type:'token_count',rate_limits:{primary:{used_percent:35,window_minutes:10080}}}};
  for (const [side,field,needle] of [
    ['session','creator_user_id','会话缺少用户 ID'],['session','creator_account_id','会话缺少工作区 ID'],
    ['cli','userId','CLI 缺少用户 ID'],['cli','accountId','CLI 缺少工作区 ID']
  ]) {
    const header = structuredClone(meta);
    const cli = {...account,lifetime:1000000};
    delete (side === 'session' ? header.payload : cli)[field];
    const event = fixture(dir,[header,record(1200,{thread_token_usage:{total_tokens:1200}}),limits]);
    const {systemMessage} = await handle(event,dir,async()=>cli);
    assert.ok(systemMessage.includes(needle),systemMessage);
    assert.match(systemMessage,/1,200 token.*占会话 100%.*未计算账户占比.*会话快照 周额度已用 35%/);
    assert.doesNotMatch(systemMessage,/user1|workspace1|占账户累计|1,000,000/);
  }
  assert.equal(history(dir,account).length,0);
});
test('同一会话兼容驼峰与下划线字段，冲突时拒绝关联', async t => {
  const dir = temp(t);
  const header = {type:'session_meta',payload:{id:stop.session_id,creatorUserId:'user1',creatorAccountId:'workspace1',modelProvider:'openai'}};
  const cli = snapshot({...login,user_id:'user1',workspace_routing:{chatgpt_account_id:'workspace1'}},null,{summary:{lifetime_tokens:10000}});
  const ok = await handle(fixture(dir,[header,record(100)]),dir,async()=>cli);
  assert.match(ok.systemMessage,/占账户累计 1%/);
  assert.equal(history(dir,account).length,1);
  const conflict = {...header,payload:{...header.payload,creator_user_id:'wrong'}};
  for (const entries of [[conflict],[meta,{...header,payload:{...header.payload,creatorAccountId:'other'}}]]) {
    const bad = await handle(fixture(dir,[...entries,record(220)]),dir,read);
    assert.match(bad.systemMessage,/冲突/);
    assert.doesNotMatch(bad.systemMessage,/占账户累计/);
  }
  assert.equal(history(dir,account)[0].tokens,100);
});
test('CLI 身份不全时通过唯一活动登录补齐，成功后可记入账户历史', async t => {
  const dir=temp(t);
  const mock = `const replies={'initialize':{},'account/read':{account:{type:'chatgpt'}},
    'account/rateLimits/read':{accountId:'workspace1'},'account/usage/read':{summary:{lifetimeTokens:10000}},
    'accountSession/list':${JSON.stringify(activeLogin)}};
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {method,id}=JSON.parse(line); if(id!=null) console.log(JSON.stringify({id,result:replies[method]}))
    })`;
  const cli = await readAccount(3000,()=>[process.execPath,'-e',mock]);
  assert.equal(cli.userId,account.userId);
  assert.equal(cli.accountId,account.accountId);
  const output=await handle(fixture(dir,[meta,record(100)]),dir,async()=>cli);
  assert.match(output.systemMessage,/占账户累计 1%/);
  assert.equal(history(dir,account)[0].tokens,100);
});
test('拒绝含糊的活动登录、来源冲突及不可访问的工作区',()=>{
  const active=activeLogin.sessions[1];
  assert.equal(snapshot(login,null,null,null,{sessions:[]}).error,'未找到活动登录');
  assert.equal(snapshot(login,null,null,null,{sessions:[active,active]}).error,'存在多个活动登录');
  assert.match(snapshot(login,null,null,null,{sessions:[{...active,workspaces:[
    {accountId:'workspace1',canAccessWithSession:false}]}]}).error,/工作区不可访问/);
  for (const candidate of [
    {sessions:[]}, {sessions:[active,active]}, {...activeLogin,activeSessionId:'old'},
    {sessions:[{...active,isActive:false}]},
    {...activeLogin,active_session_id:'wrong'},
    {sessions:[{...active,is_active:false}]},
    {sessions:[{...active,session_id:'wrong'}]},
    {sessions:[{...active,workspaces:[{accountId:'different'}]}]},
    {sessions:[{...active,workspaces:[{accountId:'workspace1',canAccessWithSession:false}]}]},
    {sessions:[{...active,workspaces:[{accountId:'workspace1',isDeactivated:true}]}]}
  ]) {
    const cli=snapshot(login,null,null,null,candidate);
    assert.ok(!cli.userId || !cli.accountId);
  }
  assert.equal(snapshot({...login,userId:'different'},null,null,null,activeLogin).mismatch,true);
  assert.equal(snapshot(login,{accountId:'different'},null,null,activeLogin).mismatch,true);
  assert.equal(snapshot({...login,userId:'a',user_id:'b'},null,null).mismatch,true);
  assert.equal(snapshot({...login,workspaceRouting:{chatgpt_account_id:'a'}}).accountId,'a');
  assert.equal(snapshot({...login,workspace_routing:{chatgptAccountId:'a'}}).accountId,'a');
  assert.equal(snapshot({...login,workspaceRouting:{chatgptAccountId:'a',chatgpt_account_id:'b'}}).mismatch,true);
});
test('两台设备同时核验，用量或额度接口卡住不阻塞活动登录',async()=>{
  const mock=`const replies=[{},${JSON.stringify(login)},{accountId:'workspace1'},
    {summary:{lifetimeTokens:88}},${JSON.stringify(activeLogin)}];
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id}=JSON.parse(line);
      if(id!=null && id!==Number(process.argv[1])) console.log(JSON.stringify({id,result:replies[id]}))
    })`;
  const clients=await Promise.all(['2','3'].map(skip=>readAccount(1000,()=>[process.execPath,'-e',mock,skip])));
  for (const cli of clients) {
    assert.equal(cli.userId,account.userId);
    assert.equal(cli.accountId,account.accountId);
    assert.equal(cli.error,'用量查询超时');
  }
  assert.equal(clients[0].lifetime,88);
  assert.equal(clients[1].lifetime,undefined);
});
test('主查询临时失败只重试一次，丢弃上一次的工作区和用量，不暴露原始错误',async()=>{
  const mock=`require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {id}=JSON.parse(line);
    if(id===0)console.log(JSON.stringify({id,result:{}}));
    if(id===3)for(const msg of process.argv[1]==='1' ?
      [{id:2,result:{accountId:'old'}},{id:3,result:{summary:{lifetimeTokens:77}}},{id:1,error:{code:-32603,message:'private'}}] :
      [{id:1,result:{account:{type:'chatgpt'},userId:'u',workspaceRouting:{chatgptAccountId:'new'}}},{id:2,result:{}},{id:3,result:{}}])
      console.log(JSON.stringify(msg))
  })`;
  let runs=0;
  const cli=await readAccount(3000,()=>[process.execPath,'-e',mock,String(++runs)]);
  assert.equal(runs,2);
  assert.equal(cli.accountId,'new');
  assert.equal(cli.lifetime,undefined);
  runs=0;
  const failed=await readAccount(3000,()=>{runs++;return [process.execPath,'-e',mock,'1']});
  assert.equal(runs,2);
  assert.deepEqual(failed,{error:'登录身份查询失败'});
});
test('备用登录查询无响应时及时返回已获取的用量',async()=>{
  const mock = `require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {id}=JSON.parse(line);
    if(id>=0 && id<4) console.log(JSON.stringify({id,result:[{},{account:{type:'chatgpt'}},{},{summary:{lifetimeTokens:88}}][id]}))
  })`;
  const result=await readAccount(4000,()=>[process.execPath,'-e',mock]);
  assert.equal(result.error,'备用身份查询超时');
  assert.equal(result.lifetime,88);
});
