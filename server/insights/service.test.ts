import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import type { PaseoApi } from "../factory/profiles";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
const { InsightStore } = await import("./store");
const { InsightService, registerInsights } = await import("./service");
const { grok, marker, readMode, isolatedEnv } = await import("./engine");
const { mask, clean } = await import("./privacy");
const { active, settingsSchema, defaults, inRange } = await import("../../shared/insights");
loader.deregister();

test("preserve titles and prose around explicit credential assignments", () => {
  const report = { title:"大盘升级：Token 与速度优化", summary:"Fix authorization check",
    details:["Token usage by model", "检查密码 是否过期", "Basic authentication checks", "Review API key handling"] };
  assert.deepEqual(clean(report), report);
  assert.equal(mask("配置 token=sample_value 后重试"), "配置 [敏感字段] 后重试");
  assert.equal(mask('secret="sample value" then retry'), "[敏感字段] then retry");
});

test("mask credentials before sampling, including incomplete keys and quoted fields", () => {
  const hidden = "sample_not_a_real_value";
  for (const input of ["https://user:" + hidden + "@example.test", "Bearer " + hidden, "sk-" + hidden,
    "-----BEGIN " + "PRIVATE KEY-----\n" + hidden, JSON.stringify({password:"a " + hidden}),
    "X-Api-Key: " + hidden, "access_token=" + hidden, "Cookie: sid=test; second=" + hidden, "Authorization: Basic " + hidden,
    "token%3D" + hidden, "--token " + hidden, "--password 'a " + hidden + "'", "密码：" + hidden,
    JSON.stringify({client_secret:'escaped " ' + hidden}), 'password="truncated ' + hidden])
    assert.ok(!mask(input).includes(hidden));
  assert.equal(mask("连接超时"),"连接超时");
  assert.equal(readMode([{id:"auto"},{id:"plan",isUnattended:true}]),undefined);
  assert.equal(readMode([{id:"write"},{id:"ask"}]),"ask");
  const env = isolatedEnv("isolated");
  assert.equal(env.GROK_HOME,"isolated");
  assert.equal(env.HOME,"isolated");
  assert.equal(env.OPENAI_API_KEY,undefined);
});

test("isolated Grok removes temporary prompts and session data on success and failure", async () => {
  for (const fail of [true,false]) {
    let directory = "";
    const request = grok("sample","{}",new AbortController().signal,async (args,cwd) => {
      directory = cwd;
      assert.equal(args[args.indexOf("--deny")+1],"*");
      assert.ok(args.includes("--no-subagents"));
      assert.match(args[args.indexOf("--disallowed-tools")+1],/write_file/);
      assert.equal(await readFile(join(cwd,"input"),"utf8"),"sample");
      return fail ? "invalid" : JSON.stringify({result:"ok"});
    });
    if (fail) await assert.rejects(request,SyntaxError);
    else assert.equal((await request).raw,"ok");
    assert.ok(directory);
    await assert.rejects(readFile(directory), {code:"ENOENT"});
  }
});

async function fixture(t: import("node:test").TestContext) {
  const dir = await mkdtemp(join(tmpdir(),"insights-test-"));
  const service = new InsightService(new InsightStore(dir));
  t.after(async () => { await service.close(); await rm(dir,{recursive:true,force:true}); });
  const calls = { isolated:true, marked:true, provider:"", final:"", pending:false,
    unsafeRuntime:false, changed:false, subscriptions:0,
    modes:[{id:"plan"}] as {id:string;isUnattended?:boolean}[], mode:"plan", archived:0, prompts:[] as string[], busy:false, sends:0, reads:0, wait:false, release:()=>{} };
  const profile = { id:"p", provider:"codex", name:"主管", model:"example", modeId:"auto" };
  const agent = () => ({currentModeId:calls.mode,provider:calls.provider || profile.provider,
    availableModes:calls.unsafeRuntime?[{id:calls.mode,isUnattended:true}]:[],
    metadata:calls.marked ? {[marker]:"1"} : {},background:calls.isolated,pendingPermissions:calls.pending ? [{}] : []});
  const fake = {
    config:{ get:async () => ({config:{agentProfiles:[profile]}}) },
    providers:{listModes:async () => ({modes:calls.modes})},
    agents:{ref:(id:string) => ({
      refresh:async () => ({agent:{id,title:"sample",cwd:"sample",workspaceId:"demo",status:"idle",
        pendingPermissions:calls.busy ? [{id:"x"}] : []}}),
      send:async (_:string,options:{activeTurnBehavior:string}) => {assert.equal(options.activeTurnBehavior,"queue");calls.sends++;},
      timeline:{refetch:async () => {
        calls.reads++;
        return {entries:Array.from({length:6},(_,i) => ({seqEnd:i+1,turnId:String(i%3),
          item:i ? {type:"tool_call",name:"check",status:"failed",detail:{type:"other"}} :
            {type:"user_message",text:"password=sample_hidden"}}))};
      }},
    })},
    workspaces:{ref:() => ({agents:{create:async (input:{config:{modeId:string;toolPolicy:unknown;mcpServers:unknown;systemPrompt:string};prompt?:string}) => {
      assert.equal(input.config.modeId,readMode(calls.modes,profile.provider));
      assert.deepEqual(input.config.toolPolicy,{preapproved:[]});
      assert.deepEqual(input.config.mcpServers,{});
      assert.match(input.config.systemPrompt,/只读.*不使用任何工具/);
      assert.equal(input.prompt,undefined);
      let update: ((event:unknown)=>void) | undefined;
      return {id:"child",subscribe:(listener:(event:unknown)=>void)=>{
          calls.subscriptions++;
          update=listener;
          return ()=>{calls.subscriptions--;update=undefined;};
        },archive:async () => {calls.archived++;},
        refresh:async () => ({agent:agent()}),
        run:async (prompt:string) => {
          calls.prompts.push(prompt);
          if (calls.changed) update?.({kind:"upsert",agent:{...agent(),currentModeId:"full-access"}});
          if (calls.wait) await new Promise<void>(resolve => {calls.release=resolve;});
          const answer = prompt.includes("汇总跨 Agent") ? {summary:"共性",themes:[{theme:"遗漏",detail:"缺少验证"}],wins:["准确"],watch:["时效"],items:[{why:"风险",steps:["验证"],instruction:"规则",task:"测试任务",projects:["sample"],theme:"测试",trend:"反复",benefit:"稳定",cost:"低",type:"规范",action:"复测",rule:"覆盖失败路径",refs:[0,1]}]} :
            {summary:"token=sample_hidden",health:"受阻",confidence:80,highlights:[],next:["复测"],limits:"抽样",
              issues:[{priority:"高",category:"测试",detail:"失败",fix:"复测",evidence:1}]};
          return {status:"idle",lastMessage:JSON.stringify(answer),final:{...agent(),currentModeId:calls.final || calls.mode}};
        }};
    }}})},
  } as unknown as PaseoApi;
  const start = (source="a") => service.change(fake,{op:"start",source,incremental:false,engine:{kind:"auto"}});
  async function finish() {
    for (let i=0;i<200;i++) {
      const state = await service.store.read();
      if (!state.jobs.some(active)) return state;
      await delay(10);
    }
    throw new Error("queue stalled");
  }
  return {service,dir,calls,start,fake,finish,profile};
}

test("serialize jobs, persist feedback and cite only source records and real reports", async t => {
  const {service,dir,calls,start,fake,finish} = await fixture(t);
  await assert.rejects(service.change(fake,{op:"suggest",days:7}),/2 份/);
  await Promise.all([start(),start("b")]);
  const state = await finish();
  assert.equal(state.reports.length,2,JSON.stringify(state.jobs));
  assert.deepEqual(state.reports[0].coverage,{rows:6,tools:5,turns:3,limited:false});
  assert.equal(calls.archived,2);
  const {id,issues} = state.reports[0];
  assert.equal(issues[0].quote,"[敏感字段]");
  assert.ok(!calls.prompts.join("").includes("sample_hidden"));
  assert.ok(!(await readFile(join(dir,"reports",id+".json"),"utf8")).includes("sample_hidden"));
  await service.change(fake,{op:"feedback",id,index:0,state:"已解决"});
  await service.change(fake,{op:"suggest",days:7});
  const [advice] = (await finish()).advice;
  assert.ok(calls.prompts.every(p => /默认沙箱.*EPERM.*放行重试.*不得判定为低效试错或缺陷/.test(p)));
  assert.deepEqual(advice.items[0].refs,state.reports.map(r=>r.id));
  await service.change(fake,{op:"decide",id:advice.id,index:0,state:"已采纳"});
  const reload = await new InsightStore(dir).read();
  assert.equal(reload.reports[0].issues[0].state,"已解决");
  assert.equal(reload.advice[0].items[0].state,"已采纳");
  assert.deepEqual(reload.advice[0].themes,[{theme:"遗漏",detail:"缺少验证"}]);
  assert.equal(reload.advice[0].items[0].task,"测试任务");
  await service.change(fake,{op:"decide",id:advice.id,index:0,state:"待处理"});
  assert.equal((await new InsightStore(dir).read()).advice[0].items[0].state,"待处理");
  calls.busy = true;
  const send = {op:"send",id,confirmed:true,text:"review",request:"confirm"} as const;
  await assert.rejects(service.change(fake,send),/空闲/);
  assert.equal(calls.sends,0);
  calls.busy=false;
  await service.change(fake,send);
  assert.equal(calls.sends,1);
});

test("reject mode fallback before sending, auto is opt-in with cooldown", async t => {
  const {service,calls,fake,finish} = await fixture(t);
  await service.observe(fake,"a");
  assert.equal(calls.reads,0);
  calls.mode="auto";
  await service.change(fake,{op:"save",settings:{...defaults,auto:true,engine:{kind:"profile",id:"p"}}});
  assert.equal(calls.reads,0);
  await service.observe(fake,"a");
  assert.equal((await finish()).jobs[0].stage,"失败");
  await service.observe(fake,"a");
  assert.equal(calls.prompts.length,0);
  assert.equal(calls.archived,1);
});

test("Antigravity normalizes plan and default for manual and automatic profiles only under isolation", async t => {
  const {service,calls,profile,fake,finish,start} = await fixture(t);
  profile.provider = "antigravity";
  calls.modes = [{id:"default"},{id:"plan"}];
  calls.mode = "auto";
  await service.change(fake,{op:"save",settings:{...defaults,auto:true,engine:{kind:"profile",id:"p"}}});
  await service.observe(fake,"a");
  assert.equal((await finish()).reports.length,1);
  calls.modes = [{id:"default"}];
  await start("b");
  assert.equal((await finish()).reports.length,2);
  for (const invalid of [{mode:"full-access"},{isolated:false},{marked:false},{provider:"other"},{pending:true},
    {modes:[{id:"plan"},{id:"auto",isUnattended:true}]},{final:"full-access"}]) {
    Object.assign(calls,{mode:"auto",isolated:true,marked:true,provider:"",pending:false,modes:[{id:"plan"}]},invalid);
    await start();
    assert.equal((await finish()).jobs[0].stage,"失败");
  }
  assert.equal(calls.prompts.length,3);
  assert.equal(calls.archived,9);
  assert.equal(readMode([{id:"default",isUnattended:true},{id:"full-access"}],"antigravity"),undefined);
  assert.equal(readMode([{id:"default"}],"codex"),undefined);
});

test("runtime unattended aliases and transient unsafe modes fail closed and release subscriptions", async t => {
  const {calls,profile,start,finish} = await fixture(t);
  profile.provider="antigravity";
  calls.mode="auto";
  calls.unsafeRuntime=true;
  await start();
  assert.equal((await finish()).jobs[0].stage,"失败");
  assert.equal(calls.prompts.length,0);
  calls.unsafeRuntime=false;
  calls.changed=true;
  await start();
  assert.equal((await finish()).reports.length,0);
  assert.equal(calls.archived,2);
  assert.equal(calls.subscriptions,0);
});

test("overview uses exactly seven or thirty local calendar dates", () => {
  const now = new Date(2026,11,21,14).getTime();
  for (const days of [7,30]) {
    const at = new Date(2026,11,22-days).getTime();
    assert.equal(inRange(days,now)({at}),true);
    assert.equal(inRange(days,now)({at:at-1}),false);
    assert.equal(inRange(days,now)({at:now+1}),false);
  }
});

test("legacy settings, configurable thresholds and cooldown survive reload", async t => {
  const {service,dir,calls,fake,finish} = await fixture(t);
  assert.deepEqual(settingsSchema.parse({auto:false,engine:{kind:"auto"}}),defaults);
  for (const values of [{minTurns:0},{minTools:101},{cooldownHours:-1}])
    assert.equal(settingsSchema.safeParse({...defaults,...values}).success,false);
  for (const values of [{minTurns:4},{minTools:6},{cooldownHours:0}]) {
    await service.change(fake,{op:"save",settings:{...defaults,auto:true,...values}});
    await service.observe(fake,"a");
    assert.equal((await finish()).jobs.length, "cooldownHours" in values ? 1 : 0);
  }
  assert.equal((await new InsightStore(dir).read()).settings.cooldownHours,0);
  const before = calls.reads;
  await service.observe(fake,"a");
  await finish();
  assert.ok(calls.reads > before);
});

test("deny analysis permissions without interfering with ordinary sessions", async t => {
  const hooks = new Map<string,(input:unknown,context:unknown)=>Promise<void>>();
  const stop = registerInsights({
    handle() {},
    addHook(name:string,fn:(input:unknown,context:unknown)=>Promise<void>) {
      hooks.set(name,fn);
      return () => hooks.delete(name);
    },
  } as unknown as Parameters<typeof registerInsights>[0]);
  const responses:unknown[] = [];
  const context = {paseo:{agents:{ref:() => ({respondToPermission:async (arg:unknown) => responses.push(arg)})}}};
  const request = {id:"permission",actions:[{behavior:"allow",id:"yes"},{behavior:"deny",id:"no"}]};
  for (const metadata of [{},{[marker]:"1"}])
    await hooks.get("agent.permission.before")!({agent:{id:"child",metadata},request},context);
  assert.deepEqual(responses,[{requestId:"permission",response:{behavior:"deny",message:"分析会话禁止工具审批",selectedActionId:"no"}}]);
  const {calls,start,finish} = await fixture(t);
  calls.wait = true;
  await start();
  for (let i=0;!calls.prompts.length && i<100;i++) await delay(10);
  await hooks.get("agent.permission.before")!({agent:{id:"child",metadata:{[marker]:"1"}},request},context);
  const state = await finish();
  calls.release();
  assert.match(state.jobs[0].error ?? "",/工具审批/);
  assert.equal(calls.archived,1);
  assert.equal(state.reports.length,0);
  assert.equal(responses.length,2);
  await stop();
  assert.equal(hooks.size,0);
});

test("cap retained tasks, reject oversized evidence and recover interrupted jobs", async t => {
  const {dir,service,start,finish} = await fixture(t);
  await start();
  await finish();
  await service.store.transaction(state => {
    const issue = state.reports[0].issues[0];
    state.reports[0].issues = Array.from({length:12},() => ({...issue,quote:"测".repeat(1500),detail:"测".repeat(1500)}));
  });
  await assert.rejects(service.store.transaction(state => {
    for (const issue of state.reports[0].issues) issue.context = [1,2,3].map(seq=>({seq,text:"测".repeat(1600)}));
  }),/容量/);
  assert.equal((await new InsightStore(dir).read()).reports[0].issues.length,12);
  await service.store.transaction(state => {
    for (let i = 0;i < 65;i++) state.jobs.unshift({id:randomUUID(),at:i,stage:i===64?"排队":"失败",title:"示例"});
  });
  const restored = await new InsightStore(dir).read();
  assert.equal(restored.jobs.length,64);
  assert.equal(restored.jobs[0].stage,"已取消");
  assert.equal(restored.reports.length,0);
});

test("cancel wins over late completion and duplicate submissions", async t => {
  const {service,calls,start,fake,finish} = await fixture(t);
  calls.wait=true;
  await start();
  await assert.rejects(start(),/进行/);
  for (let i=0;!calls.prompts.length && i<100;i++) await delay(10);
  assert.equal(calls.prompts.length,1);
  const id=(await service.store.read()).jobs[0].id;
  await service.change(fake,{op:"cancel",id});
  calls.release();
  await service.close();
  assert.equal((await finish()).jobs[0].stage,"已取消");
  assert.equal(calls.archived,1);
  assert.equal((await finish()).reports.length,0);
});
