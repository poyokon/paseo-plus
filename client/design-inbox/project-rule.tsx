import type { PluginTheme } from "@getpaseo/plugin";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import { scope, suggestion, type Change, type Material, type Project, type Preference, type ProjectRule } from "../../shared/design-visual";
import { Button, row } from "../ui/primitives";
import { createUiTokens, fieldStyle, font, space } from "../ui/tokens";

const fields = { problem: "问题", advice: "建议", condition: "适用条件", check: "验收检查" };
export function ProjectEditor({ theme, item, projects, busy, profiles, change }: {
  profiles?: Preference[]; theme: PluginTheme; item: Material; projects: Project[]; busy: boolean; change(input: Change): void;
}) {
  const { id, rule, ignored } = item;
  const t = createUiTokens(theme);
  const [mode, setMode] = useState<"view" | "edit" | "preview">("view");
  const { problem, advice, condition, check } = item.observation!;
  const original = { problem, advice, condition, check };
  const [draft, setDraft] = useState(original);
  const [projectId, choose] = useState("");
  const [component, setComponent] = useState<ProjectRule["component"]>("侧栏");
  const [platform, setPlatform] = useState<ProjectRule["platform"]>("插件");
  const editing = !rule && mode === "edit";
  const preview = !rule && mode === "preview";
  const content = rule?.draft ?? (editing || preview ? draft : original);
  const target = rule?.projectId ?? projectId;
  const density = profiles?.find(p => p.projectId === projectId && !p.paused)?.density;
  const name = projects.find(p => p.id === target)?.name;
  const text = { color: t.foreground, fontSize: font.body };
  const muted = { color: t.muted, fontSize: font.small };
  const button = { theme, disabled: busy, size: "sm" as const };
  return <View style={{ gap: space.md }}>
    {(rule || preview) && <>
      <Text style={{ ...text, fontWeight: "600" }}>{rule ? rule.paused ? "已暂停" : "已采纳" : "预览应用"} · v1 · {id.slice(0, 12)}</Text>
      <Text selectable style={muted}>仅限 {name}（{target}） · {rule?.platform ?? platform} · {rule?.component ?? component}</Text>
    </>}
    {(Object.keys(fields) as (keyof typeof fields)[]).map(key => <View key={key} style={{ gap: space.xs }}>
      <Text style={muted}>{fields[key]}</Text>
      {editing ? <TextInput multiline accessibilityLabel={fields[key]} style={fieldStyle(theme)} value={draft[key]}
        maxLength={300} editable={!busy} onChangeText={value => setDraft({ ...draft, [key]: value })} /> :
        <Text selectable style={text}>{content[key]}</Text>}
    </View>)}
    {rule ? rule.paused ? <Button {...button} label="恢复后续任务选用" disabled={busy || !name} onPress={() => change({ id, action: "resume" })} /> : <Button {...button} label="暂停后续任务选用" onPress={() => change({ id, action: "pause" })} /> :
      ignored ? <Button {...button} label="恢复候选" onPress={() => change({ id, action: "restore" })} /> :
      editing ? <>
        <Text style={muted}>{projects.length ? "选择项目" : "请先在宿主中添加项目"}</Text>
        <View style={row}>{projects.map(p => <Button key={p.id} {...button} label={p.name} selected={projectId === p.id}
          onPress={() => choose(p.id)} />)}</View>
        <Text style={muted}>平台与组件</Text>
        <View style={row}>{scope.shape.platform.options.map(v => <Button key={v} {...button} label={v} selected={platform === v}
          onPress={() => setPlatform(v)} />)}</View>
        <View style={row}>{scope.shape.component.options.map(v => <Button key={v} {...button} label={v} selected={component === v}
          onPress={() => setComponent(v)} />)}</View>
        {!suggestion.safeParse(draft).success && <Text style={muted}>各项需单行填写 5–300 字。</Text>}
        <View style={row}>
          <Button {...button} label="取消" onPress={() => setMode("view")} />
          <Button {...button} label="预览应用" variant="primary" disabled={busy || !name || !suggestion.safeParse(draft).success}
            onPress={() => { setDraft(suggestion.parse(draft)); setMode("preview"); }} />
        </View>
      </> : preview ? <>
        {density && <Text style={text}>此项目偏好{density}列表，建议核对行距和触控区域。此提示不会自动修改规则。</Text>}
        <Text style={muted}>请核对审美偏好、适用范围及冲突。确认后，建议、适用条件与检查项将发送给相关项目的工厂岗位。</Text>
        <View style={row}>
          <Button {...button} label="取消" onPress={() => setMode("view")} />
          <Button {...button} label="返回修改" onPress={() => setMode("edit")} />
          <Button {...button} label="确认采纳" variant="primary" disabled={busy || !name}
            onPress={() => change({ id, action: "confirm", projectId, platform, component, draft })} />
        </View>
      </> : <View style={row}>
        <Button {...button} label="忽略候选" onPress={() => change({ id, action: "ignore" })} />
        <Button {...button} label="修改与采纳" onPress={() => { setDraft(original); choose(""); setMode("edit"); }} />
      </View>}
  </View>;
}
