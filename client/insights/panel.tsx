import { localTime } from "../observatory/local-time";
import { useRef, useState } from "react";
import { Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, type PluginClientContext } from "@getpaseo/plugin/client";
import { TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { active, changeInsights, getDirectory, inRange, readInsights, settingsSchema, type Command, type Directory, type Engine, type Settings } from "../../shared/insights";
import { Button, IconButton, Segmented, Sheet, Spacer } from "../observatory/kit";
import { ChoiceList, InfoButton } from "../observatory/ui";
import { example, sampleDirectory, simulate } from "./preview";
import { Overview, Reports, row } from "./views";

type Props = { theme: PluginTheme; preview:boolean; wide:boolean; host:string; rpc?: PluginClientContext["rpc"]; openAgent?:(id:string, serverId?:string)=>void; top:()=>void };
type Dialog = { kind:"分析设置"|"新建分析" } | {kind:"交给 Agent"|"发给这个 Agent"; id:string; request:string};
const kinds = { auto:"自动选择", profile:"你的 Profile", provider:"其他模型", grok:"本机 Grok CLI" };
const options = <T extends string>(values: T[]) => values.map(value => ({value,label:value}));
const empty: Directory = { profiles:[],agents:[],workspaces:[] };

function Editor({theme,directory,engine,set,once}: Pick<Props,"theme"> & {once:boolean;directory:Directory;engine:Engine;set:(engine:Engine)=>void}) {
  const c = theme.colors;
  return <>
    <Text style={{color:c.foreground,fontWeight:"700"}}>{once?"这次由谁来分析":"谁来分析"}</Text>
    {once && <Text style={{color:c.foregroundMuted}}>只影响这一次，不改分析设置</Text>}
    <View style={row}>{(Object.keys(kinds) as Engine["kind"][]).map(kind => <Button key={kind} theme={theme} label={kinds[kind]}
      variant={engine.kind === kind ? "primary" : "secondary"} onPress={() => set(kind === "profile" ? {kind,id:directory.profiles[0]?.id ?? ""} :
        kind === "provider" ? {kind,provider:"",model:"",effort:""} : {kind})} />)}</View>
    {engine.kind === "profile" && <ChoiceList theme={theme} value={engine.id} options={directory.profiles.map(p => ({value:p.id,label:p.name}))}
      onChange={id => set({...engine,id})} />}
    {engine.kind === "provider" && (["provider","model","effort"] as const).map((key,i) =>
      <TextInput key={key} style={{padding:10,borderRadius:8,backgroundColor:c.surface2,color:c.foreground}} value={engine[key]}
        placeholder={["Provider ID","模型 ID","思考强度"][i]} autoCapitalize="none" placeholderTextColor={c.foregroundMuted}
        onChangeText={value => set({...engine,[key]:value.trim()})} />)}
    <Text style={{color:c.foregroundMuted,lineHeight:20}}>分析会把会话摘录（提示词、回复、工具调用和输出）连同项目信息发给所选模型的提供商；常见凭据会先打码，但不保证全部遮住。</Text>
    <Text style={{color:c.foregroundMuted,lineHeight:20}}>{engine.kind === "grok" ? "需安装 Grok CLI 并配置 XAI_API_KEY。临时目录运行，禁用工具。" :
      "有只读模式就用只读模式，否则用逐项审批的模式并拒绝每个审批请求；写完报告就自动归档，用量计入对应账号。没有这两种模式的提供商不能用来分析。"}</Text>
  </>;
}

const thresholds = [
  ["minTurns","最少轮数"], ["minTools","最少工具调用次数"], ["cooldownHours","冷却时间（小时）"],
] as const;
const fields = (s: Settings) => ({minTurns:String(s.minTurns), minTools:String(s.minTools), cooldownHours:String(s.cooldownHours)});

export function InsightsPanel({theme,preview,wide,host,rpc,openAgent,top}: Props) {
  const defaultRead = useRpc(readInsights), defaultList = useRpc(getDirectory), defaultMutate = useRpc(changeInsights);
  const read = rpc ? (input: Parameters<typeof defaultRead>[0]) => rpc(readInsights, input) : defaultRead;
  const list = rpc ? (input: Parameters<typeof defaultList>[0]) => rpc(getDirectory, input) : defaultList;
  const mutate = rpc ? (input: Parameters<typeof defaultMutate>[0]) => rpc(changeInsights, input) : defaultMutate;
  const toast = useToast();
  const [sample,setSample] = useState(() => example("有建议"));
  const [mode,setMode] = useState<Parameters<typeof example>[0]>("有建议");
  const [tab,setTab] = useState<"总览"|"报告">("总览");
  const [days,setDays] = useState<7|30>(7);
  const [selected,setSelected] = useState("");
  const [dialog,setDialog] = useState<Dialog>();
  const [draft,setDraft] = useState<Settings>(sample.settings);
  const [limits,setLimits] = useState(() => fields(sample.settings));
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
  const settings = () => { setDraft(data.settings); setLimits(fields(data.settings)); setDialog({kind:"分析设置"}); };
  const updated = {...draft,...Object.fromEntries(thresholds.map(([key]) => [key,/^\d+(\.\d+)?$/.test(limits[key]) ? Number(limits[key]) : NaN]))};
  const validLimits = settingsSchema.safeParse({...updated,engine:data.settings.engine}).success;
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
        if (result.agent) openAgent?.(result.agent, host);
        await snapshot.refetch();
      }
      if (input.op === "start") select("");
      if (["start","save","send"].includes(input.op)) setDialog(undefined);
    } catch { toast.error("操作未确认，请刷新后检查"); }
    finally { lock.current = false; setBusy(false); }
  }
  const common = {theme,wide,reports,jobs,select,change,compose,start,open:preview ? () => toast.show("示例会话，无真实跳转") : (id: string) => openAgent?.(id, host)};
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
        <Text style={{color:c.foregroundMuted,fontSize:12}}>更新于 {localTime(preview ? Date.now() : snapshot.dataUpdatedAt, "detail")}</Text>
        <InfoButton theme={theme} title="关于总览" lines={["「7 天」「30 天」是本机时区的自然日：从 6 天（或 29 天）前的本地零点到现在，每份报告记在它完成那天。","待处理仅统计仍存在的发现。分析用量为当前报告及最新建议返回的输入与输出 Token，未上报时记为零。","完整复盘最多读取最近 2000 条轨迹并抽取 60 条；增量跟进仅分析上次之后的新活动。最多保存 64 个任务。"]} />
        <IconButton theme={theme} icon="Settings" label="分析设置" onPress={settings} />
      </View>
    </View>
    {tab === "总览" ? <Overview {...common} days={days} auto={data.settings.auto} advice={advice} engine={name}
      settings={settings} /> :
      <Reports {...common} selected={selected} directory={directory} />}
    {dialog && <Sheet title={dialog.kind} open onClose={() => setDialog(undefined)}>
      {preview && <Text style={{color:c.foregroundMuted}}>隔离示例 · 不调用模型，不发送消息</Text>}
      {!preview && catalog.isError && <Button theme={theme} label="目录读取失败，重试" onPress={() => void catalog.refetch()} />}
      {dialog.kind === "新建分析" && <>
        <TextInput placeholder="搜索任务或项目" value={text} onChangeText={setText}
          style={{padding:10,color:c.foreground,backgroundColor:c.surface2,borderRadius:8}} placeholderTextColor={c.foregroundMuted} />
        <ChoiceList theme={theme} value={target} options={matches.slice(0,visible).map(a => ({value:a.id,label:a.name,hint:a.project}))}
          onChange={id => {setTarget(id);setFollow(data.reports.some(r => r.source === id));}} />
        {matches.length > visible && <Button theme={theme} label="更多会话" onPress={() => setVisible(visible + 24)} />}
        <Text style={{color:c.foregroundMuted}}>{agent ? "已选 · " + agent.name : matches.length ? "选择要分析的会话" : "没有匹配的会话"}</Text>
        {prior && <Segmented theme={theme} value={follow ? "增量跟进" : "完整复盘"} options={options(["增量跟进","完整复盘"])}
          onChange={value => setFollow(value === "增量跟进")} />}
      </>}
      {dialog.kind === "分析设置" && <>
        <View style={row}><Text style={{color:c.foreground,fontWeight:"700"}}>自动分析</Text>
          <Segmented theme={theme} value={draft.auto ? "开" : "关"} options={options(["关","开"])}
            onChange={value => setDraft({...draft,auto:value === "开"})} /></View>
        <Text style={{color:c.foregroundMuted}}>任务结束后自动分析 · {draft.auto?"已开启":"已关闭 · 需要时在会话里手动分析"}</Text>
        <Text style={{color:c.foregroundMuted}}>至少 {limits.minTurns} 轮对话、{limits.minTools} 次工具调用的任务结束后触发，同一会话 {limits.cooldownHours} 小时内只分析一次。</Text>
        {thresholds.map(([key,label]) => <View key={key} style={row}>
          <Text style={{flex:1,color:c.foreground}}>{label}</Text>
          <TextInput accessibilityLabel={label} keyboardType={key === "cooldownHours" ? "decimal-pad" : "number-pad"}
            value={limits[key]} onChangeText={value => setLimits({...limits,[key]:value})}
            style={{padding:10,width:94,borderRadius:8,backgroundColor:c.surface2,color:c.foreground}} />
        </View>)}
        {!validLimits && <Text style={{color:c.statusDanger}}>轮数为 1–100 的整数，工具调用为 0–100 的整数，冷却为 0–8760 小时。</Text>}
      </>}
      {"id" in dialog ? <>
        {dialog.kind === "交给 Agent" ? <>
          <Text style={{color:c.foreground}}>在哪个项目</Text>
          <ChoiceList theme={theme} value={target} options={directory.workspaces.map(w => ({value:w.id,label:w.name}))} onChange={setTarget} />
          <Text style={{color:c.foreground}}>用哪个 Profile</Text>
          <ChoiceList theme={theme} value={profile} options={directory.profiles.map(p => ({value:p.id,label:p.name}))} onChange={setProfile} />
        </> : <Text style={{color:c.foreground}}>发送至「{data.reports.find(r => r.id === dialog.id)?.title}」。仅空闲且无待审批时发送。</Text>}
        <TextInput multiline value={text} maxLength={6000} onChangeText={setText} accessibilityLabel="编辑任务"
          style={{padding:12,minHeight:132,color:c.foreground,backgroundColor:c.surface2,borderRadius:8}} />
        <Button theme={theme} label={dialog.kind === "交给 Agent" ? "开始" : "发送"} variant="primary"
          disabled={busy || !text.trim() || dialog.kind === "交给 Agent" && (!target || !profile)}
          onPress={() => void change({op:"send",id:dialog.id,request:dialog.request,workspace:target || undefined,profile:profile || undefined,text,confirmed:true})} />
      </> : <>
        <Editor once={dialog.kind==="新建分析"} {...{theme,directory}} engine={draft.engine} set={engine => setDraft({...draft,engine})} />
        <Button theme={theme} label={dialog.kind === "新建分析" ? "开始分析" : "保存设置"} variant="primary"
          disabled={busy || !valid || dialog.kind === "分析设置" && !validLimits || dialog.kind === "新建分析" && (!target || data.jobs.some(j => j.source === target && active(j)))}
          onPress={() => void change(dialog.kind === "新建分析" ? {op:"start",source:target,incremental:follow && prior,engine:draft.engine} : {op:"save",settings:updated})} />
      </>}
    </Sheet>}
  </>;
}
