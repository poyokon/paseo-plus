import { useRef, useState } from "react";
import { Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { active, changeInsights, getDirectory, inRange, readInsights, type Command, type Directory, type Engine, type Settings } from "../../shared/insights";
import { Button, IconButton, Segmented, Sheet, Spacer } from "../observatory/kit";
import { ChoiceList, InfoButton } from "../observatory/ui";
import { example, sampleDirectory, simulate } from "./preview";
import { Overview, Reports, row } from "./views";

type Props = { theme: PluginTheme; preview:boolean; wide:boolean; host:string; openAgent:(id:string)=>void; top:()=>void };
type Dialog = { kind:"分析设置"|"新建分析" } | {kind:"交给 Agent"|"发给这个 Agent"; id:string; request:string};
const kinds = { auto:"自动选择", profile:"Paseo Profile", provider:"指定 Provider", grok:"本机 Grok CLI" };
const options = <T extends string>(values: T[]) => values.map(value => ({value,label:value}));
const empty: Directory = { profiles:[],agents:[],workspaces:[] };

function Editor({theme,directory,engine,set}: Pick<Props,"theme"> & {directory:Directory;engine:Engine;set:(engine:Engine)=>void}) {
  const c = theme.colors;
  return <>
    <Text style={{color:c.foreground,fontWeight:"700"}}>分析引擎</Text>
    <View style={row}>{(Object.keys(kinds) as Engine["kind"][]).map(kind => <Button key={kind} theme={theme} label={kinds[kind]}
      variant={engine.kind === kind ? "primary" : "secondary"} onPress={() => set(kind === "profile" ? {kind,id:directory.profiles[0]?.id ?? ""} :
        kind === "provider" ? {kind,provider:"",model:"",effort:""} : {kind})} />)}</View>
    {engine.kind === "profile" && <ChoiceList theme={theme} value={engine.id} options={directory.profiles.map(p => ({value:p.id,label:p.name}))}
      onChange={id => set({...engine,id})} />}
    {engine.kind === "provider" && (["provider","model","effort"] as const).map((key,i) =>
      <TextInput key={key} style={{padding:10,borderRadius:8,backgroundColor:c.surface2,color:c.foreground}} value={engine[key]}
        placeholder={["Provider ID","模型 ID","思考档（可空）"][i]} autoCapitalize="none" placeholderTextColor={c.foregroundMuted}
        onChangeText={value => set({...engine,[key]:value.trim()})} />)}
    <Text style={{color:c.foregroundMuted,lineHeight:20}}>{engine.kind === "grok" ? "需安装 Grok CLI 并配置 XAI_API_KEY。临时目录运行，禁用工具。" :
      "仅使用模型与思考档，强制只读并拒绝审批。自动选择优先使用可验证的只读 Profile。脱敏轨迹将发送给所选引擎。"}</Text>
  </>;
}

export function InsightsPanel({theme,preview,wide,host,openAgent,top}: Props) {
  const read = useRpc(readInsights), list = useRpc(getDirectory), mutate = useRpc(changeInsights);
  const toast = useToast();
  const [sample,setSample] = useState(() => example("有建议"));
  const [mode,setMode] = useState<Parameters<typeof example>[0]>("有建议");
  const [tab,setTab] = useState<"总览"|"报告">("总览");
  const [days,setDays] = useState<7|30>(7);
  const [selected,setSelected] = useState("");
  const [dialog,setDialog] = useState<Dialog>();
  const [draft,setDraft] = useState<Settings>(sample.settings);
  const [text,setText] = useState("");
  const [profile,setProfile] = useState("");
  const [visible,setVisible] = useState(12);
  const [target,setTarget] = useState("");
  const [follow,setFollow] = useState(false);
  const [busy,setBusy] = useState(false);
  const lock = useRef(false);
  const snapshot = useQuery({queryKey:["insights",host],enabled:!preview,queryFn:() => read({}),retry:false,
    refetchInterval:q => q.state.data?.jobs.some(active) ? 1200 : 30000});
  const catalog = useQuery({queryKey:["insights-directory",host],enabled:!preview && (!!dialog || tab === "报告" || snapshot.data?.settings.engine.kind === "profile"),
    queryFn:() => list({}),retry:false,staleTime:20000,refetchInterval:60000});
  const tick = useQuery({queryKey:["insights-simulation",host],enabled:preview && sample.jobs.some(active),queryFn:() => Date.now(),
    refetchInterval:q => sample.jobs.some(j => active(j) && (q.state.data ?? 0) < j.at + 4000) ? 400 : false});
  const data = preview ? simulate(sample,undefined,Math.max(tick.data ?? 0,sample.jobs[0]?.at ?? 0)) : snapshot.data;
  const directory = preview ? sampleDirectory : catalog.data ?? empty;
  const c = theme.colors;
  if (!data) return snapshot.isError ? <Button theme={theme} label="读取失败，重试" onPress={() => void snapshot.refetch()} /> :
    <Text style={{color:c.foregroundMuted}}>正在读取分析…</Text>;
  const jobs = data.jobs.filter(inRange(days,Date.now()));
  const reports = data.reports.filter(inRange(days,Date.now()));
  const advice = data.advice.find(a => a.days === days && inRange(days,Date.now())(a));
  const engine = data.settings.engine;
  const name = engine.kind === "profile" ? directory.profiles.find(p => p.id === engine.id)?.name ?? engine.id :
    engine.kind === "provider" ? engine.model : kinds[engine.kind];
  const select = (id:string) => { setSelected(id); setTab("报告"); top(); };
  const start = (source = "") => {
    setDraft(data.settings); setVisible(12); setTarget(source); setText(""); setFollow(!!source); setDialog({kind:"新建分析"});
  };
  const compose = (id:string, message:string, create:boolean) => {
    setTarget(""); setProfile(""); setText(message);
    setDialog({kind:create ? "交给 Agent" : "发给这个 Agent",id,request:"insight-" + Date.now() + "-" + Math.random().toString(36).slice(2)});
  };
  async function change(input:Command) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      if (preview) {
        setSample(simulate(data!,input));
        if (input.op === "send") toast.show("示例已确认，未实际发送");
      } else {
        const result = await mutate(input);
        if (result.error) { toast.error(result.error); return; }
        if (result.agent) openAgent(result.agent);
        await snapshot.refetch();
      }
      if (input.op === "start") select("");
      if (["start","save","send"].includes(input.op)) setDialog(undefined);
    } catch { toast.error("操作未确认，请刷新后检查"); }
    finally { lock.current = false; setBusy(false); }
  }
  const common = {theme,wide,reports,jobs,select,change,compose,start,open:preview ? () => toast.show("示例会话，无真实跳转") : openAgent};
  const agent = directory.agents.find(a => a.id === target);
  const prior = data.reports.some(r => r.source === target);
  const valid = draft.engine.kind === "profile" ? !!draft.engine.id : draft.engine.kind !== "provider" || !!(draft.engine.model && draft.engine.provider);
  const matches = directory.agents.filter(a => [a.name,a.id,a.project].join(" ").toLowerCase().includes(text.toLowerCase()));
  return <>
    {preview && <View style={row}><Text style={{color:c.foregroundMuted,fontSize:12}}>仅模拟</Text>
      <Segmented theme={theme} size="sm" value={mode} options={options(["空态","有报告","有建议"] as const)}
        onChange={value => { setMode(value); setSample(example(value)); setSelected(""); }} /></View>}
    <View style={row}>
      <Segmented theme={theme} size="sm" value={tab} options={options(["总览","报告"] as const)} onChange={setTab} />
      <Segmented theme={theme} size="sm" value={days === 7 ? "7 天" : "30 天"} options={options(["7 天","30 天"] as const)}
        onChange={value => setDays(value === "7 天" ? 7 : 30)} />
      <Spacer />
      <View style={row}>
        <Text style={{color:c.foregroundMuted,fontSize:12}}>更新于 {new Date(preview ? Date.now() : snapshot.dataUpdatedAt).toLocaleTimeString("zh-CN")}</Text>
        <InfoButton theme={theme} title="分析口径" lines={["按过去 7 或 30 天的滚动窗口统计报告，同一会话多次复盘分别计数。","待处理仅统计仍存在的发现。分析用量为当前报告及最新建议返回的输入与输出 Token，未上报时记为零。","完整复盘最多读取最近 2000 条轨迹并抽取 60 条；增量跟进仅分析上次之后的新活动。最多保存 64 个任务。"]} />
        <IconButton theme={theme} icon="Settings" label="分析设置" onPress={() => {setDraft(data.settings);setDialog({kind:"分析设置"});}} />
      </View>
    </View>
    {tab === "总览" ? <Overview {...common} days={days} auto={data.settings.auto} advice={advice} engine={name}
      settings={() => {setDraft(data.settings);setDialog({kind:"分析设置"});}} /> :
      <Reports {...common} selected={selected} directory={directory} />}
    {dialog && <Sheet title={dialog.kind} open onClose={() => setDialog(undefined)}>
      {preview && <Text style={{color:c.foregroundMuted}}>隔离示例 · 不调用模型，不发送消息</Text>}
      {!preview && catalog.isError && <Button theme={theme} label="目录读取失败，重试" onPress={() => void catalog.refetch()} />}
      {dialog.kind === "新建分析" && <>
        <TextInput placeholder="搜索会话、项目或 ID" value={text} onChangeText={setText}
          style={{padding:10,color:c.foreground,backgroundColor:c.surface2,borderRadius:8}} placeholderTextColor={c.foregroundMuted} />
        <ChoiceList theme={theme} value={target} options={matches.slice(0,visible).map(a => ({value:a.id,label:a.name,hint:a.project}))}
          onChange={id => {setTarget(id);setFollow(data.reports.some(r => r.source === id));}} />
        {matches.length > visible && <Button theme={theme} label="更多会话" onPress={() => setVisible(visible + 24)} />}
        <Text style={{color:c.foregroundMuted}}>{agent ? "已选 · " + agent.name : matches.length ? "请选择会话，可搜索更多结果" : "暂无匹配会话"}</Text>
        {prior && <Segmented theme={theme} value={follow ? "增量跟进" : "完整复盘"} options={options(["增量跟进","完整复盘"])}
          onChange={value => setFollow(value === "增量跟进")} />}
      </>}
      {dialog.kind === "分析设置" && <>
        <View style={row}><Text style={{color:c.foreground,fontWeight:"700"}}>自动分析</Text>
          <Segmented theme={theme} value={draft.auto ? "开" : "关"} options={options(["关","开"])}
            onChange={value => setDraft({...draft,auto:value === "开"})} /></View>
        <Text style={{color:c.foregroundMuted}}>开启后仅在新回合完成时触发。最近 100 条记录需至少 3 轮、5 次工具调用，同一会话冷却 1 小时。</Text>
      </>}
      {"id" in dialog ? <>
        {dialog.kind === "交给 Agent" ? <>
          <Text style={{color:c.foreground}}>选择项目工作区，新建 Agent 执行以下任务</Text>
          <ChoiceList theme={theme} value={target} options={directory.workspaces.map(w => ({value:w.id,label:w.name}))} onChange={setTarget} />
          <Text style={{color:c.foreground}}>选择执行模型（沿用 Profile 模型与思考档）</Text>
          <ChoiceList theme={theme} value={profile} options={directory.profiles.map(p => ({value:p.id,label:p.name}))} onChange={setProfile} />
        </> : <Text style={{color:c.foreground}}>发送至「{data.reports.find(r => r.id === dialog.id)?.title}」。仅空闲且无待审批时发送。</Text>}
        <TextInput multiline value={text} maxLength={6000} onChangeText={setText} accessibilityLabel="编辑任务"
          style={{padding:12,minHeight:132,color:c.foreground,backgroundColor:c.surface2,borderRadius:8}} />
        <Button theme={theme} label={dialog.kind === "交给 Agent" ? "确认创建并发送" : "确认发送"} variant="primary"
          disabled={busy || !text.trim() || dialog.kind === "交给 Agent" && (!target || !profile)}
          onPress={() => void change({op:"send",id:dialog.id,request:dialog.request,workspace:target || undefined,profile:profile || undefined,text,confirmed:true})} />
      </> : <>
        <Editor {...{theme,directory}} engine={draft.engine} set={engine => setDraft({...draft,engine})} />
        <Button theme={theme} label={dialog.kind === "新建分析" ? "开始分析" : "保存设置"} variant="primary"
          disabled={busy || !valid || dialog.kind === "新建分析" && (!target || data.jobs.some(j => j.source === target && active(j)))}
          onPress={() => void change(dialog.kind === "新建分析" ? {op:"start",source:target,incremental:follow && prior,engine:draft.engine} : {op:"save",settings:draft})} />
      </>}
    </Sheet>}
  </>;
}
