import { type PluginSurfaceProps, usePaseo, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  Loading, ScrollView, SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Text } from "react-native";
import {
  autoReviewSettings, readReviews, reviewReasons, REVIEW_MODEL, reviewEffort, reviewModelId, type AutoReviewSettings,
} from "../shared/auto-review";

const efforts = { minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra High" };
const backends = { guardian: "原生 Guardian", model: "自选模型", fallback: "已回退到自选模型" };

const kinds = { inspect: "本地检查", test: "测试", push: "推送", pr: "新建 PR", tabs: "标签页", models: "模型列表", providers: "提供商列表", command: "命令执行", tool: "工具调用", other: "其他" };
const verification = { git: "Git 发布目标", file: "本地文件或目录", workspace: "工作区" };
const decisions = { allow: "允许一次", deny: "拒绝一次", manual: "留人工" };
const risks = { low: "低风险", medium: "中风险", high: "高风险", critical: "严重风险", unknown: "风险未定" };

function History({ hostId }: { hostId: string }) {
  const read = useRpc(readReviews);
  const history = useQuery({
    queryKey: ["paseo-plus", "review-history", hostId],
    queryFn: () => read({}),
    retry: false,
    gcTime: 0,
  });
  return (
    <SettingsSection title="最近审核">
      <SettingsCard>
        <SettingsAction
          label={history.isError ? "无法读取记录" : history.data?.length ? "本机最近 50 条" : "暂无记录"}
          hint="仅在内存保存，卸载后清空。会话和轮次按首次审核顺序编号。"
          actionLabel="刷新"
          disabled={history.isFetching}
          onPress={() => void history.refetch()}
        />
        {history.data?.map((entry, index) => (
          <SettingsRow
            key={index}
            label={[kinds[entry.kind], entry.reason === "unknown" ? "未确认" : entry.reason === "canceled" ? "已取消" : decisions[entry.decision], risks[entry.risk]].join(" · ")}
            hint={(entry.backend ? backends[entry.backend] + " · " : "") + new Date(entry.time).toLocaleString() + " · 会话 " + entry.session + " / 轮次 " + entry.turn + " · " + reviewReasons[entry.reason] +
              (entry.verified ? " · 已核对" + verification[entry.verified] + "，参考 " + entry.turns + " 轮指令和 " + entry.checks + " 条工具摘要" : "") +
              (entry.unverifiedChecks ? "，其中 " + entry.unverifiedChecks + " 条未核实工作目录" : "")}
          />
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}

export function AutoReviewSettingsScreen({ host, layout, theme }: PluginSurfaceProps) {
  const settings = useSettings(autoReviewSettings);
  const paseo = usePaseo();
  const catalog = useQuery({
    queryKey: ["paseo-plus", "review-models", host.id],
    queryFn: async () => {
      const { models } = await paseo.providers.listModels("codex");
      return models?.filter((model) => model.isSelectable !== false && reviewModelId.safeParse(model.id).success) ?? [];
    },
    staleTime: 60_000,
    retry: false,
  });
  if (settings.status === "loading") return <Loading />;
  if (settings.status !== "ready") {
    const invalid = settings.status === "invalid";
    return (
      <SettingsSection title="自动审批">
        <SettingsCard>
          <SettingsAction
            label="无法读取设置，保留人工确认"
            error={settings.saveError ?? settings.error}
            actionLabel={invalid ? "恢复默认并启用" : "重试"}
            disabled={settings.saving}
            onPress={() => void (invalid ? settings.reset() : settings.reload())}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const { values, revision, saving } = settings;
  const fontSize = (theme as { fontSize?: { sm?: number } }).fontSize?.sm ?? 13;
  const models = catalog.data ?? [];
  const options = models.map(({ id, label }) => ({ value: id, label: label || id }));
  for (const id of [values.model, REVIEW_MODEL]) {
    if (!options.some((entry) => entry.value === id)) options.push({ value: id, label: id });
  }
  function supportedEfforts(id: string) {
    const supported = models.find((model) => model.id === id)?.thinkingOptions;
    return reviewEffort.options.filter((value) => !supported?.length || supported.some((option) => option.id === value));
  }
  const supported = supportedEfforts(values.model);
  const save = (changes: Partial<AutoReviewSettings>) => void settings.save({ ...values, ...changes }, revision);

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        alignSelf: "center", width: "100%", maxWidth: 720, gap: 18, padding: layout.compact ? 14 : 24,
      }}
    >
      <SettingsSection title="自动审批">
        <SettingsCard>
          <SettingsSwitch
            label="Gemini Auto"
            hint="仅处理本机 Antigravity 的 Gemini Auto 会话中新增的待审批请求。关闭后由你确认。"
            value={values.enabled}
            disabled={saving}
            onValueChange={(enabled) => save({ enabled })}
          />
          <SettingsSwitch
            label="放行明确授权的高风险操作"
            hint="开启后，在交互式 Gemini Auto 会话中，仅当审核后端判定允许且用户明确授权（high）时自动放行高风险（high）操作；严重风险（critical）、非明确授权、工厂后台任务与凭据读取仍留人工。"
            value={values.allowExplicitHighRisk}
            disabled={saving}
            onValueChange={(allowExplicitHighRisk) => save({ allowExplicitHighRisk })}
          />
          <SettingsRow label="审批范围" hint="覆盖 Gemini Auto 会话中的常规命令与工具请求，工厂单独启用按阶段审核后也包含 Plan 等模式。由审核后端基于对话意图与风险放行低/中风险操作；开启上方开关后也可放行明确授权的高风险操作，严重风险、偏离意图或涉及凭据读取的请求留人工或拒绝。每次只回复当前请求，不修改永久白名单。" />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="审核后端">
        <SettingsCard>
          <SettingsSelect<AutoReviewSettings["backend"]>
            label="审核方式"
            hint="原生模式由 Codex 管理审核模型。自选模式使用下方配置。"
            value={values.backend}
            options={[{ value: "guardian", label: backends.guardian }, { value: "model", label: backends.model }]}
            disabled={saving}
            onValueChange={(backend) => save({ backend })}
          />
          {values.backend === "guardian" ? (
            <SettingsSwitch
              label="不兼容时使用备选模型"
              hint="仅在原生接口明确不支持或列表工具无法映射时回退。拒绝、超时和结果不明不会换模型重审。关闭后不兼容请求留给你处理。"
              value={values.fallback}
              disabled={saving}
              onValueChange={(fallback) => save({ fallback })}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
      {values.backend === "model" || values.fallback ? (
        <SettingsSection title={values.backend === "guardian" ? "备选模型 · Codex CLI" : "自选模型 · Codex CLI"}>
          <SettingsCard>
            <SettingsSelect
              label="审批模型"
              value={values.model}
              options={options}
              disabled={saving}
              onValueChange={(model) => {
                const available = supportedEfforts(model);
                const effort = available.includes(values.effort) ? values.effort
                  : available.includes("medium") ? "medium" : available[0];
                if (effort) save({ model, effort });
              }}
            />
            <SettingsSelect
              label="推理强度"
              value={values.effort}
              options={Array.from(new Set([...supported, values.effort])).map((value) => ({ value, label: efforts[value] }))}
              disabled={saving}
              onValueChange={(effort) => save({ effort })}
            />
            {!catalog.isPending && !models.some((model) => model.id === values.model) ? (
              <SettingsAction
                label="未在本机模型列表中找到当前选项"
                hint="请检查 Codex CLI 登录状态。不会自动切换模型。"
                actionLabel="刷新列表"
                disabled={catalog.isFetching}
                onPress={() => void catalog.refetch()}
              />
            ) : null}
          </SettingsCard>
        </SettingsSection>
      ) : null}
      {settings.saveError ? <Text style={{ color: theme.colors.statusDanger }}>{settings.saveError}</Text> : null}
      <Text style={{ color: theme.colors.foregroundMuted, fontSize, lineHeight: 20 }}>
        设置自动保存。符合条件的请求会将最近几轮用户指令、工具结果摘要、操作参数、工作目录和必要的 Git 信息发送给当前审核后端，消耗 Codex 配额。检测到真实凭据或私钥读取、严重风险、未开启放行的高风险、授权不清、超时或审核失败时保留人工确认。审批期间仍可手动处理。本轮连续拒绝 3 次或最近 50 次中拒绝 10 次后，余下请求转人工。
      </Text>
      <History hostId={host.id} />
    </ScrollView>
  );
}
