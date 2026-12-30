import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { preferences, type Density, type Preference } from "../../shared/design-visual";
import { Badge, Button, Card, Notice, row } from "../ui/primitives";
import { createUiTokens, font, learningLayout as layout, radius, space, stroke } from "../ui/tokens";
import { Heading, Target, between, type Canvas } from "./layout";
import type { useMaterials } from "./library";
import { Sample } from "./sample";

export function usePreferences() {
  const request = useRpc(preferences);
  const [profiles, set] = useState<Preference[]>();
  const [error, fail] = useState("");
  const [busy, lock] = useState(false);
  const active = useRef(false);
  async function refresh(change?: Preference) {
    if (active.current) return false;
    active.current = true;
    lock(true);
    try {
      set(await request({ change }));
      fail("");
      return true;
    } catch {
      fail(change ? "偏好可能已变更，保存未确认。请重读后核对。" : "无法读取偏好，请重试。");
      return false;
    } finally {
      active.current = false;
      lock(false);
    }
  }
  useLayoutEffect(() => { void refresh(); }, []);
  return { profiles, busy, error, refresh };
}

export function Preferences({ theme, width, visual, model }: Canvas & {
  visual: ReturnType<typeof useMaterials>; model: ReturnType<typeof usePreferences>;
}) {
  const { profiles, refresh, busy, error } = model;
  const [projectId, scope] = useState<string | null>(null);
  const [choosing, show] = useState(false);
  const [picked, pick] = useState<Density>();
  const projects = visual.data?.projects ?? [];
  const current = profiles?.find(p => p.projectId === projectId);
  const project = projects.find(p => p.id === projectId);
  const name = projectId ? project?.name ?? "项目不可用" : "仅推荐";
  const selected = picked ?? current?.density;
  const draft = picked && (picked !== current?.density || current.paused);
  const disabled = !profiles || busy || !!error || !!(projectId && (!project || visual.error));
  const wide = width >= layout.wide;
  const phone = width < layout.single;
  const t = createUiTokens(theme);
  const text = { color: t.muted, fontSize: font.body, lineHeight: space.xl };
  const title = { color: t.foreground, fontSize: font.heading, fontWeight: "700" as const };
  const line = { borderTopColor: t.border, borderTopWidth: stroke.thin, paddingTop: space.lg };
  const box = { padding: phone ? space.lg : space.xl, gap: space.lg, borderColor: t.border, borderWidth: stroke.thin };
  function choose(id: string | null) {
    scope(id);
    pick(undefined);
    show(false);
  }
  async function save(change: Preference) {
    if (await refresh(change)) pick(undefined);
  }
  return <>
    <Heading theme={theme} title="我的审美" subtitle="用具体案例表达喜好。确认后只用于对应范围的推荐，不写入项目规则。" />
    {!!error && <Notice theme={theme} message={error} tone="warning">
      <Button theme={theme} label="重读偏好" disabled={busy} onPress={() => { pick(undefined); void refresh(); }} />
    </Notice>}
    <View style={{ flexDirection: wide ? "row" : "column", alignItems: wide ? "flex-start" : "stretch", gap: space.xl }}>
      <Card theme={theme} style={{ ...box, flex: wide ? 2.35 : undefined }}>
        <View style={between}>
          <Text style={title}>你更喜欢哪种列表？</Text>
          <Badge theme={theme} label="布局密度" />
        </View>
        <Text style={text}>内容和字号保持一致，只调整条目之间的距离。</Text>
        <View style={{ flexDirection: phone ? "column" : "row", gap: space.lg }}>
          {(["紧凑", "宽松"] as const).map(density => {
            const active = density === selected;
            return <Target label={density + "列表"} key={density} selected={active} disabled={busy}
              onPress={() => pick(density)} style={{ flex: phone ? undefined : 1, gap: space.sm }}>
              <View style={{ padding: space.xs, borderRadius: radius.large, borderWidth: stroke.thin,
                borderColor: active ? t.accent : "transparent", backgroundColor: active ? t.accentSoft : undefined }}>
                <Sample theme={theme} tight={density === "紧凑"} />
              </View>
              <View style={{ ...row, justifyContent: "center" }}>
                {active && <Icon name="Check" color={t.accent} size={font.body} />}
                <Text style={{ ...text, color: active ? t.accent : t.muted }}>{density === "紧凑" ? "紧凑 · 更多信息" : "宽松 · 更多留白"}</Text>
              </View>
            </Target>;
          })}
        </View>
        <View style={{ ...between, ...line }}>
          <View style={{ ...row, maxWidth: "100%" }}>
            <Text style={text}>影响范围</Text>
            <Button theme={theme} label={name} size="sm" icon={choosing ? "ChevronUp" : "ChevronDown"}
              expanded={choosing} disabled={busy} onPress={() => show(!choosing)} />
          </View>
          <Button theme={theme} label="确认偏好" variant="primary" size="sm" disabled={disabled || choosing || !draft}
            onPress={() => picked && void save({ density: picked, projectId, paused: false, revision: current?.revision ?? 0 })} />
        </View>
        {choosing && <View style={row}>
          <Button theme={theme} label="仅推荐" size="sm" selected={!projectId} onPress={() => choose(null)} />
          {projects.map(p => <Button key={p.id} theme={theme} size="sm" label={p.name} selected={projectId === p.id}
            onPress={() => choose(p.id)} />)}
          {visual.error ? <Button theme={theme} label="重读项目" onPress={visual.retry} /> :
           !visual.data ? <ActivityIndicator color={t.accent} /> :
           !projects.length && <Text style={text}>当前宿主暂无可选项目。</Text>}
        </View>}
      </Card>
      <Card theme={theme} style={{ ...box, flex: wide ? 1 : undefined }}>
        <View style={row}>
          <Icon name="Heart" color={t.accent} size={font.title} />
          <Text style={{ ...text, color: t.accent }}>偏好档案</Text>
        </View>
        {current ? <>
          <Text style={title}>{current.density}的列表{current.paused ? " · 已暂停" : ""}</Text>
          <Text style={text}>适用范围 · {name}</Text>
          <Button theme={theme} label={current.paused ? "恢复此偏好" : "暂停此偏好"} disabled={disabled || choosing}
            onPress={() => void save({ ...current, paused: !current.paused })} />
        </> : profiles ? <Text style={text}>此范围还没有确认过偏好。</Text> : !error && <ActivityIndicator color={t.accent} />}
        {profiles?.filter(p => p.projectId !== projectId).map(p => {
          const target = projects.find(project => project.id === p.projectId);
          return <Button key={p.projectId ?? ""} theme={theme} size="sm" variant="ghost" disabled={busy || !!p.projectId && !target}
            label={[p.projectId ? target?.name || "项目不可用" : "仅推荐", p.density, p.paused ? "已暂停" : ""].filter(Boolean).join(" · ")}
            onPress={() => choose(p.projectId)} />;
        })}
        <View style={{ ...line, gap: space.sm }}>
          <Text style={{ ...title, fontSize: font.title }}>使用边界</Text>
          <Text style={text}>仅推荐会调整发现页案例顺序。指定项目后，只在该项目的采纳预览中提示偏好，项目规范和可访问性要求优先。</Text>
        </View>
      </Card>
    </View>
    <Text style={title}>等待你判断</Text>
    <Text style={text}>{draft ? name + " · " + picked + "列表尚未确认，离开本页会放弃选择。" :
      profiles ? "暂无待判断的偏好。点选上方列表可比较效果。" : "等待偏好档案载入。"}</Text>
  </>;
}
