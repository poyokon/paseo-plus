import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, Markdown, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  formatMultiQuestionHeading,
  parseChoicesBlock,
  type NormalizedChoiceOption,
  type NormalizedChoiceQuestion,
  type NormalizedChoicesSpec,
  type QuickChoicesBlockData,
  type QuickChoicesTextData,
} from "../../shared/quick-choices";
import { Badge, Button, Card, row } from "../ui/primitives";
import { createUiTokens, fieldStyle, font, radius, space } from "../ui/tokens";
import {
  buildFormSubmission,
  buildImmediateOptionSubmission,
  buildImmediateOtherSubmission,
  buildQuickChoicesStorageKey,
  canSubmitImmediateOther,
  canSubmitQuickChoices,
  countAnsweredQuestions,
  createQuickChoicesState,
  formatRawChoicesFallbackMarkdown,
  isImmediateSingleSelectSpec,
  readSubmittedChoice,
  runQuickChoicesSubmission,
  setChoiceOtherOpen,
  setChoiceOtherText,
  toggleChoiceOption,
  type QuickChoicesInteractionState,
  type QuickChoicesSubmissionBuild,
} from "./model";

function ChoiceOptionRow({
  theme,
  option,
  mode,
  immediate,
  selected,
  pending,
  disabled,
  onPress,
}: {
  theme: PluginTheme;
  option: NormalizedChoiceOption;
  mode: NormalizedChoiceQuestion["mode"];
  immediate: boolean;
  selected: boolean;
  pending: boolean;
  disabled: boolean;
  onPress(): void;
}) {
  const t = createUiTokens(theme);
  const highlighted = selected || pending;
  const keyBg = highlighted ? t.accent : t.surface2;
  const keyColor = highlighted ? t.accentForeground : t.foreground;

  return (
    <Pressable
      accessibilityRole={mode === "multi" ? "checkbox" : immediate ? "button" : "radio"}
      accessibilityState={{
        disabled,
        selected,
        checked: mode === "multi" ? selected : undefined,
        busy: pending,
      }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: space.md,
        minHeight: 44,
        borderRadius: radius.medium,
        paddingHorizontal: space.md,
        paddingVertical: space.sm,
        backgroundColor: highlighted ? t.accentSoft : t.surface0,
        borderWidth: t.stroke.thin,
        borderColor: highlighted ? t.accent : t.border,
        opacity: disabled ? 0.55 : pressed ? 0.76 : 1,
      })}
    >
      <View
        style={{
          minWidth: 26,
          height: 26,
          borderRadius: radius.small,
          paddingHorizontal: space.xs,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: keyBg,
          flexShrink: 0,
        }}
      >
        <Text style={{ color: keyColor, fontSize: font.small, fontWeight: "700" }}>
          {option.key}
        </Text>
      </View>

      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ ...row, gap: space.xs }}>
          <Text style={{ color: t.foreground, fontSize: font.body, fontWeight: "600", flexShrink: 1 }}>
            {option.label}
          </Text>
          {option.recommended ? <Badge theme={theme} tone="info" label="推荐" /> : null}
        </View>
        {option.description ? (
          <Text style={{ color: t.muted, fontSize: font.small, lineHeight: 18 }}>
            {option.description}
          </Text>
        ) : null}
      </View>

      {immediate ? (
        pending ? (
          <Text style={{ color: t.accent, fontSize: font.small, fontWeight: "600", flexShrink: 0 }}>
            发送中…
          </Text>
        ) : (
          <Icon name="SendHorizontal" size={15} color={highlighted ? t.accent : t.muted} />
        )
      ) : mode === "multi" ? (
        <View
          style={{
            width: 20,
            height: 20,
            borderRadius: 5,
            borderWidth: t.stroke.thin,
            borderColor: selected ? t.accent : t.border,
            backgroundColor: selected ? t.accent : "transparent",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          {selected ? <Icon name="Check" size={13} color={t.accentForeground} /> : null}
        </View>
      ) : (
        <View
          style={{
            width: 20,
            height: 20,
            borderRadius: 10,
            borderWidth: t.stroke.thin,
            borderColor: selected ? t.accent : t.border,
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          {selected ? (
            <View
              style={{
                width: 10,
                height: 10,
                borderRadius: 5,
                backgroundColor: t.accent,
              }}
            />
          ) : null}
        </View>
      )}
    </Pressable>
  );
}

function ChoicesCardContent({
  spec,
  code,
  stateKey,
  agentId,
  theme,
}: {
  spec: NormalizedChoicesSpec;
  code: string;
  stateKey: string;
  agentId: string;
  theme: PluginTheme;
}) {
  const paseo = usePaseo();
  const toast = useToast();
  const t = createUiTokens(theme);

  const [syncedKey, setSyncedKey] = useState(stateKey);
  const [syncedCode, setSyncedCode] = useState(code);
  const [state, setState] = useState<QuickChoicesInteractionState>(() =>
    createQuickChoicesState(readSubmittedChoice(stateKey)),
  );
  const inFlightRef = useRef(false);

  if (syncedKey !== stateKey || syncedCode !== code) {
    setSyncedKey(stateKey);
    const sameBlock = syncedCode === code;
    if (!sameBlock) {
      setSyncedCode(code);
      inFlightRef.current = false;
      setState(createQuickChoicesState(readSubmittedChoice(stateKey)));
    } else if (
      !state.submitting &&
      state.submittedSummary === null &&
      Object.keys(state.answers).length === 0 &&
      !Object.values(state.otherOpen).some(Boolean)
    ) {
      const stored = readSubmittedChoice(stateKey);
      if (stored !== null) {
        setState(createQuickChoicesState(stored));
      }
    }
  }

  const sendReply = useCallback(
    async (reply: string) => {
      await paseo.agents.ref(agentId).send(reply);
    },
    [paseo, agentId],
  );

  const dispatchSubmission = useCallback(
    (submission: QuickChoicesSubmissionBuild) => {
      void runQuickChoicesSubmission({
        storageKey: stateKey,
        submission,
        inFlight: inFlightRef,
        applyState: (updater) => setState(updater),
        send: sendReply,
        onError: (message) => toast.error(message),
      });
    },
    [sendReply, stateKey, toast],
  );

  const immediateSingle = isImmediateSingleSelectSpec(spec);
  const submitted = state.submittedSummary !== null;
  const locked = state.submitting || submitted;
  const answered = countAnsweredQuestions(spec, state.answers);
  const formReady = canSubmitQuickChoices(spec, state);
  const immediateOtherReady = canSubmitImmediateOther(spec, state);
  const inputStyle = fieldStyle(theme);

  const handleOptionPress = (question: NormalizedChoiceQuestion, option: NormalizedChoiceOption) => {
    if (locked) return;
    if (immediateSingle) {
      dispatchSubmission(buildImmediateOptionSubmission(spec, state, option.key));
      return;
    }
    setState((current) => toggleChoiceOption(spec, current, question.id, option.key));
  };

  const handleSubmitImmediateOther = () => {
    if (locked) return;
    dispatchSubmission(buildImmediateOtherSubmission(spec, state));
  };

  const handleSubmitForm = () => {
    if (locked) return;
    dispatchSubmission(buildFormSubmission(spec, state));
  };

  const showHeader = true;

  return (
    <Card
      theme={theme}
      compact
      style={{
        marginVertical: space.xs,
        borderWidth: t.stroke.thin,
        borderColor: submitted ? t.tint(t.success) : t.border,
        gap: space.md,
      }}
    >
      {showHeader ? (
        <View style={{ ...row, justifyContent: "space-between", alignItems: "center" }}>
          <View style={{ ...row, flex: 1, minWidth: 0, gap: space.sm }}>
            <Icon name="ListChecks" size={16} color={submitted ? t.success : t.accent} />
            <Text
              style={{
                color: t.foreground,
                fontSize: font.title,
                fontWeight: "700",
                flexShrink: 1,
              }}
            >
              {spec.title ?? (immediateSingle ? "快捷选项" : spec.questions.length > 1 ? "请选择" : "可多选")}
            </Text>
          </View>
          {submitted ? (
            <Badge theme={theme} tone="success" icon="Check" label="已提交" />
          ) : spec.questions.length > 1 ? (
            <Badge theme={theme} tone="muted" label={`已答 ${answered.answered}/${answered.total}`} />
          ) : immediateSingle ? (
            <Text style={{ color: t.muted, fontSize: font.small }}>点击即发送</Text>
          ) : (
            <Badge theme={theme} tone="info" label="多选" />
          )}
        </View>
      ) : null}

      {submitted && state.submittedSummary ? (
        <View
          style={{
            borderRadius: radius.medium,
            padding: space.md,
            backgroundColor: t.tint(t.success),
            gap: space.xs,
          }}
        >
          <View style={{ ...row, gap: space.xs }}>
            <Icon name="CheckCircle2" size={14} color={t.success} />
            <Text style={{ color: t.success, fontSize: font.small, fontWeight: "700" }}>
              已提交选择
            </Text>
          </View>
          <Text selectable style={{ color: t.foreground, fontSize: font.body, lineHeight: 20 }}>
            {state.submittedSummary}
          </Text>
        </View>
      ) : null}

      <View style={{ gap: space.md }}>
        {spec.questions.map((question, qIndex) => {
          const answer = state.answers[question.id];
          const selectedSet = new Set(answer?.selectedKeys ?? []);
          const otherText = answer?.otherText ?? "";
          const otherExpanded = Boolean(state.otherOpen[question.id]) || otherText.length > 0;
          const questionTitle =
            spec.questions.length > 1
              ? `${qIndex + 1}. ${formatMultiQuestionHeading(question.title, qIndex)}`
              : question.title;

          return (
            <View key={question.id} style={{ gap: space.sm }}>
              {questionTitle ? (
                <View style={{ ...row, justifyContent: "space-between", gap: space.xs }}>
                  <Text
                    style={{
                      color: t.foreground,
                      fontSize: font.body,
                      fontWeight: "600",
                      flexShrink: 1,
                    }}
                  >
                    {questionTitle}
                  </Text>
                  {question.mode === "multi" && spec.questions.length > 1 ? (
                    <Badge theme={theme} tone="info" label="多选" />
                  ) : null}
                </View>
              ) : null}

              <View style={{ gap: space.xs }}>
                {question.options.map((option) => (
                  <ChoiceOptionRow
                    key={option.key}
                    theme={theme}
                    option={option}
                    mode={question.mode}
                    immediate={immediateSingle}
                    selected={selectedSet.has(option.key)}
                    pending={state.submitting && state.pendingOptionKey === option.key}
                    disabled={locked}
                    onPress={() => handleOptionPress(question, option)}
                  />
                ))}
              </View>

              {question.allowOther && !submitted ? (
                otherExpanded ? (
                  <View
                    style={{
                      gap: space.sm,
                      padding: space.sm,
                      borderRadius: radius.medium,
                      backgroundColor: t.surface0,
                      borderWidth: t.stroke.thin,
                      borderColor: t.border,
                    }}
                  >
                    <View style={{ ...row, justifyContent: "space-between" }}>
                      <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>
                        其他（自定义输入）
                      </Text>
                      {otherText.length === 0 ? (
                        <Pressable
                          accessibilityRole="button"
                          disabled={locked}
                          onPress={() =>
                            setState((current) => setChoiceOtherOpen(spec, current, question.id, false))
                          }
                          hitSlop={6}
                        >
                          <Text style={{ color: t.muted, fontSize: font.small }}>收起</Text>
                        </Pressable>
                      ) : null}
                    </View>
                    <TextInput
                      value={otherText}
                      editable={!locked}
                      placeholder="输入你的补充或自定义选项…"
                      placeholderTextColor={t.muted}
                      onChangeText={(nextText) =>
                        setState((current) => setChoiceOtherText(spec, current, question.id, nextText))
                      }
                      style={{
                        ...inputStyle,
                        minHeight: 40,
                      }}
                    />
                    {immediateSingle ? (
                      <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
                        <Button
                          theme={theme}
                          variant="primary"
                          size="sm"
                          label={state.submitting ? "发送中…" : "提交"}
                          disabled={!immediateOtherReady}
                          busy={state.submitting}
                          onPress={handleSubmitImmediateOther}
                        />
                      </View>
                    ) : null}
                  </View>
                ) : (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ disabled: locked }}
                    disabled={locked}
                    onPress={() =>
                      setState((current) => setChoiceOtherOpen(spec, current, question.id, true))
                    }
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: space.sm,
                      minHeight: 38,
                      borderRadius: radius.medium,
                      paddingHorizontal: space.md,
                      paddingVertical: space.xs,
                      borderWidth: t.stroke.thin,
                      borderColor: t.border,
                      backgroundColor: "transparent",
                      opacity: locked ? 0.48 : pressed ? 0.72 : 1,
                    })}
                  >
                    <Icon name="PenLine" size={14} color={t.muted} />
                    <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>
                      其他（自定义输入）
                    </Text>
                  </Pressable>
                )
              ) : null}
            </View>
          );
        })}
      </View>

      {!immediateSingle && !submitted ? (
        <View
          style={{
            ...row,
            justifyContent: "space-between",
            paddingTop: space.xs,
            borderTopWidth: t.stroke.thin,
            borderTopColor: t.border,
          }}
        >
          <Text style={{ color: t.muted, fontSize: font.small }}>
            {spec.questions.length > 1
              ? answered.answered > 0
                ? `已回答 ${answered.answered} / ${answered.total} 题`
                : "请至少完成一项选择"
              : formReady
                ? "已就绪，点击提交发送"
                : "请选择至少一项或填写其他"}
          </Text>
          <Button
            theme={theme}
            variant="primary"
            size="sm"
            label={state.submitting ? "提交中…" : spec.submitLabel}
            disabled={!formReady}
            busy={state.submitting}
            onPress={handleSubmitForm}
          />
        </View>
      ) : null}
    </Card>
  );
}

export function QuickChoicesBlockItem({
  agentId,
  item,
  timestamp,
  theme,
}: PluginTimelineItemProps<QuickChoicesBlockData>) {
  const { code, complete, fenceIndex, messageId } = item.data;
  const parsed = useMemo(() => (complete ? parseChoicesBlock(code) : null), [code, complete]);
  const stateKey = buildQuickChoicesStorageKey(agentId, messageId, timestamp, fenceIndex);

  if (!complete) {
    const t = createUiTokens(theme);
    return (
      <Card
        theme={theme}
        compact
        style={{
          marginVertical: space.xs,
          borderWidth: t.stroke.thin,
          borderColor: t.border,
        }}
      >
        <View style={{ ...row, gap: space.sm }}>
          <Icon name="ListChecks" size={15} color={t.muted} />
          <Text style={{ color: t.muted, fontSize: font.small }}>正在生成选项…</Text>
        </View>
      </Card>
    );
  }

  if (!parsed || !parsed.ok) {
    return (
      <View testID="assistant-message">
        <Markdown>{formatRawChoicesFallbackMarkdown(code)}</Markdown>
      </View>
    );
  }

  return (
    <ChoicesCardContent
      spec={parsed.spec}
      code={code}
      stateKey={stateKey}
      agentId={agentId}
      theme={theme}
    />
  );
}

export function QuickChoicesTextItem({
  item,
}: PluginTimelineItemProps<QuickChoicesTextData>) {
  return (
    <View testID="assistant-message">
      <Markdown>{item.data.text}</Markdown>
    </View>
  );
}
