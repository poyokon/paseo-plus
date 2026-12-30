import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useLayoutEffect, useRef, useState } from "react";
import { Image, Text, View } from "react-native";
import { favorites, type Bookmark, type LessonId } from "../../shared/design-visual";
import { Button, Card } from "../ui/primitives";
import { createUiTokens, font, learningLayout as layout, radius, space, stroke } from "../ui/tokens";
import { covers } from "./art";
import { lessons } from "./cases";
import { between, Heading, Target, type Canvas } from "./layout";
import { Sample } from "./sample";

export function useReading() {
  const update = useRpc(favorites);
  const [ids, set] = useState<LessonId[]>();
  const [failed, fail] = useState(false);
  const [busy, lock] = useState(false);
  const writing = useRef(false);
  async function refresh(change?: Bookmark) {
    if (writing.current) return;
    writing.current = true;
    lock(true);
    try { set(await update({ change })); fail(false); }
    catch { fail(true); }
    finally { lock(false); writing.current = false; }
  }
  useLayoutEffect(() => { void refresh(); }, []);
  return { ids, busy, failed, refresh };
}
export type Reading = ReturnType<typeof useReading>;

export function Save({ theme, reading, index }: { theme: PluginTheme; reading: Reading; index: number }) {
  const lesson = lessons[index];
  const saved = reading.ids?.includes(lesson.id);
  return <Button theme={theme} label="" size="sm" icon={saved ? "BookmarkCheck" : "Bookmark"}
    selected={saved} accessibilityLabel={(saved ? "取消收藏" : "收藏案例") + " · " + lesson.title}
    disabled={!reading.ids || reading.busy || reading.failed}
    onPress={() => void reading.refresh({ lesson: lesson.id, saved: !saved })} />;
}

export function Grid({ theme, width, entries, reading, open }: Canvas & {
  entries: typeof lessons; reading: Reading; open(index: number): void;
}) {
  const t = createUiTokens(theme);
  const columns = width < layout.single ? 1 : width < layout.wide ? 2 : 3;
  const lines = Math.ceil(entries.length / columns);
  return <View style={{ gap: space.xl }}>
    {Array.from({ length: lines }, (_, line) => <View key={line} style={{ flexDirection: "row", gap: space.lg + space.xs }}>
      {Array.from({ length: columns }, (_, i) => {
        const entry = entries[line * columns + i];
        return entry ? <View key={entry.id} style={{ flex: 1, minWidth: 0 }}>
          <Target label={entry.title} onPress={() => open(entry.index)} style={{ gap: space.sm }}>
            <Image source={{ uri: covers[entry.index] }} style={{ width: "100%", aspectRatio: 400 / 196, borderRadius: radius.large }} />
            <Text style={{ color: t.muted, marginTop: space.sm, fontSize: font.small }}>{entry.kind}　·　{entry.minutes} 分钟</Text>
            <Text style={{ color: t.foreground, fontSize: font.body, fontWeight: "700", lineHeight: font.heading }}>{entry.title}</Text>
            <Text style={{ color: t.muted, fontSize: font.small, lineHeight: font.heading }}>{entry.summary}</Text>
          </Target>
          <View style={{ position: "absolute", right: space.sm, top: space.sm, backgroundColor: t.surface1, borderRadius: radius.medium }}>
            <Save theme={theme} reading={reading} index={entry.index} />
          </View>
        </View> : <View key={i} style={{ flex: 1 }} />;
      })}
    </View>)}
  </View>;
}

export function Lesson({ theme, width, index, reading, back }: Canvas & {
  index: number; reading: Reading; back(): void;
}) {
  const t = createUiTokens(theme);
  const entry = lessons[index];
  const [clicked, toggle] = useState(false);
  const narrow = width < layout.single;
  const text = { color: t.foreground, fontSize: font.body, lineHeight: space.xl };
  return <>
    <View style={between}>
      <Button theme={theme} label="返回上一页" variant="ghost" size="sm" icon="ArrowLeft" onPress={back} />
      <Save theme={theme} reading={reading} index={index} />
    </View>
    <Text style={{ ...text, color: t.accent }}>内置案例　 /　{entry.kind}</Text>
    <Heading theme={theme} title={entry.title} subtitle={entry.summary} />
    {index === 0 ? <Card theme={theme} style={{ gap: space.lg, borderWidth: stroke.thin, borderColor: t.border }}>
      <View style={between}>
        <Text style={{ ...text, fontWeight: "700" }}>同一个操作，两种结果</Text>
        <Button theme={theme} label={clicked ? "回到点击前" : "打开草稿"} variant="primary"
          icon={clicked ? "Undo2" : "Pencil"} onPress={() => toggle(!clicked)} />
      </View>
      <View style={{ flexDirection: narrow ? "column" : "row", gap: space.lg }}>
        {[true, false].map(before => <View key={String(before)} style={{ gap: space.md, flex: narrow ? undefined : 1 }}>
          <Text style={{ ...text, color: before ? t.danger : t.accent }}>{before ? "修改前 · 隐藏正在编辑的条目" : "修改后 · 保留选中态"}</Text>
          <Sample theme={theme} clicked={clicked} before={before} />
          {clicked && <Text style={{ ...text, color: t.muted }}>{before ? "草稿被过滤，下一条话题向上跳了一行。" : "草稿留在原处，点击后只改变选中态。"}</Text>}
        </View>)}
      </View>
    </Card> : <Image source={{ uri: covers[index] }} style={{ width: "100%", maxWidth: 720, alignSelf: "center",
      aspectRatio: 400 / 196, borderRadius: radius.large }} />}
    <Text style={{ ...text, fontSize: font.heading, fontWeight: "700" }}>可以复用的原则</Text>
    <Text selectable style={{ ...text, borderLeftColor: t.accent, borderLeftWidth: stroke.thin * 2, paddingLeft: space.lg }}>{entry.principle}</Text>
    <Text style={{ ...text, fontWeight: "700" }}>自己试一试</Text>
    <Text selectable style={text}>{entry.practice}</Text>
  </>;
}
