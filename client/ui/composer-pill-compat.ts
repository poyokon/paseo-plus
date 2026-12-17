import type { ComponentType } from "react";
import type {
  PluginClientContext,
  PluginComposer,
  PluginComposerFocusOptions,
  PluginHostProps,
  PluginIcon,
  PluginOpenScreenInput,
} from "@getpaseo/plugin/client";
import * as PaseoUi from "@getpaseo/plugin/client/ui";
import type { ToastApi } from "@getpaseo/plugin/client/ui";

export interface DeclarativeComposerPillProps {
  icon?: PluginIcon;
  label: string;
  title?: string;
  disabled?: boolean;
  onPress(): void | Promise<void>;
}

export interface ComposerPillPopoverProps extends PluginHostProps {
  workspaceId: string;
  agentId?: string;
  close(): void;
  openScreen(screen: PluginOpenScreenInput): void;
}

export interface ComposerPillItemProps extends PluginHostProps {
  workspaceId: string;
  agentId?: string;
  openScreen(screen: PluginOpenScreenInput): void;
  openPopover(Content: ComponentType<ComposerPillPopoverProps>): void;
}

export interface ComposerPillItemContribution {
  id: string;
  title: string;
  Component: ComponentType<ComposerPillItemProps>;
}

export interface DeclarativeComposerPillApi {
  addComposerPillItem(contribution: ComposerPillItemContribution): () => void;
  ComposerPill: ComponentType<DeclarativeComposerPillProps>;
}

interface ClientWithComposerPillItem {
  addComposerPillItem?: (contribution: ComposerPillItemContribution) => () => void;
}

export const DETACHED_COMPOSER_RELOAD_HINT =
  "当前输入框暂未响应（Paseo 窗口状态异常），请按 ⌘R 刷新窗口后重试。";

export function getDeclarativeComposerPillApi(
  client: PluginClientContext,
  uiModule: Record<string, unknown> = PaseoUi as unknown as Record<string, unknown>,
): DeclarativeComposerPillApi | null {
  const addComposerPillItem = (client as unknown as ClientWithComposerPillItem).addComposerPillItem;
  const candidatePill = uiModule.ComposerPill;
  if (typeof addComposerPillItem !== "function" || typeof candidatePill !== "function") {
    return null;
  }
  return {
    addComposerPillItem: addComposerPillItem.bind(client),
    ComposerPill: candidatePill as ComponentType<DeclarativeComposerPillProps>,
  };
}

export function isDetachedComposerFocusError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return /could not take focus|did not come on screen/i.test(error.message);
}

export async function focusComposerWithFallback(options: {
  composer: Pick<PluginComposer, "focus">;
  focusOptions?: PluginComposerFocusOptions;
  fallbackText: string;
  toast?: Pick<ToastApi, "show" | "error">;
  copy?: (text: string) => Promise<void>;
}): Promise<boolean> {
  const { composer, focusOptions, fallbackText, toast, copy = PaseoUi.copyText } = options;
  try {
    await composer.focus(focusOptions);
    return true;
  } catch (error) {
    if (!isDetachedComposerFocusError(error)) {
      return false;
    }
    let copied = false;
    try {
      await copy(fallbackText);
      copied = true;
    } catch {
      copied = false;
    }
    if (toast) {
      if (copied) {
        toast.show(
          "输入框未响应（Paseo 窗口状态异常），已将提示词复制到剪贴板；按 ⌘R 刷新窗口可恢复自动填充。",
          { variant: "warning" },
        );
      } else {
        toast.error(DETACHED_COMPOSER_RELOAD_HINT);
      }
    }
    return false;
  }
}
