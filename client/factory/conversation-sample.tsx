import type { PluginTheme } from "@getpaseo/plugin";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import { FactoryRunSchema } from "../../shared/factory";
import { Button, row } from "../ui/primitives";
import { font, space } from "../ui/tokens";
import { ConversationCard } from "./conversation-card";
import { conversationSampleStore, FactoryStoreProvider } from "./store";

const agentId = "sample-reader";
const workspaceId = "sample-library";
const runId = "sample-library-card";

function makeSample() {
  const now = Date.now();
  const at = new Date(now).toISOString();
  const goal = "读者能检索、借阅并归还图书";
  const acceptance = ["按书名检索可借图书", "登记借阅并更新库存", "查看借阅记录和应还日期", "归还后重新开放借阅"];
  const files = [
    { path: "catalog.ts", status: "M", insertions: 32, deletions: 8 },
    { path: "loans.ts", status: "M", insertions: 60, deletions: 11 },
    { path: "reader.ts", status: "M", insertions: 26, deletions: 4 },
    { path: "loans.test.ts", status: "A", insertions: 64, deletions: 0 },
  ];
  return FactoryRunSchema.parse({
    id: runId, originAgentId: agentId, originWorkspaceId: workspaceId,
    projectId: workspaceId, projectName: "library-demo", workspaceId, workspaceName: "图书馆示例",
    cwd: "/sample-library", branch: "factory/sample-library",
    title: "图书馆 MVP、读者借阅记录与图书归还闭环（一期）",
    requirement: goal, requirementRevision: 2, phase: "review", status: "ready", stopAt: "preview",
    createdAt: new Date(now - 79 * 60_000).toISOString(), updatedAt: at,
    plan: {
      goal, summary: goal, steps: acceptance, acceptance, nonGoals: ["跨馆调拨", "预约排队"],
      stopConditions: ["完成借还闭环即停止"],
      items: acceptance.map((criterion, index) => ({ id: "M" + (index + 1), criterion, state: "verified" })),
    },
    build: { summary: "完成图书借还闭环", changedFiles: files.map(file => file.path), commitSha: null, at },
    diffStats: {
      files, fileCount: files.length,
      insertions: files.reduce((sum, file) => sum + file.insertions, 0),
      deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    },
    checkRuns: [{ id: "sample-test", command: "npm test", kind: "test", exitCode: 0,
      passed: 1360, failed: 0, durationMs: 1500, summary: "1360 passed", logUrl: null, at, source: "local-host" }],
    review: { verdict: "approved", summary: "四项验收通过", blockers: [], advisories: [], unverified: [], commitSha: null, at },
    preview: { status: "ready", url: "https://library.invalid", source: "local-host", note: null, updatedAt: at },
  });
}

export function ConversationSample({ theme, onBack }: { theme: PluginTheme; onBack(): void }) {
  const [notice, setNotice] = useState(false);
  const store = useMemo(() => conversationSampleStore(makeSample(), () => setNotice(true)), []);
  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: space.md, alignItems: "center" }}>
      <View style={{ width: "100%", maxWidth: 740, gap: space.sm }}>
        <View style={row}>
          <Button theme={theme} size="sm" icon="ChevronLeft" label="返回工厂" onPress={onBack} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small, flexShrink: 1 }}>
            {notice ? "合成示例 · 操作已拦截，未发送请求" : "合成示例 · 仅供预览，操作不会生效"}
          </Text>
        </View>
        <FactoryStoreProvider store={store}>
          <ConversationCard agentId={agentId} workspaceId={workspaceId} runId={runId} theme={theme} />
        </FactoryStoreProvider>
      </View>
    </ScrollView>
  );
}
