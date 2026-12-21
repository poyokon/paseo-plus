import { localTime } from "../observatory/local-time";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { active, decisions, feedback, health, severity, type Advice, type Command, type Directory, type Job, type Report } from "../../shared/insights";
import { Badge, Banner, Button, gradient, hue, isDarkTheme, relativeTime, Segmented, Sheet, withAlpha } from "../observatory/kit";
import { Card } from "../observatory/charts";
import { GlassPill, IconDisk } from "../observatory/stats-common";

export const row = { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 } as const;
type Theme = { theme: PluginTheme };
type Common = Theme & {
  wide: boolean; reports: Report[]; jobs: Job[]; select: (id: string) => void;
  change: (command: Command) => void; compose: (id: string, text: string, create: boolean) => void;
  start: (id?: string) => void; open: (id: string) => void;
};
function Progress({ theme, job, change }: Theme & Pick<Common,"change"> & {job: Job}) {
  return <View style={row}>
    <Badge theme={theme} label={job.days && job.stage === "生成报告" ? "生成建议" : job.stage} tone="info" />
    <View style={{ flex: 1, height: 5, backgroundColor: theme.colors.surface2, borderRadius: 8 }}>
      <View style={{ width: job.stage === "排队" ? "12%" : job.stage === "读取轨迹" ? "45%" : "80%",
        height: 5, borderRadius: 8, backgroundColor: "#10B981" }} />
    </View>
    <Button theme={theme} label="取消" size="sm" onPress={() => change({ op:"cancel", id:job.id })} />
  </View>;
}

type SummaryProps = Pick<Common,"theme"|"wide"|"reports"|"select">;
const percent = (n:number, total:number) => Math.round(100 * n / Math.max(1,total));
const bySource = (reports:Report[]) => [...new Set(reports.map(r => r.source))];
const projects = (reports:Report[]) => [...new Set(reports.map(r => r.project))];
const priorityColors = ["red","amber","gray"] as const;
const healthNames = ["健康","值得关注","存在阻塞"];
const reportHealth = (h:Report["health"]) => h==="健康" ? "执行健康" : healthNames[health.indexOf(h)];
const healthColors = ["green","amber","red"] as const;
const pair = (wide:boolean) => ({flexDirection:wide ? "row" : "column",gap:12} as const);
const half = (wide:boolean) => wide ? {flex:1,minWidth:0} : undefined;

function Metrics({theme,wide,reports,select}:SummaryProps) {
  const issues = reports.flatMap(r => r.issues.map(i => ({...i,report:r})));
  const pending = issues.filter(i => i.state === "仍存在");
  const high = pending.filter(i => i.priority === "高").length;
  const solved = issues.filter(i => i.state === "已解决");
  const rate = percent(solved.length,solved.length + pending.length);
  const dismissed = issues.length-pending.length-solved.length;
  const [good,watch,blocked] = health.map(h => reports.filter(r => r.health === h));
  const metrics = [
    {label:"分析报告",hits:reports,colors:["teal","cyan"],icon:"FileText",
      caption:`${bySource(reports).length} 个 Agent · ${projects(reports).length} 个项目`},
    {label:"待处理问题",hits:pending.map(i=>i.report),colors:high ? ["red","pink"] as const : ["amber","orange"] as const,icon:"CircleAlert",
      caption:high ? `其中高优先级 ${high}` : "没有高优先级问题"},
    {label:"已解决",hits:solved.map(i=>i.report),colors:["green","lime"],icon:"CircleCheckBig",
      caption:solved.length+pending.length ? `解决率 ${rate}%`+(dismissed?" · 误判 "+dismissed:"") : "在报告里标记已解决"},
    {label:"存在阻塞",hits:blocked,colors:blocked.length ? ["red","orange"] as const : ["violet","fuchsia"] as const,icon:"Siren",
      caption:`值得关注 ${watch.length} · 健康 ${good.length}`},
  ] as const;
  const c = theme.colors;
  return <View style={{...row,alignItems:"stretch"}}>
    {metrics.map(({label,hits,colors,icon,caption}) => {
      const main = hue(theme,colors[0]);
      return <Pressable key={label} accessibilityRole="button" disabled={!hits.length} onPress={() => select(hits[0].id)}
        style={[{flexGrow:1,flexBasis:wide ? "22%" : "42%",minWidth:0,gap:7,padding:wide ? 16 : 11,
          borderRadius:16,borderWidth:1,borderColor:withAlpha(main,0.26)},
          gradient(theme,[withAlpha(main,isDarkTheme(theme) ? 0.21 : 0.12),withAlpha(hue(theme,colors[1]),0.04)])]}>
        <View style={{flexDirection:"row",alignItems:"center",gap:7}}>
          <IconDisk theme={theme} icon={icon} colors={colors} size={26}/>
          <Text style={{flex:1,color:c.foreground,fontSize:13,fontWeight:"600"}}>{label}</Text>
        </View>
        <Text style={{fontSize:26,fontWeight:"800",color:c.foreground}}>{hits.length}</Text>
        <Text style={{color:c.foregroundMuted,fontSize:12,lineHeight:18}}>{caption}</Text>
        {label === "已解决" && <View accessibilityRole="progressbar" accessibilityLabel="解决率" accessibilityValue={{now:rate,min:0,max:100}}
          style={{height:6,borderRadius:6,backgroundColor:withAlpha(main,0.16),marginTop:"auto"}}>
          <View style={[{height:6,width:`${rate}%`,borderRadius:6},gradient(theme,colors,{angle:90})]}/>
        </View>}
      </Pressable>;
    })}
  </View>;
}

function Dot({color}:{color:string}) {
  return <View style={{width:8,height:8,borderRadius:4,backgroundColor:color}}/>;
}

function HealthChart({theme,reports,days}: Pick<SummaryProps,"theme"|"reports"> & {days:number}) {
  const c = theme.colors;
  const counts = (rows:Report[]) => health.map(h => rows.filter(r=>r.health===h).length);
  const now = new Date();
  const columns = Array.from({length:days},(_,i) => {
    const date = new Date(now.getFullYear(),now.getMonth(),now.getDate()-days+1+i);
    const rows = reports.filter(r => new Date(r.at).toDateString() === date.toDateString());
    return {date:localTime(date, "day"), values:counts(rows), total:rows.length};
  });
  const peak = Math.max(1,...columns.map(d=>d.total));
  return <>
    <View style={row}>{counts(reports).map((n,i) => <View key={i} style={{...row,gap:4}}>
      <Dot color={hue(theme,healthColors[i])}/>
      <Text style={{color:c.foregroundMuted,fontSize:12}}>{healthNames[i]} {n} · {percent(n,reports.length)}%</Text>
    </View>)}</View>
    <View style={{flexDirection:"row",alignItems:"flex-end",height:132,gap:days===7 ? 6 : 2,borderBottomWidth:1,borderColor:c.border}}>
      {columns.map(({date,values,total}) => <View key={date} accessibilityLabel={date+" "+values.map((v,i)=>healthNames[i]+v).join(" ")}
        style={{flex:1,alignItems:"center",minWidth:0,gap:4}}>
        {days===7 && !!total && <Text style={{fontSize:11,color:c.foregroundMuted}}>{total}</Text>}
        <View style={{width:"100%",maxWidth:32,overflow:"hidden",borderTopLeftRadius:5,borderTopRightRadius:5}}>
          {values.map((n,i)=><View key={i} style={{height:100*n/peak,backgroundColor:hue(theme,healthColors[i])}}/>)}
        </View>
      </View>)}
    </View>
    <View style={{flexDirection:"row",justifyContent:"space-between"}}>
      {columns.map(({date},i) => (i % (days===7 ? 1 : 5) === 0 || i===days-1) &&
        <Text key={date} style={{fontSize:11,color:c.foregroundMuted}}>{date}</Text>)}
    </View>
  </>;
}

function categoryLook(name:string) {
  if (/错误|失败/.test(name)) return ["CircleX","red"] as const;
  if (/重复|循环/.test(name)) return ["Repeat","orange"] as const;
  if (/效率/.test(name)) return ["Gauge","amber"] as const;
  if (/协作|沟通/.test(name)) return ["Network","violet"] as const;
  return ["BadgeCheck","blue"] as const;
}

function Breakdown({theme,reports,wide,days,select}:SummaryProps & {days:number}) {
  const c = theme.colors;
  const muted = {color:c.foregroundMuted,fontSize:12};
  const all = reports.flatMap(r=>r.issues.filter(i=>i.state!=="误判").map(i=>({...i,report:r})));
  const pending = all.filter(i=>i.state==="仍存在").sort((a,b)=>severity.indexOf(a.priority)-severity.indexOf(b.priority));
  const categories = [...new Set(all.map(i=>i.category))].map(name=>({name,items:all.filter(i=>i.category===name)}))
    .sort((a,b)=>b.items.length-a.items.length);
  const latest = bySource(reports).map(id=>reports.filter(r=>r.source===id).reduce((a,b)=>a.at>b.at?a:b))
    .filter(r=>r.health!=="健康" || pending.some(i=>i.report.source===r.source));
  const distribution = projects(reports).map(name=>({name,items:reports.filter(r=>r.project===name)}))
    .sort((a,b)=>b.items.length-a.items.length);
  const [more,setMore] = useState(false);
  const [agents,setAgents] = useState(false);
  const link = {flexDirection:"row",alignItems:"center",gap:9,paddingVertical:4} as const;
  return <>
    <View style={pair(wide)}>
      <Card theme={theme} title="报告健康度" color="green" icon="HeartPulse" style={half(wide)}>
        <HealthChart {...{theme,reports,days}}/>
      </Card>
      <Card theme={theme} title="问题类型" color="violet" icon="Shapes" style={half(wide)}>
        {categories.map(({name,items})=>{
          const [icon,tone] = categoryLook(name);
          const count = items.filter(i=>i.state==="仍存在").length;
          return <View key={name} style={{gap:7}}>
            <View style={row}>
              <Icon name={icon} size={15} color={hue(theme,tone)}/>
              <Text style={{flexGrow:1,flexShrink:1,color:c.foreground,fontWeight:"600"}}>{name}</Text>
              <Text style={muted}>{items.length} 个 · 待处理 {count}{items.length>count && " · 已解决 "+(items.length-count)}</Text>
            </View>
            <View style={{height:7,flexDirection:"row",borderRadius:5,overflow:"hidden",backgroundColor:c.surface2}}>
              {severity.map((level,i)=>{
                const n = items.filter(issue=>issue.priority===level).length;
                return <View key={level} accessibilityLabel={level+" "+n} style={{width:`${100*n/categories[0].items.length}%`,
                  backgroundColor:i===2 ? withAlpha(hue(theme,tone),0.35) : hue(theme,priorityColors[i])}}/>;
              })}
            </View>
          </View>;
        })}
        <Text style={muted}>条形按严重程度着色：红 高 · 琥珀 中 · 浅色 低</Text>
      </Card>
    </View>
    <View style={pair(wide)}>
      {!!pending.length && <Card theme={theme} title="待处理的问题" icon="ListTodo" color="pink" style={half(wide)}>
        {pending.slice(0,more ? undefined : 5).map((issue,i)=><Pressable key={i} accessibilityRole="button" style={link} onPress={()=>select(issue.report.id)}>
          <Dot color={hue(theme,priorityColors[severity.indexOf(issue.priority)])}/>
          <View style={{flex:1,gap:5}}>
            <Text numberOfLines={2} style={{color:c.foreground,lineHeight:20}}>{issue.detail}</Text>
            <Text numberOfLines={1} style={muted}>{issue.category} · {issue.report.title} · {issue.report.project}</Text>
          </View>
          <Icon name="ChevronRight" size={14} color={c.foregroundMuted}/>
        </Pressable>)}
        {pending.length>5 && <Button theme={theme} size="sm" label={more?"收起":"查看全部 "+pending.length+" 条"} onPress={()=>setMore(!more)}/>}
      </Card>}
      {!!latest.length && <Card theme={theme} title="需要关注的 Agent" icon="Bot" color="blue" style={half(wide)}>
        {latest.slice(0,agents ? undefined : 5).map(r=>{
          const open = pending.filter(i=>i.report.source===r.source);
          return <Pressable key={r.source} accessibilityRole="button" style={link} onPress={()=>select(r.id)}>
          <Dot color={hue(theme,healthColors[health.indexOf(r.health)])}/>
          <View style={{flex:1,gap:5}}>
            <Text numberOfLines={1} style={{color:c.foreground,fontWeight:"600"}}>{r.title}</Text>
            <Text numberOfLines={1} style={muted}>{r.project} · {reports.filter(a=>a.source===r.source).length} 份报告 · {relativeTime(r.at)}</Text>
          </View>
          <Badge theme={theme} tone={open.some(i=>i.priority==="高")?"red":open.length?"amber":"green"}
            label={open.length?open.length+" 待处理":"已处理"}/>
        </Pressable>})}
        {latest.length>5 && <Button theme={theme} size="sm" label={agents?"收起":"查看全部 "+latest.length+" 个 Agent"} onPress={()=>setAgents(!agents)}/>}
      </Card>}
    </View>
    {distribution.length>1 && <Card theme={theme} title="项目" icon="FolderGit2" color="cyan">
      {distribution.map(({name,items})=>{
        const blocked = items.filter(r=>r.health==="受阻").length;
        const open = pending.filter(i=>i.report.project===name);
        return <View key={name} style={{...row,paddingVertical:7,borderBottomWidth:1,borderBottomColor:c.border}}>
          <Text numberOfLines={1} style={{flex:1,color:c.foreground,fontWeight:"700"}}>{name}</Text>
          <Text style={muted}>{items.length} 份报告</Text>
          {!!blocked && <Badge theme={theme} tone="red" label={"阻塞 "+blocked}/>}
          <Badge theme={theme} tone={open.some(i=>i.priority==="高")?"red":open.length?"amber":"green"} label={"待处理 "+open.length}/>
        </View>;
      })}
    </Card>}
  </>;
}

type ActionProps = Pick<Common,"theme"|"reports"|"select"|"change"|"compose"> & {advice:Advice};
const undecided = (item:Advice["items"][number]) => item.state!=="已完成" && item.state!=="忽略";
const benefitLabels = new Map([["高","高收益"],["中","中收益"],["低","小收益"],["小","小收益"]]);
const costs = new Map([["小","小改动"],["低","小改动"],["中","中等投入"],["大","大工程"],["高","大工程"]]);
const scopes = new Map([["规范指令","写进说明"],["协作流程","调整流程"],["代码改进","改代码"],["项目配置","项目配置"],["工具补充","补工具"]]);
const scopeIcons = new Map([["写进说明","ScrollText"],["调整流程","Workflow"],["改 Profile","SlidersHorizontal"],
  ["项目配置","FolderCog"],["改代码","Code"],["补工具","Wrench"]]);

function Action({theme,advice,index,reports,select,change,compose,expanded,toggle}:ActionProps & {
  index:number; expanded:boolean; toggle:()=>void;
}) {
  const [showRule,setShowRule] = useState(false);
  const toast = useToast();
  const c = theme.colors;
  const item = advice.items[index];
  const benefit = benefitLabels.get(item.benefit) ?? item.benefit;
  const scope = scopes.get(item.type) ?? item.type;
  const colors = benefit==="高收益" ? ["pink","orange"] as const : benefit==="小收益" ? ["gray","gray"] as const : ["violet","blue"] as const;
  const why = item.why || item.detail || item.action;
  const tint = hue(theme,colors[0]);
  const rule = item.instruction || item.rule;
  const task = item.task || item.action+"\n"+rule;
  const steps = item.steps?.length ? item.steps : why===item.action ? [] : [item.action];
  const state = item.state ?? "待处理";
  const copy = (text:string,message:string) => void copyText(text).then(()=>toast.show(message),()=>toast.error("复制失败"));
  const line = {flexDirection:"row",alignItems:"center",gap:9} as const;
  const body = {color:c.foreground,lineHeight:22};
  return <View style={[{opacity:undecided(item)?1:0.62,borderWidth:1,borderRadius:16,borderColor:withAlpha(tint,0.27),overflow:"hidden"},
    gradient(theme,[withAlpha(tint,isDarkTheme(theme)?0.16:0.08),withAlpha(hue(theme,colors[1]),0.02)])]}>
    <Pressable accessibilityRole="button" accessibilityLabel={item.theme} accessibilityState={{expanded}} onPress={toggle}
      style={{...line,padding:13,alignItems:"flex-start"}}>
      <View style={[{width:28,height:28,borderRadius:10,alignItems:"center",justifyContent:"center"},gradient(theme,colors)]}>
        <Text style={{color:"#ffffff",fontSize:16,fontWeight:"800"}}>{index+1}</Text>
      </View>
      <View style={{flex:1,minWidth:0,gap:7}}>
        <Text style={{...body,fontSize:14,fontWeight:"800",textDecorationLine:state==="忽略"?"line-through":"none"}}>{item.theme}</Text>
        <View style={{...row,gap:5}}>
          <Badge theme={theme} tone={colors[0]} label={benefit} solid={benefit==="高收益"}/>
          <Badge theme={theme} tone="cyan" label={costs.get(item.cost) ?? item.cost}/>
          <Badge theme={theme} tone="violet" label={scope} icon={scopeIcons.get(scope)}/>
          {state!=="待处理" && <Badge theme={theme} tone={state==="已完成"?"green":state==="忽略"?"gray":"teal"}
            icon={state==="已完成"?"CircleCheckBig":state==="忽略"?"EyeOff":"ThumbsUp"} label={state==="忽略"?"已忽略":state}/>}
        </View>
        {!expanded && <Text numberOfLines={2} style={{color:c.foregroundMuted,fontSize:13,lineHeight:19}}>{why}</Text>}
      </View>
      <Icon name={expanded?"ChevronUp":"ChevronDown"} size={17} color={tint}/>
    </Pressable>
    {expanded && <View style={{gap:12,paddingHorizontal:14,paddingBottom:14}}>
      <Text selectable style={body}>{why}</Text>
      {steps.map((step,i)=><View key={i} style={{...line,alignItems:"flex-start"}}>
        <Text style={{color:hue(theme,colors[0],"text"),fontWeight:"700",lineHeight:22}}>{i+1}.</Text>
        <Text style={{...body,flex:1}}>{step}</Text>
      </View>)}
      <View style={{gap:10,padding:11,borderRadius:10,backgroundColor:hue(theme,"violet","soft")}}>
        <Pressable style={line} accessibilityRole="button" accessibilityState={{expanded:showRule}} onPress={()=>setShowRule(!showRule)}>
          <Icon name="Code" size={15} color={hue(theme,"violet","text")}/>
          <Text style={{flex:1,fontWeight:"700",fontFamily:"monospace",color:hue(theme,"violet","text")}}>可以写进 AGENTS.md / CLAUDE.md</Text>
          <Icon name={showRule?"ChevronUp":"ChevronDown"} size={14} color={hue(theme,"violet","text")}/>
        </Pressable>
        {showRule && <Text selectable style={{...body,fontSize:13,fontFamily:"monospace",color:hue(theme,"violet","text")}}>{rule}</Text>}
      </View>
      {!!item.projects?.length && <Text style={{color:c.foregroundMuted,fontSize:12}}>涉及项目：{item.projects.join("、")}</Text>}
      {item.refs.map(id=>{
        const r = reports.find(report=>report.id===id);
        const priority = severity.find(p=>r?.issues.some(i=>i.state!=="误判" && i.priority===p));
        return <Pressable key={id} style={line} disabled={!r} accessibilityRole="button" onPress={()=>select(id)}>
          <Dot color={priority?hue(theme,priorityColors[severity.indexOf(priority)]):c.foregroundMuted}/>
          <Text numberOfLines={1} style={{flex:1,color:r?hue(theme,"blue","text"):c.foregroundMuted,fontSize:13}}>
            {r?"整份报告："+r.title:"原始片段未保留"}
          </Text>
          {r && <Icon name="ChevronRight" size={14} color={c.foregroundMuted}/>}
        </Pressable>;
      })}
      <View style={{...row,borderTopWidth:1,borderColor:c.border,paddingTop:12}}>
        <Button theme={theme} size="sm" label="复制指令" icon="Copy" tone="violet" onPress={()=>copy(rule,"指令已复制")}/>
        <Button theme={theme} size="sm" label="交给 Agent" icon="Rocket" tone="pink" onPress={()=>compose(advice.id,task,true)}/>
        <Button theme={theme} size="sm" label="复制任务" icon="ClipboardCopy" variant="ghost" onPress={()=>copy(task,"任务已复制")}/>
      </View>
      <View>
        <Segmented theme={theme} size="sm" accessibilityLabel={"建议 "+(index+1)+" 的处理状态"} value={state}
          options={decisions.map(value=>({value,label:value==="已采纳"?"采纳":value}))}
          onChange={value=>change({op:"decide",id:advice.id,index,state:value})}/>
      </View>
    </View>}
  </View>;
}

function Suggestions(props:ActionProps & {wide:boolean}) {
  const {theme,advice,wide} = props;
  const c = theme.colors;
  const all = advice.items.map((item,index)=>({item,index}));
  const pending = all.filter(({item})=>undecided(item));
  const [filter,setFilter] = useState<"待处理"|"全部">("待处理");
  const [selected,setSelected] = useState<number>();
  const shown = filter==="待处理" ? pending : all;
  const expanded = selected===-1 ? -1 : shown.find(x=>x.index===selected)?.index ?? pending[0]?.index ?? shown[0]?.index;
  const repeats = advice.themes?.length ? advice.themes : advice.items.filter(i=>i.trend==="反复").map(i=>i.theme);
  const notes = [
    {title:"做得好的",color:"green",icon:"Trophy",lines:advice.wins},
    {title:"需要盯住",color:"pink",icon:"Eye",lines:advice.watch},
  ] as const;
  return <>
    <Card theme={theme} title="建议" color="amber" icon="Lightbulb"
      trailing={<Segmented theme={theme} size="sm" accessibilityLabel="建议筛选" value={filter} options={[
        {value:"待处理",label:`待处理 ${pending.length}`},{value:"全部",label:`全部 ${all.length}`}]}
        onChange={v=>{setFilter(v);setSelected(undefined);}}/>}>
      {!!advice.detail && <Text style={{color:c.foregroundMuted,lineHeight:21}}>{advice.detail}</Text>}
      {!shown.length && <Text style={{color:c.foregroundMuted}}>建议都处理完了　切到「全部」查看已完成和忽略的建议</Text>}
      {shown.map(({index})=><Action key={index} {...props} index={index} expanded={index===expanded}
        toggle={()=>setSelected(expanded===index?-1:index)}/>)}
      <Text style={{color:c.foregroundMuted,fontSize:12}}>{advice.engine}
        {advice.reportCount!=null && " · 读了 "+advice.reportCount+" 份报告"} · {relativeTime(advice.at)}</Text>
    </Card>
    {!!repeats.length && <Card theme={theme} title="反复出现的问题" icon="Radar" color="orange">
      {repeats.map((item,i)=><View key={i} style={{gap:6}}>
        <View style={row}>
          <Badge theme={theme} icon="Repeat" label="反复出现" tone="orange"/>
          <Text style={{flex:1,fontWeight:"600",color:c.foreground}}>{typeof item==="string"?item:item.theme}</Text>
          {typeof item!=="string" && !!item.count && <Badge theme={theme} tone="orange" label={item.count+" 次"}/>}
        </View>
        {typeof item!=="string" && !!item.projects?.length && <Text style={{color:c.foregroundMuted}}>涉及项目：{item.projects.join("、")}</Text>}
        {typeof item!=="string" && !!item.detail && <Text style={{color:c.foregroundMuted,lineHeight:20}}>{item.detail}</Text>}
      </View>)}
    </Card>}
    <View style={pair(wide)}>
      {notes.filter(n=>n.lines?.length).map(({title,color,icon,lines})=><Card key={title} {...{title,color,icon,theme}} style={half(wide)}>
        {lines?.map((text,i)=><View key={i} style={{flexDirection:"row",gap:8,alignItems:"baseline"}}>
          <Text style={{color:hue(theme,color)}}>●</Text><Text style={{flex:1,color:c.foreground,lineHeight:21}}>{text}</Text>
        </View>)}
      </Card>)}
    </View>
  </>;
}

export function Overview({ theme, days, reports, jobs, advice, engine, auto, settings, start, wide, change, select, compose }: Common & {
  days: 7|30; advice?: Advice; engine: string; auto: boolean; settings: () => void;
}) {
  const newer = advice ? reports.filter(r=>r.at>advice.at).length : 0;
  const label = !advice ? "生成建议" : newer ? `更新建议 · ${newer} 份新报告` : "重新生成建议";
  const c = theme.colors;
  const task = jobs.find(j => j.days === days);
  const ready = reports.length >= 2;
  const tokens = reports.reduce((sum,r) => sum + r.tokens, advice?.tokens ?? 0);
  const pending = reports.flatMap(r => r.issues).filter(i => i.state === "仍存在").length;
  const blocked = reports.filter(r=>r.health==="受阻").length;
  const headline = [reports.length+" 份报告覆盖 "+bySource(reports).length+" 个 Agent",
    blocked ? blocked+" 份存在阻塞" : "", pending ? pending+" 个问题待处理" : "没有待处理的问题"].filter(Boolean).join("，");
  return <>
    {!auto && <Banner theme={theme} tone="info" message="自动分析已关闭：新报告只在你手动分析时产生，建议也不会自动更新"
      action={{label:"设置",onPress:settings}}/>}
    <View style={{borderRadius:20, overflow:"hidden", ...gradient(theme,["#14B8A6","#06B6D4","#8B5CF6"],{angle:125})}}>
      <View style={{padding:wide ? 22 : 16,gap:13}}>
        <View style={{flexDirection:"row",alignItems:"center",gap:8}}><Icon name="Sparkles" size={15} color="#ffffff" />
          <Text style={{color:"#ffffff",flex:1,fontSize:13,fontWeight:"700"}}>智能分析总览 · 近 {days} 天</Text>
          {advice && <Text style={{color:"#ffffff",fontSize:11}}>建议写于 {relativeTime(advice.at)}</Text>}
        </View>
        <Text style={{fontSize:wide ? 22 : 18,lineHeight:wide?30:26,fontWeight:"800",color:"#ffffff"}}>
          {!reports.length ? "近 " + days + " 天还没有分析报告" : advice?.summary ?? headline}
        </Text>
        <View style={row}>
          <GlassPill label={auto?"自动分析 开":"自动分析 关"} onPress={settings} icon={auto?"Zap":"PauseCircle"} />
          <GlassPill label={engine.slice(0,24)} onPress={settings} icon="Bot" />
          <GlassPill label="报告" value={reports.length} icon="FileText" />
          {!!tokens && <GlassPill label="分析用量" value={tokens.toLocaleString("zh-CN",{notation:"compact",maximumFractionDigits:1})} icon="Coins" />}
        </View>
        {task && active(task) ? <Progress theme={theme} job={task} change={change} /> :
          <View style={row}>
            <Pressable accessibilityRole="button" accessibilityState={{disabled:!ready}} disabled={!ready}
              onPress={() => change({op:"suggest",days})} style={{flexDirection:"row",alignItems:"center",justifyContent:"center",gap:6,height:38,
                backgroundColor:"#ffffff",borderRadius:19,paddingHorizontal:14,opacity:ready ? 1 : 0.65}}>
              <Icon name="Lightbulb" color="#0E7490" size={16} />
              <Text style={{fontWeight:"700",fontSize:14,lineHeight:20,color:"#0E7490"}}>{label}</Text>
            </Pressable>
            {!ready && <Text style={{color:"#ffffff",fontSize:13}}>至少需要 2 份报告才能写建议</Text>}
          </View>}
        {task?.error && <Text style={{color:"#ffffff"}}>{task.error}</Text>}
      </View>
    </View>
    {!reports.length ? <Card theme={theme} title={`近 ${days} 天还没有分析报告`} color="teal" icon="FileSearch"><View style={{alignItems:"center",paddingVertical:12,gap:12}}>
      <Text style={{color:c.foregroundMuted,textAlign:"center"}}>{auto?"成熟的任务结束后会自动分析；也可以现在挑一个会话分析":"打开自动分析，或挑一个会话手动分析"}</Text>
      {!auto && <Button theme={theme} label="打开自动分析" icon="Zap" onPress={settings}/> }
      <Button theme={theme} label="新建分析" icon="Plus" variant="primary" onPress={() => start()} />
    </View></Card> : <Metrics {...{theme,reports,select,wide}} />}
    {advice ? <Suggestions key={advice.id} {...{theme,wide,advice,reports,select,change,compose}}/> :
      <Card theme={theme} title="建议" color="amber" icon="Lightbulb">
        <Text style={{color:c.foregroundMuted}}>{!ready ? "积累到 2 份以上的分析报告后，就能生成跨 Agent 的改进建议。" : "让分析模型读一遍最近的报告，找出跨 Agent 反复出现的问题，给出可以直接动手的改进：该写进说明的规则、该调整的流程、值得交给 Agent 去修的地方。"}</Text>
      </Card>}
    {!!reports.length && <Breakdown key={days} {...{theme,wide,days,reports,select}}/>}
  </>;
}

function Detail({theme, report:r, open, change, compose, start}: Pick<Common,"theme"|"open"|"change"|"compose"|"start"> & {report:Report}) {
  const toast = useToast();
  const [focus,setFocus] = useState<Report["issues"][number]>();
  const [folded, setFolded] = useState<number[]>([]);
  const c = theme.colors;
  return <Card theme={theme} title={r.title} color="teal" icon="FileText">
    <View style={row}><Badge theme={theme} label={reportHealth(r.health)} tone={healthColors[health.indexOf(r.health)]} />
      <Text style={{color:c.foregroundMuted}}>置信度 {r.confidence}% · {r.issues.length} 项发现 · {relativeTime(r.at)}</Text></View>
    <Text selectable style={{color:c.foreground,fontSize:15,lineHeight:23}}>{r.summary}</Text>
    {r.coverage && <Text style={{color:c.foregroundMuted,fontSize:12}}>
      覆盖 {r.coverage.rows} 条轨迹{r.coverage.limited?"（有限窗口）":""} · {r.coverage.turns} 轮 · {r.coverage.tools} 次工具调用
      {r.incremental && " · 增量跟进 · "+r.coverage.rows+" 条新增"}
    </Text>}
    <View style={row}>
      <Button theme={theme} label="刷新分析" icon="RefreshCw" onPress={() => start(r.source)} />
      <Button theme={theme} label="查看会话" icon="MessageSquare" onPress={()=>open(r.source)}/>
    </View>
    {focus && <Sheet title="定位原始证据" open onClose={() => setFocus(undefined)}>
      <Text style={{color:c.foregroundMuted}}>{r.title} · {focus.turn}</Text>
      {(focus.context ?? [{seq:focus.evidence,text:focus.quote}]).map(entry =>
        <View key={entry.seq} style={{gap:6,padding:12,borderRadius:10,backgroundColor:entry.seq === focus.evidence ? hue(theme,"teal","soft") : c.surface2}}>
          <Text style={{color:c.foregroundMuted}}>#{entry.seq} {entry.seq === focus.evidence ? "· 引用位置" : ""}</Text>
          <Text selectable style={{color:c.foreground,lineHeight:21}}>{entry.seq === focus.evidence ? focus.quote : entry.text}</Text>
        </View>)}
      <Button theme={theme} label="回到会话查看原始证据" onPress={() => open(r.source)} />
    </Sheet>}
    {!!r.issues.length && <Text style={{color:c.foreground,fontWeight:"700",fontSize:16}}>观察与建议</Text>}
    {r.issues.map((issue,index) => <View key={index} style={{gap:10,borderTopWidth:1,borderColor:c.border,paddingTop:12}}>
      <Pressable accessibilityRole="button" accessibilityState={{expanded:!folded.includes(index)}} style={row}
        onPress={() => setFolded(folded.includes(index) ? folded.filter(n => n !== index) : [...folded,index])}>
        <Badge theme={theme} label={issue.priority + "优先级"} tone={issue.priority === "高" ? "danger" : issue.priority === "中" ? "warning" : "info"} />
        <Text style={{flex:1,color:c.foreground,fontWeight:"600"}}>{issue.category}</Text>
        <Icon name={folded.includes(index) ? "ChevronDown" : "ChevronUp"} size={16} color={c.foregroundMuted} />
      </Pressable>
      {!folded.includes(index) && <>
        <Text style={{color:c.foreground,lineHeight:21}}>{issue.detail}</Text>
        <View style={{padding:12,gap:6,borderRadius:10,backgroundColor:c.surface2}}>
          <Text style={{color:c.foregroundMuted,fontSize:12}}>执行轨迹 · #{issue.evidence} · {issue.turn}</Text>
          <Text selectable style={{color:c.foreground,lineHeight:21}}>{issue.quote}</Text>
          <Button theme={theme} label="定位" accessibilityLabel="定位原始证据" icon="Locate" size="sm" onPress={() => setFocus(issue)} />
        </View>
        <Text style={{color:c.foreground,lineHeight:21}}>建议 · {issue.fix}</Text>
        <View style={row}>
          <Segmented theme={theme} size="sm" accessibilityLabel="跟进状态" value={issue.state} options={feedback.map(value => ({value,label:value}))}
            onChange={state => change({op:"feedback",id:r.id,index,state})} />
          <Button theme={theme} label="发给这个 Agent" icon="Send" size="sm" onPress={() => compose(r.id,issue.detail + "\n" + issue.fix,false)} />
        </View>
      </>}
    </View>)}
    {([["值得保留的做法",r.highlights],["下一步",r.next],["分析边界",[r.limits]]] as const).map(([title,lines]) =>
      !!lines.length && <View key={title} style={{gap:4}}><Text style={{color:c.foreground,fontWeight:"700"}}>{title}</Text>
        <Text style={{color:c.foregroundMuted,lineHeight:21}}>{lines.join("\n")}</Text></View>)}
    <View style={row}>
      <Button theme={theme} label="复制分析报告" icon="Copy" size="sm" variant="ghost"
        onPress={()=>void copyText(JSON.stringify(r,null,2)).then(()=>toast.show("分析报告已复制"),()=>toast.error("复制失败，请稍后重试"))}/>
      <Text style={{color:c.foregroundMuted,fontSize:12}}>由 {r.engine} 分析 · {r.tokens} Token</Text>
      {r.child && <Button theme={theme} size="sm" label="打开分析会话" onPress={() => open(r.child!)} />}
    </View>
  </Card>;
}

export function Reports(props: Common & {selected:string; directory:Directory}) {
  const {theme,wide,jobs,reports,selected,directory,start,select,change} = props;
  const c = theme.colors;
  const picked = reports.find(r => r.id === selected);
  const detail = picked ?? (wide ? reports[0] : undefined);
  const panel = detail && <View style={wide && {flex:1,minWidth:0}}><Detail key={detail.id} {...props} report={detail}/></View>;
  return <>
    <View style={{flexDirection:wide ? "row" : "column",gap:14}}>
      {!wide && picked && <Button theme={theme} label="返回分析列表" icon="ChevronLeft" onPress={()=>select("")}/>}
      {!wide && picked && panel}
      <Card theme={theme} title={`${reports.length} 份报告`} color="blue" icon="ListChecks"
        style={wide ? {width:300} : undefined}
        trailing={<Button theme={theme} icon="Plus" variant="primary" label="新建分析" onPress={() => start()} />}>
        {!jobs.length ? <Text style={{color:c.foregroundMuted}}>还没有分析报告　选择轨迹充分的会话，或等成熟任务自动分析</Text> :
          <Text style={{color:c.foregroundMuted}}>{jobs.filter(active).length} 个进行中 · {reports.filter(r=>r.health!=="健康").length} 个值得关注</Text>}
        {jobs.map(job => {
          const report = reports.find(r => r.id === job.id);
          const updated = directory.agents.find(a => a.id === job.source)?.updated;
          const chosen = detail?.id === job.id;
          return <View key={job.id} style={{gap:8,padding:12,borderRadius:12,borderWidth:1,
            backgroundColor:chosen ? hue(theme,"teal","soft") : c.surface1,borderColor:chosen ? hue(theme,"teal") : c.border}}>
            <Pressable accessibilityRole="button" disabled={!report} onPress={() => select(job.id)} style={{gap:6}}>
              <Text style={{color:c.foreground,fontWeight:"700"}}>{job.title}</Text>
              <Text style={{color:c.foregroundMuted,fontSize:12}}>{relativeTime(job.at)} · {job.stage} {report?.project}</Text>
              {report && <View style={row}>
                <Badge theme={theme} label={reportHealth(report.health)} tone={healthColors[health.indexOf(report.health)]} />
                <Text style={{color:c.foreground,fontSize:13}}>{report.issues.length} 项发现 · {report.issues.filter(i => i.state === "仍存在").length} 待处理</Text>
                {!!updated && updated > report.at && <Badge theme={theme} tone="info" label="报告之后又有新执行" />}
              </View>}
              {!!job.error && <Text style={{color:c.statusDanger}}>{job.error}</Text>}
            </Pressable>
            {active(job) && <Progress {...{job,theme,change}} />}
          </View>;
        })}
      </Card>
      {(wide || !picked) && panel}
    </View>
  </>;
}
