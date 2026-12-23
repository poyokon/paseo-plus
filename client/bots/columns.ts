export const PANEL_HEADER_HEIGHT = 58;
export const LIST_WIDTH = { default: 320, min: 200, max: 600 };
export const PANEL_WIDTH = { default: 320, min: 240 };
export const CENTER_MIN_WIDTH = 400;

export const STACKED_BELOW = 600;

export function isStacked(compact: boolean, width: number): boolean {
  return compact || (width > 0 && width < STACKED_BELOW);
}

export function isTouchLayout(layout: { compact: boolean; platform: string }, touchScreen: boolean): boolean {
  return layout.compact || layout.platform !== "web" || touchScreen;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export function fitColumns(total: number, list: number, panel: number | null): { list: number; panel: number | null } {
  let listWidth = clamp(list, LIST_WIDTH.min, LIST_WIDTH.max);
  if (panel === null) {
    return { list: Math.max(LIST_WIDTH.min, Math.min(listWidth, total - CENTER_MIN_WIDTH)), panel: null };
  }
  let panelWidth = Math.max(PANEL_WIDTH.min, panel);
  const overflow = listWidth + panelWidth + CENTER_MIN_WIDTH - total;
  if (overflow > 0) {
    const fromPanel = Math.min(overflow, panelWidth - PANEL_WIDTH.min);
    panelWidth -= fromPanel;
    listWidth -= Math.min(overflow - fromPanel, listWidth - LIST_WIDTH.min);
  }
  return { list: listWidth, panel: panelWidth };
}

export function botColumns(width: number, compact: boolean, settingsOpen: boolean,
  listWidth = LIST_WIDTH.default, panelWidth = PANEL_WIDTH.default) {
  const stacked = width <= 0 || isStacked(compact, width);
  const drawer = settingsOpen && !stacked && width < LIST_WIDTH.min + CENTER_MIN_WIDTH + PANEL_WIDTH.min;
  const columns = stacked ? { list: width, panel: null } : fitColumns(width, listWidth, settingsOpen && !drawer ? panelWidth : null);
  return { ...columns, stacked, drawer };
}
