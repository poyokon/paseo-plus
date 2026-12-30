# Paseo Plus Frontend Design Contract

> Lock: `.design/design.lock.json` (`plugin-host` / `paseo-host-native` / `2026.12.0`)
> Tokens: `.design/tokens.json` -> `client/ui/tokens.ts` (`PluginTheme` + WCAG `>= 4.5:1` fallback)
> Any model editing UI in `client/` MUST obey this contract. Do not invent colors, spacing, icons, or shells.

## 1. Controlled Primitives & Hard Boundaries

- **Tokens (`client/ui/tokens.ts`)**: Consume `createUiTokens(theme)`, `readableSurfaceTheme(theme)`, `readableTextColor`, `fieldFrame`, `fieldStyle`, `popoverSize`, `font`, `space`, `radius`, `stroke`. Multi-pane bot chrome may also use `nativeTokens(colors)` from `client/bots/native.ts`. **Forbid** new raw hex/rgb literals or magic spacing outside token modules.
- **Shared Primitives (`client/ui/primitives.tsx`)**: Assemble UI from `Card`, `Button` (`primary|secondary|danger|ghost`), `Badge`, `StatusDot`, `SegmentedControl`, `SearchField`, `SectionHeader`, `Notice`, `ConfirmBar`, `row`. Do not hand-roll raw `Pressable` buttons or custom alert banners when a primitive fits.
- **Host UI (`@getpaseo/plugin/client/ui`)**: Use `Icon` (Lucide name only; `lucide-react-native` & `react-native-svg` forbidden), `Modal`/`Modal.Content`, `ScrollView`, `FlatList`, `TextInput`, `SettingsSection`/`SettingsCard`/`SettingsRow`/`SettingsSwitch`/`SettingsSelect`/`SettingsInput`/`SettingsAction`, `SidebarRow`, `WorkspaceRowBadge`, `Loading`, `Markdown`, `useToast`.
- **Shell & Header Consistency**:
  - Settings screens MUST wrap in `SettingsPage` (`maxWidth: 720`) + `SettingsFeedback` (`client/ui/settings-page.tsx`).
  - Multi-pane screens MUST use `BotsSurface` + `PANEL_HEADER_HEIGHT` (`58px`, `client/bots/columns.ts`) so adjacent sidebar/main/drawer headers share one bottom hairline (`delta <= 1px`).
- **Primary vs. Danger Separation**: Destructive actions MUST use `ConfirmBar` or physically separate `variant="danger"` from `variant="primary"` with explicit Verb+Noun labels (never vague "OK/Cancel") and `busy`/`disabled` double-submit guards.
- **React Native Cross-Platform Boundary**: Zero HTML JSX tags (`<div>`, `<button>`, `<span>`), zero web attributes (`className`, `onClick`), zero DOM globals (`window`, `document`, `localStorage`).

- Design learning uses a measured single scroll surface (1176 max), host-owned title, inline or bottom tabs and compound targets in `client/design-inbox/layout.tsx`. Use `learningLayout` display type in place of a regular tier for editorial headings only. Keep the four-tier cap. Illustration palette is local to cover art and its caption.

## 2. Tier S / M / L Execution & Gate 1 Budgets

| Tier | Scope | Required Gates |
|---|---|---|
| **S** | Copy tweak, single token fix, or `<= 20`-line non-layout fix | Gate 2 (`npm run check`) |
| **M** | Component, panel section, form validation, or state update | Gate 1 mini + Gate 2 + Gate 3 targeted |
| **L** | New screen, multi-pane shell, navigation, or modal workflow | Gate 1 full + Gate 2 + Gate 3 wide/narrow & light/dark |

**Gate 1 Mandatory Budgets (verify before writing Tier M/L UI code)**:
- Single view: `<= 1` `variant="primary"` CTA; `<= 4` distinct `font.*` sizes (`metric: 28` for KPIs only); `<= 7` directly visible toolbar actions; nested bordered containers `<= 2` layers.
- Card / row: `<= 5` visible data fields, `<= 2` inline actions (overflow into menu/inspector).
- **Five-State + Cleanup Matrix**: Every data/form view MUST specify `Loading` (skeleton/`Loading`/`SettingsFeedback`), `Empty` (next-step CTA), `Error` (cause + retry), `Overflow` (`numberOfLines`/wrap), `ReadOnly/Disabled`, plus stale selection/draft cleanup on tab/search exit.

## 3. Top-5 Host-Plugin Anti-Patterns (DON'T / DO)

1. **`ap-primitive-bypass-hardcoding`**
   - **DON'T**: Bypass `createUiTokens`/`primitives.tsx` with raw hex/rgb colors, magic `px` paddings, or custom raw `Pressable` controls.
   - **DO**: Derive every fill/text/border from `PluginTheme` via `client/ui/tokens.ts` and compose shared or `@getpaseo/plugin/client/ui` primitives.
2. **`ap-adjacent-header-misalignment`**
   - **DON'T**: Give adjacent sidebar, main pane, and drawer headers different heights or place drawer-close and page-close icons side-by-side with the same glyph.
   - **DO**: Share `PANEL_HEADER_HEIGHT` (`58px`) across adjacent panes and use semantically distinct icons for drawer vs. panel dismissal.
3. **`ap-destructive-action-adjacent-to-primary`**
   - **DON'T**: Place `variant="danger"` delete/reset right next to `variant="primary"` save/submit, or allow double-tap/accidental dismissal while `busy`.
   - **DO**: Isolate danger controls into `ConfirmBar` or opposite action-bar edges, label with Verb+Noun, and disable controls while `busy`.
4. **`ap-incomplete-states-and-cross-view-leak`**
   - **DON'T**: Ship only the happy path or leak previous selection, search drafts, invalid numeric inputs, or stale async responses across tab/host switches.
   - **DO**: Cover all 5 states with field-level inline errors, clear transient state on route/search exit, and guard async saves against out-of-order overwrites.
5. **`ap-responsive-media-query-inversion`**
   - **DON'T**: Switch columns only on global window size or nest heavy borders/padding that clip content or cause horizontal scroll on narrow panes.
   - **DO**: Adapt by measured container width (`dashboardLayout` `560/900`, `botColumns` `600`, `popoverSize`) with single-layer borders and zero horizontal overflow (`320px–1440px`).

## 4. Gate 3 Preview Visual & DOM Audit Rubric

Capture Preview at **`1440x900`** and **`390x844`** (Light + Dark where available); pass requires **0 P0 defects**:
1. **Layout & Overflow (P0)**: `scrollWidth <= clientWidth`; no clipped text, overlapping controls, or double-framed inputs; adjacent headers aligned (`<= 1px` delta).
2. **Hierarchy & Density (P0/P1)**: `<= 1` primary CTA in viewport; `<= 4` active font tiers; selected state (`accentSoft` + `1px accent` border) visibly stronger than hover.
3. **Contrast & Targets (P0)**: Text `>= 4.5:1`, icons/borders/focus rings `>= 3:1` in both themes; `Button` hit targets `>= 44px` (`36px` compact, `>= 24px` WCAG AA).
4. **State & Safety (P0)**: Loading/Empty/Error/ReadOnly render cleanly; danger confirmation isolated; 0 console/runtime errors.
5. **Host Native Fit (P1)**: Matches Paseo host theme surfaces (`surface0/1/2`), Lucide `Icon` only, no decorative gradients, no Glass-on-Glass blur stacking.
