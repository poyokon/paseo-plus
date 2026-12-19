import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { active, decisions, feedback, health, severity, type Advice, type Command, type Directory, type Job, type Report } from "../../shared/insights";
import { Badge, Button, gradient, hue, isDarkTheme, relativeTime, Segmented, Sheet, Spacer, withAlpha } from "../observatory/kit";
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

const metricLooks = [
  { colors: ["green", "lime"], icon: "CircleCheckBig" },
  { colors: ["amber", "orange"], icon: "TriangleAlert" },
  { colors: ["red", "pink"], icon: "CircleX" },
  { colors: ["violet", "indigo"], icon: "ListTodo" },
] as const;

function Metrics({ theme, reports, select, wide }: Pick<Common,"theme"|"reports"|"select"|"wide">) {
  const issues = reports.flatMap(r => r.issues.filter(i => i.state === "仍存在").map(i => ({...i, report:r})));
  const c = theme.colors;
  const dark = isDarkTheme(theme);
  function bars(values: string[], key: "priority" | "category" | "project" | "title") {
    const ranked = [...new Set(values)].map(name => ({ name, hits: issues.filter(i =>
      (key === "priority" || key === "category" ? i[key] : i.report[key]) === name) }))
      .sort((a,b) => b.hits.length - a.hits.length).slice(0, 5);
    return ranked.map(({name,hits}) => <Pressable key={name} accessibilityRole="button" disabled={!hits.length}
      onPress={() => select(hits[0].report.id)} style={{gap:5}}>
      <View style={row}><Text numberOfLines={1} style={{flex:1,color:c.foreground,fontSize:13}}>{name}</Text>
        <Text style={{color:c.foregroundMuted}}>{hits.length}</Text></View>
      <View style={{height:5,backgroundColor:c.surface2,borderRadius:6}}>
        <View style={{height:5,borderRadius:6,width:`${100 * hits.length / Math.max(1, issues.length)}%`,
          backgroundColor:hue(theme, key === "priority" ? name === "高" ? "red" : name === "中" ? "amber" : "green" : key === "category" ? "violet" : "cyan")}} />
      </View>
    </Pressable>);
  }
  return <>
    <View style={row}>
      {[...health,"待处理问题"].map((key,i) => {
        const hits = i === 3 ? issues.map(x => x.report) : reports.filter(r => r.health === key);
        const { colors, icon } = metricLooks[i];
        const main = hue(theme, colors[0]);
        return <Pressable key={key} accessibilityRole="button" disabled={!hits.length} onPress={() => select(hits[0].id)}
          style={[{ flexGrow: 1, flexBasis: wide ? "22%" : "42%", minWidth: 0, gap: 8, padding: 14,
            borderRadius: 16, borderWidth: 1, borderColor: withAlpha(main, dark ? 0.3 : 0.22) },
            gradient(theme, [withAlpha(main, dark ? 0.24 : 0.12), withAlpha(hue(theme, colors[1]), dark ? 0.06 : 0.03)], { angle: 150 })]}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <IconDisk theme={theme} icon={icon} colors={colors} size={26} />
            <Text style={{ flex: 1, color: c.foregroundMuted, fontWeight: "600" }}>{key}</Text>
          </View>
          <Text style={{ color: c.foreground, fontWeight: "800", fontSize: 26, fontVariant: ["tabular-nums"] }}>{hits.length}</Text>
        </Pressable>;
      })}
    </View>
    {!!issues.length && <View style={{flexDirection:wide ? "row" : "column",gap:12}}>
      <View style={wide && {flex:1,minWidth:0}}><Card theme={theme} title="问题类型 · 严重度" color="violet" icon="PieChart">
        {bars(issues.map(i => i.category),"category")}{bars([...severity],"priority")}
      </Card></View>
      <View style={wide && {flex:1,minWidth:0}}><Card theme={theme} title="需关注 Agent · 项目" color="cyan" icon="Users">
        {bars(issues.map(i => i.report.title),"title")}{bars(issues.map(i => i.report.project),"project")}
      </Card></View>
    </View>}
  </>;
}

export function Overview({ theme, days, reports, jobs, advice, engine, auto, settings, start, wide, change, select, compose }: Common & {
  days: 7|30; advice?: Advice; engine: string; auto: boolean; settings: () => void;
}) {
  const toast = useToast();
  const c = theme.colors;
  const task = jobs.find(j => j.days === days);
  const ready = reports.length >= 2;
  const tokens = reports.reduce((sum,r) => sum + r.tokens, advice?.tokens ?? 0);
  const pending = reports.flatMap(r => r.issues).filter(i => i.state === "仍存在").length;
  return <>
    <View style={{borderRadius:20, overflow:"hidden", ...gradient(theme,["#14B8A6","#06B6D4","#8B5CF6"],{angle:125})}}>
      <View style={{padding:wide ? 26 : 18,gap:16}}>
        <View style={row}><Icon name="Sparkles" size={18} color="#ffffff" />
          <Text style={{color:"#ffffff",fontSize:15,fontWeight:"700"}}>智能分析总览 · 近 {days} 天</Text></View>
        <Text style={{fontSize:wide ? 28 : 22,fontWeight:"800",color:"#ffffff"}}>
          {!reports.length ? "近 " + days + " 天还没有分析报告" : advice?.summary ?? (pending ? pending + " 个问题待处理" : "所有报告均无待处理问题")}
        </Text>
        <View style={row}>
          <GlassPill label="自动分析" value={auto ? "开" : "关"} onPress={settings} icon="Power" />
          <GlassPill label={engine.slice(0,24)} onPress={settings} icon="Cpu" />
          <GlassPill label="报告" value={reports.length} icon="FileText" />
          <GlassPill label="分析用量" value={tokens.toLocaleString() + " Token"} icon="Zap" />
        </View>
        {task && active(task) ? <Progress theme={theme} job={task} change={change} /> :
          <View style={row}>
            <Pressable accessibilityRole="button" accessibilityState={{disabled:!ready}} disabled={!ready}
              onPress={() => change({op:"suggest",days})} style={{...row,backgroundColor:"#ffffff",borderRadius:24,paddingHorizontal:16,minHeight:38,opacity:ready ? 1 : 0.65}}>
              <Icon name="Sparkles" color="#065F46" size={16} />
              <Text style={{fontWeight:"700",color:"#065F46"}}>{advice ? "更新建议" : "生成建议"}</Text>
            </Pressable>
            {!ready && <Text style={{color:"#ffffff",fontSize:13}}>至少需要 2 份报告才能写建议</Text>}
          </View>}
        {task?.error && <Text style={{color:"#ffffff"}}>{task.error}</Text>}
      </View>
    </View>
    {!reports.length ? <Card theme={theme} title="从一份会话复盘开始" color="teal" icon="FileSearch"><View style={{alignItems:"center",paddingVertical:12,gap:12}}>
      <Text style={{color:c.foregroundMuted,textAlign:"center"}}>选择一个会话，查看执行亮点、问题和原始证据。</Text>
      <Button theme={theme} label="新建分析" icon="Plus" variant="primary" onPress={() => start()} />
    </View></Card> : <Metrics {...{theme,reports,select,wide}} />}
    <Card theme={theme} title="跨 Agent 建议" color="amber" icon="Lightbulb">
      {!ready || !advice?.items.length ? <Text style={{color:c.foregroundMuted}}>{!ready ? "积累 2 份报告后，可分析跨会话的共性问题。" : advice ? "本次未发现共性问题。" : "点击生成建议，提取反复出现的问题和改进动作。"}</Text> :
        advice.items.map((item,index) => <View key={index} style={{gap:10}}>
          <View style={row}><Badge theme={theme} tone={item.trend === "改善" ? "success" : "warning"} label={item.trend} />
            <Text style={{flexShrink:1,fontSize:16,fontWeight:"700",color:c.foreground}}>{item.theme}</Text></View>
          <Text style={{color:c.foreground,lineHeight:22}}>{item.action}</Text>
          <Text style={{color:c.foregroundMuted}}>收益 · {item.benefit}　投入 · {item.cost}　类型 · {item.type}</Text>
          <View style={row}>{item.refs.map(id => {
            const r = reports.find(r => r.id === id);
            return <Button key={id} theme={theme} label={r ? "证据 · " + r.title.slice(0,16) : "证据已过期"} disabled={!r}
              tone="info" size="sm" onPress={() => select(id)} />;
          })}</View>
          <Text selectable style={{color:c.foreground,backgroundColor:c.surface2,padding:12,borderRadius:10,lineHeight:21}}>{item.rule}</Text>
          <View style={row}>
            <Button theme={theme} icon="Copy" label="复制规则指令" onPress={() => void copyText(item.rule).then(() => toast.show("已复制，可粘贴到 AGENTS.md"), () => toast.error("复制失败"))} />
            <Button theme={theme} label="交给 Agent" icon="Send" variant="primary" onPress={() => compose(advice.id,item.action + "\n" + item.rule,true)} />
            <Spacer />
            <Segmented theme={theme} size="sm" options={decisions.map(value => ({value,label:value}))} value={item.state ?? ""}
              onChange={state => { if (state) change({op:"decide",id:advice.id,index,state}); }} />
          </View>
        </View>)}
    </Card>
  </>;
}

function Detail({theme, report:r, open, change, compose, start}: Pick<Common,"theme"|"open"|"change"|"compose"|"start"> & {report:Report}) {
  const [focus,setFocus] = useState<Report["issues"][number]>();
  const [folded, setFolded] = useState<number[]>([]);
  const c = theme.colors;
  return <Card theme={theme} title={r.title} color="teal" icon="FileText">
    <View style={row}><Badge theme={theme} label={r.health} tone={r.health === "健康" ? "success" : "warning"} />
      <Text style={{color:c.foregroundMuted}}>置信度 {r.confidence}% · {r.engine} · {r.incremental ? "增量跟进" : "完整复盘"}</Text></View>
    <Text selectable style={{color:c.foreground,fontSize:15,lineHeight:23}}>{r.summary}</Text>
    <View style={row}>
      <Button theme={theme} label="跟进分析" icon="Plus" onPress={() => start(r.source)} />
      {r.child && <Button theme={theme} label="查看分析会话" onPress={() => open(r.child!)} />}
    </View>
    {([["亮点",r.highlights],["下一步动作",r.next],["局限性",[r.limits]]] as const).map(([title,lines]) =>
      <View key={title} style={{gap:4}}><Text style={{color:c.foreground,fontWeight:"700"}}>{title}</Text>
        <Text style={{color:c.foregroundMuted,lineHeight:21}}>{lines.join("\n") || "暂无"}</Text></View>)}
    {focus && <Sheet title="轨迹定位" open onClose={() => setFocus(undefined)}>
      <Text style={{color:c.foregroundMuted}}>{r.title} · {focus.turn}</Text>
      {(focus.context ?? [{seq:focus.evidence,text:focus.quote}]).map(entry =>
        <View key={entry.seq} style={{gap:6,padding:12,borderRadius:10,backgroundColor:entry.seq === focus.evidence ? hue(theme,"teal","soft") : c.surface2}}>
          <Text style={{color:c.foregroundMuted}}>#{entry.seq} {entry.seq === focus.evidence ? "· 引用位置" : ""}</Text>
          <Text selectable style={{color:c.foreground,lineHeight:21}}>{entry.seq === focus.evidence ? focus.quote : entry.text}</Text>
        </View>)}
      <Button theme={theme} label="打开原会话" onPress={() => open(r.source)} />
    </Sheet>}
    <Text style={{color:c.foreground,fontWeight:"700",fontSize:16}}>问题发现 · {r.issues.length}</Text>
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
          <Text style={{color:c.foregroundMuted,fontSize:12}}>原始轨迹证据 · #{issue.evidence} · {issue.turn}</Text>
          <Text selectable style={{color:c.foreground,lineHeight:21}}>{issue.quote}</Text>
          <Button theme={theme} label="定位证据" icon="Locate" size="sm" onPress={() => setFocus(issue)} />
        </View>
        <Text style={{color:c.foreground,lineHeight:21}}>改进建议 · {issue.fix}</Text>
        <View style={row}>
          <Segmented theme={theme} size="sm" value={issue.state} options={feedback.map(value => ({value,label:value}))}
            onChange={state => change({op:"feedback",id:r.id,index,state})} />
          <Button theme={theme} label="发给这个 Agent" icon="Send" size="sm" onPress={() => compose(r.id,issue.detail + "\n" + issue.fix,false)} />
        </View>
      </>}
    </View>)}
  </Card>;
}

export function Reports(props: Common & {selected:string; directory:Directory}) {
  const {theme,wide,jobs,reports,selected,directory,start,select,change} = props;
  const c = theme.colors;
  const picked = reports.find(r => r.id === selected);
  const detail = picked ?? reports[0];
  const panel = detail && <View style={wide && {flex:1,minWidth:0}}><Detail key={detail.id} {...props} report={detail}/></View>;
  return <>
    <View style={{flexDirection:wide ? "row" : "column",gap:14}}>
      {!wide && picked && panel}
      <Card theme={theme} title={`分析任务 · ${jobs.length}`} color="blue" icon="ListChecks"
        style={wide ? {width:300} : undefined}
        trailing={<Button theme={theme} icon="Plus" variant="primary" label="新建分析" onPress={() => start()} />}>
        {!jobs.length && <Text style={{color:c.foregroundMuted}}>暂无分析任务</Text>}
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
                <Badge theme={theme} label={report.health} tone={report.health === "健康" ? "success" : "warning"} />
                <Text style={{color:c.foreground,fontSize:13}}>{report.issues.length} 个问题 · {report.issues.filter(i => i.state === "仍存在").length} 未解决</Text>
                {!!updated && updated > report.at && <Badge theme={theme} tone="info" label="有新活动" />}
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
