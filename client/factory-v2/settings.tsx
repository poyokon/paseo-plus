import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import {
  DEFAULT_FACTORY_V2_SETTINGS,
  FACTORY_V2_SLOTS,
  FACTORY_V2_SLOT_LABELS,
  FactoryV2SettingsSchema,
  factoryV2Settings,
  type FactoryV2ProfileInfo,
  type FactoryV2Settings,
  type FactoryV2Slot,
} from "../../shared/factory-v2";
import { Button, Notice, StatusDot, row } from "../ui/primitives";
import { SettingsFeedback, SettingsPage } from "../ui/settings-page";
import { createUiTokens, fieldStyle, font, space } from "../ui/tokens";
import { patchFactoryV2Settings, slotBindingSummaryV2 } from "./model";
import { factoryV2SettingsRpc, useFactoryV2Feed } from "./store";

const AUTO_SLOT_VALUE = "__auto__";

const SLOT_HINTS: Record<FactoryV2Slot, string> = {
  planner: "负责看代码并整理一份简短方案供你拍板。",
  builder: "负责在独立分支上写改动并跑自动检查。",
  reviewer: "负责独立把关，建议选与写代码不同的模型。",
};

const PREVIEW_TTL_OPTIONS = [
  { value: "30", label: "30 分钟" },
  { value: "60", label: "1 小时" },
  { value: "120", label: "2 小时" },
  { value: "240", label: "4 小时" },
  { value: "480", label: "8 小时" },
];

function formatProfileOptionLabel(profile: FactoryV2ProfileInfo): string {
  const modelPart = [profile.provider, profile.model].filter(Boolean).join("/");
  return modelPart ? `${profile.name} · ${modelPart}` : profile.name;
}

function createV2SettingsQueue(
  onPending: (updater: (current: Partial<FactoryV2Settings>[]) => Partial<FactoryV2Settings>[]) => void,
  onError: (message: string) => void,
) {
  let chain: Promise<void> = Promise.resolve();
  return function enqueue(
    patch: Partial<FactoryV2Settings>,
    persist: (patch: Partial<FactoryV2Settings>) => Promise<boolean>,
  ) {
    onPending((current) => [...current, patch]);
    const task = chain.then(async () => {
      try {
        await persist(patch);
      } catch (error) {
        onError(error instanceof Error ? error.message : "保存设置失败");
      } finally {
        onPending((current) => current.filter((item) => item !== patch));
      }
    });
    chain = task.catch(() => {});
    return task;
  };
}

function RemoteDockerEditor({
  theme,
  values,
  readOnly,
  onSave,
}: {
  theme: PluginSurfaceProps["theme"];
  values: FactoryV2Settings;
  readOnly: boolean;
  onSave(patch: Partial<FactoryV2Settings>): void;
}) {
  const t = createUiTokens(theme);
  const [host, setHost] = useState(values.remoteDockerHost);
  const [domain, setDomain] = useState(values.remotePreviewDomain);
  const [baseDir, setBaseDir] = useState(values.remoteBaseDir);

  const dirty =
    host.trim() !== values.remoteDockerHost ||
    domain.trim() !== values.remotePreviewDomain ||
    baseDir.trim() !== values.remoteBaseDir;

  function commitRemoteFields() {
    if (readOnly || !dirty) return;
    onSave({
      remoteDockerHost: host.trim(),
      remotePreviewDomain: domain.trim(),
      remoteBaseDir: baseDir.trim() || DEFAULT_FACTORY_V2_SETTINGS.remoteBaseDir,
    });
  }

  return (
    <View style={{ gap: space.md, paddingHorizontal: space.md, paddingVertical: space.sm }}>
      <View style={{ gap: space.xs }}>
        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>
          远端 Docker 主机（SSH Host）
        </Text>
        <TextInput
          accessibilityLabel="远端 Docker 主机"
          value={host}
          onChangeText={setHost}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder="例如：dev@docker-box 或 SSH 配置别名"
          placeholderTextColor={t.muted}
          editable={!readOnly}
          style={fieldStyle(theme)}
        />
      </View>

      <View style={{ gap: space.xs }}>
        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>
          远端预览域名
        </Text>
        <TextInput
          accessibilityLabel="远端预览域名"
          value={domain}
          onChangeText={setDomain}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder="例如：preview.example.com"
          placeholderTextColor={t.muted}
          editable={!readOnly}
          style={fieldStyle(theme)}
        />
      </View>

      <View style={{ gap: space.xs }}>
        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>
          远端工作目录
        </Text>
        <TextInput
          accessibilityLabel="远端工作目录"
          value={baseDir}
          onChangeText={setBaseDir}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={DEFAULT_FACTORY_V2_SETTINGS.remoteBaseDir}
          placeholderTextColor={t.muted}
          editable={!readOnly}
          style={fieldStyle(theme)}
        />
      </View>

      <View style={row}>
        <Button
          theme={theme}
          variant="primary"
          size="sm"
          label="保存远端地址"
          disabled={readOnly || !dirty}
          onPress={commitRemoteFields}
        />
        {dirty ? (
          <Button
            theme={theme}
            variant="ghost"
            size="sm"
            label="撤销修改"
            disabled={readOnly}
            onPress={() => {
              setHost(values.remoteDockerHost);
              setDomain(values.remotePreviewDomain);
              setBaseDir(values.remoteBaseDir);
            }}
          />
        ) : null}
      </View>
    </View>
  );
}

export function FactoryV2SettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const t = createUiTokens(theme);
  const settings = useSettings(factoryV2Settings);
  const readRpc = useRpc(factoryV2SettingsRpc.read);
  const feed = useFactoryV2Feed();
  const toast = useToast();
  const [pending, setPending] = useState<Partial<FactoryV2Settings>[]>([]);
  const [showRemoteDocker, setShowRemoteDocker] = useState(false);
  const [enqueue] = useState(() =>
    createV2SettingsQueue(setPending, (message) => toast.error(message)),
  );

  const readOnly = feed.connectionState !== "connected" || Boolean(feed.error);

  async function persistPatch(patch: Partial<FactoryV2Settings>): Promise<boolean> {
    if (readOnly) throw new Error("连接未就绪，暂时无法保存设置");
    const latest = await readRpc({});
    if (latest.status !== "ready") throw new Error(latest.error);
    const next = patchFactoryV2Settings(FactoryV2SettingsSchema.parse(latest.values), patch);
    return settings.save(next, latest.revision);
  }

  function update(patch: Partial<FactoryV2Settings>) {
    if (settings.status !== "ready" || readOnly) return;
    void enqueue(patch, persistPatch);
  }

  const values = pending.reduce<FactoryV2Settings>(
    patchFactoryV2Settings,
    settings.status === "ready" ? settings.values : DEFAULT_FACTORY_V2_SETTINGS,
  );

  const profileOptions = [
    { value: AUTO_SLOT_VALUE, label: "自动匹配（推荐）" },
    ...feed.profiles.map((profile) => ({
      value: profile.id,
      label: formatProfileOptionLabel(profile),
    })),
  ];

  const effectiveBindings: Record<FactoryV2Slot, string | null> = {
    planner: values.slotProfileIds.planner ?? feed.slotBindings.planner ?? null,
    builder: values.slotProfileIds.builder ?? feed.slotBindings.builder ?? null,
    reviewer: values.slotProfileIds.reviewer ?? feed.slotBindings.reviewer ?? null,
  };
  const bindingOverview = slotBindingSummaryV2(feed.profiles, effectiveBindings);

  const feedbackSource =
    settings.status === "invalid"
      ? {
          ...settings,
          async reset() {
            if (readOnly) {
              toast.error("连接未就绪，无法重置设置");
              return false;
            }
            return settings.reset();
          },
        }
      : settings;

  return (
    <SettingsPage theme={theme} layout={layout}>
      {feed.error ? (
        <Notice theme={theme} tone="warning" message={`连接状态异常：${feed.error}`}>
          <Button
            theme={theme}
            size="sm"
            label="立即刷新"
            onPress={() => {
              void feed.refresh();
              void settings.reload();
            }}
          />
        </Notice>
      ) : null}

      {feedbackSource.status !== "ready" ? (
        <SettingsFeedback theme={theme} source={feedbackSource} readOnly={readOnly} />
      ) : (
        <>
          {settings.saveError ? (
            <Notice theme={theme} tone="danger" message={settings.saveError}>
              <Button theme={theme} size="sm" label="重新加载" onPress={() => void settings.reload()} />
            </Notice>
          ) : null}

          <SettingsSection title="模型分配">
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: 2 }}>
              <StatusDot theme={theme} tone={bindingOverview.isDualModel ? "success" : "muted"} size={6} />
              <Text style={{ color: t.muted, fontSize: font.small, flex: 1, lineHeight: 19 }}>
                {bindingOverview.summaryText}
              </Text>
            </View>
            <SettingsCard>
              {FACTORY_V2_SLOTS.map((slot) => {
                const configured = values.slotProfileIds[slot] ?? null;
                const selectValue = configured ?? AUTO_SLOT_VALUE;
                const missingConfigured =
                  configured !== null && !feed.profiles.some((profile) => profile.id === configured);
                const slotOptions = missingConfigured
                  ? [...profileOptions, { value: configured, label: `${configured}（预设不存在）` }]
                  : profileOptions;
                const resolvedProfile = bindingOverview.slots[slot];
                const resolvedHint =
                  configured === null && resolvedProfile
                    ? `当前自动选用：${formatProfileOptionLabel(resolvedProfile)}。${SLOT_HINTS[slot]}`
                    : SLOT_HINTS[slot];
                return (
                  <SettingsSelect
                    key={slot}
                    label={`${FACTORY_V2_SLOT_LABELS[slot]} (${slot})`}
                    hint={resolvedHint}
                    value={selectValue}
                    options={slotOptions}
                    disabled={readOnly}
                    onValueChange={(nextValue) =>
                      update({
                        slotProfileIds: {
                          [slot]: nextValue === AUTO_SLOT_VALUE ? null : nextValue,
                        },
                      })
                    }
                  />
                );
              })}
            </SettingsCard>
          </SettingsSection>

          <SettingsSection title="习惯与清理">
            <SettingsCard>
              <SettingsSwitch
                label="自动打开看板"
                hint="任务启动后自动在工作区旁打开进度面板。"
                value={values.autoOpenPanel}
                disabled={readOnly}
                onValueChange={(value) => update({ autoOpenPanel: value })}
              />
              <SettingsSwitch
                label="完成后自动清理临时目录"
                hint="交付或放弃后自动清理独立工作目录；验收时也可单次覆盖。"
                value={values.cleanupWorktreeOnFinish}
                disabled={readOnly}
                onValueChange={(value) => update({ cleanupWorktreeOnFinish: value })}
              />
            </SettingsCard>
          </SettingsSection>

          <SettingsSection
            title="高级：远端 Docker 测试机（按需）"
            trailing={
              <Button
                theme={theme}
                size="sm"
                variant="ghost"
                icon={showRemoteDocker ? "ChevronUp" : "ChevronDown"}
                expanded={showRemoteDocker}
                label={showRemoteDocker ? "收起" : "展开"}
                onPress={() => setShowRemoteDocker((open) => !open)}
              />
            }
          >
            {showRemoteDocker ? (
              <SettingsCard>
                <SettingsSwitch
                  label="启用远端 Docker 预览与测试"
                  hint="仅在项目 .paseo-factory.json 显式配置 remote-docker 时生效；本地检查始终优先。"
                  value={values.remoteDockerEnabled}
                  disabled={readOnly}
                  onValueChange={(value) => update({ remoteDockerEnabled: value })}
                />
                <RemoteDockerEditor
                  key={`${values.remoteDockerHost}|${values.remotePreviewDomain}|${values.remoteBaseDir}`}
                  theme={theme}
                  values={values}
                  readOnly={readOnly}
                  onSave={update}
                />
                <SettingsSelect
                  label="远端预览保留时长"
                  value={String(values.previewTtlMinutes)}
                  options={PREVIEW_TTL_OPTIONS}
                  disabled={readOnly}
                  onValueChange={(value) => update({ previewTtlMinutes: Number(value) })}
                />
              </SettingsCard>
            ) : (
              <Text style={{ color: t.muted, fontSize: font.small, paddingHorizontal: 2, lineHeight: 19 }}>
                {values.remoteDockerEnabled && values.remoteDockerHost
                  ? `已启用远端 Docker（${values.remoteDockerHost}），点右上角展开修改。`
                  : "默认优先在本机跑检查与预览，仅需远端 Docker 测试机时再展开。"}
              </Text>
            )}
          </SettingsSection>
        </>
      )}
    </SettingsPage>
  );
}
