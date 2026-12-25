---
version: beta
name: Porcelain Jade Console
description: Editorial light/dark (瓷白翡翠 × 深森墨玉) operations console design system for Gemini WeChat Bot WebUI.
colors:
  primary: "#127A4E"
  primary-dark: "#34D399"
  primary-hover: "#0E643F"
  primary-hover-dark: "#22C088"
  on-primary: "#FFFFFF"
  on-primary-dark: "#062419"
  primary-soft: "#E7F4EE"
  primary-soft-dark: "rgba(52, 211, 153, 0.14)"
  secondary: "#48544E"
  secondary-dark: "#9EB0A6"
  surface: "#F6F7F5"
  surface-dark: "#0F1512"
  surface-container: "#FFFFFF"
  surface-container-dark: "#161E1A"
  surface-container-low: "#F0F3F0"
  surface-container-low-dark: "#1D2722"
  surface-container-high: "#E6ECE7"
  surface-container-high-dark: "#25322C"
  on-surface: "#151B18"
  on-surface-dark: "#E6EFEA"
  on-surface-variant: "#48544E"
  on-surface-variant-dark: "#9EB0A6"
  outline: "#C9D2CC"
  outline-dark: "#384A42"
  outline-variant: "#E2E7E3"
  outline-variant-dark: "#27342E"
  success: "#127A4E"
  success-dark: "#34D399"
  warning: "#B45309"
  warning-dark: "#FBBF24"
  warning-soft: "#FEF3C7"
  warning-soft-dark: "rgba(251, 191, 36, 0.14)"
  error: "#C81E1E"
  error-dark: "#F87171"
  error-soft: "#FEE2E2"
  error-soft-dark: "rgba(248, 113, 113, 0.15)"
  info: "#1D4ED8"
  info-dark: "#60A5FA"
  info-soft: "#DBEAFE"
  info-soft-dark: "rgba(96, 165, 250, 0.16)"
typography:
  brand-wordmark:
    fontFamily: "Plus Jakarta Sans, Noto Sans SC, sans-serif"
    fontSize: 22px
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: -0.03em
  heading-md:
    fontFamily: "Plus Jakarta Sans, Noto Sans SC, sans-serif"
    fontSize: 18px
    fontWeight: 700
    lineHeight: 1.3
    letterSpacing: -0.02em
  body-md:
    fontFamily: "Plus Jakarta Sans, Noto Sans SC, sans-serif"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.55
  body-sm:
    fontFamily: "Plus Jakarta Sans, Noto Sans SC, sans-serif"
    fontSize: 13px
    fontWeight: 500
    lineHeight: 1.45
  telemetry-compact:
    fontFamily: "Plus Jakarta Sans, Noto Sans SC, sans-serif"
    fontSize: 12px
    fontWeight: 500
    lineHeight: 1.4
  code-editor:
    fontFamily: "JetBrains Mono, Consolas, monospace"
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.6
rounded:
  none: 0px
  sm: 6px
  md: 10px
  lg: 14px
  full: 9999px
spacing:
  xs: 4px
  sm: 8px
  md: 16px
  lg: 24px
  xl: 32px
  container-max: 1320px
  topbar-height: 92px
motion:
  state-change:
    duration: 160ms
    delay: 0ms
    timingFunction: "cubic-bezier(0.22, 1, 0.36, 1)"
  surface-enter:
    duration: 220ms
    delay: 0ms
    timingFunction: "cubic-bezier(0.22, 1, 0.36, 1)"
  surface-exit:
    duration: 140ms
    delay: 0ms
    timingFunction: "cubic-bezier(0.3, 0, 1, 1)"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    rounded: "{rounded.md}"
    height: 40px
    padding: "0 14px"
  button-secondary:
    backgroundColor: "{colors.surface-container}"
    textColor: "{colors.on-surface}"
    rounded: "{rounded.md}"
    height: 40px
    padding: "0 14px"
  sheet:
    backgroundColor: "{colors.surface-container}"
    textColor: "{colors.on-surface}"
    rounded: "{rounded.lg}"
    padding: 20px
  session-card:
    backgroundColor: "{colors.surface-container}"
    textColor: "{colors.on-surface}"
    rounded: "{rounded.lg}"
    padding: 16px
  input-field:
    backgroundColor: "{colors.surface-container}"
    textColor: "{colors.on-surface}"
    rounded: "{rounded.sm}"
    height: 40px
    padding: "0 12px"
---

# Porcelain Jade Console

## Overview

Porcelain Jade Console is the calm, high-clarity operations interface for the Gemini WeChat Bot (`d:\gemini-wechat`). Rather than dark neon aesthetics or stacked marketing chrome, it opens directly into live operational telemetry, active conversation threads, latency metrics, long-term memory (`diary.md`), and configuration controls. The personality is serene, legible, and tactile, inspired by architectural paper stationery and WeChat botanical jade accents.

## Colors

The design system ships paired **Porcelain Jade (light)** and **深森墨玉 (dark)** schemes via `<meta name="color-scheme" content="light dark">`, CSS `light-dark()` tokens (with `prefers-color-scheme` fallback), and an inline anti-FOUC bootstrap script:

- **Light (瓷白翡翠):** Porcelain canvas (`#F6F7F5`), pure white working sheets (`#FFFFFF`), muted inset surface (`#F0F3F0`), crisp dark ink (`#151B18`), botanical jade primary accent (`#127A4E`, hover `#0E643F`, `#FFFFFF` on-primary).
- **Dark (深森墨玉):** Deep forest-ink canvas (`#0F1512`), slate-jade sheets (`#161E1A`), elevated inset surface (`#1D2722`), crisp pale ink (`#E6EFEA`), luminous jade accent (`#34D399`, hover `#22C088`, `#062419` on-primary).
- **Semantic states:** Amber (`#B45309` / `#FBBF24`) and crimson (`#C81E1E` / `#F87171`) are reserved strictly for live warnings, permission-wall alerts, pending approvals, and destructive actions. Every text/surface pair meets or exceeds WCAG AA 4.5:1 contrast.
- **Theme toggle:** Defaults to system preference. The header's two-state toggle pins an explicit override when diverging from the OS and removes the stored `localStorage` override when returning to match the OS, keeping `<meta name="color-scheme">` synced across tabs.

## Typography

Two font families govern the entire interface:

- **Primary UI and Telemetry:** `Plus Jakarta Sans` paired with `Noto Sans SC` system CJK fallback. All numeric readouts (reply latency, average duration, token usage, context fill percentages, thread IDs) use `font-variant-numeric: tabular-nums` instead of switching to a separate monospace font.
- **Code and File Editors:** `JetBrains Mono` reserved strictly for raw `settings.json`, `diary.md`, and persona Markdown textareas.
- **Scale Discipline:** Four compact dashboard sizes (`20px` section titles, `14px` primary body and controls, `13px` metadata and compact controls, `12px` dense telemetry table cells). No text below `13px` appears in the opening header or navigation bar. Labels use clean natural Chinese / sentence case without tracked-out uppercase kickers.

## Layout

The console opens directly into the live workspace with a tall, airy state-aware sticky top header (`92px` minimum desktop height, `1320px` max container width, `24px` desktop horizontal gutters and `16px` mobile gutters). Security alerts and pending admin approvals render globally above the connected underline tab bar (`role="tablist"`) so critical signals stay visible across every tab. `html { scroll-padding-top: 108px }` and `.anchor-nav { top: 108px }` keep keyboard focus and sticky directory navs unobstructed. Sections are separated by generous `24px` vertical rhythm and subtle `1px` hairlines rather than nested boxes inside boxes.

## Elevation & Depth

Hierarchy relies on **tonal layering and hairline borders** (`--bg` canvas beneath `--panel` primary sheets bordered by `1px solid var(--border)`, with `--panel-2` inset bands for secondary summaries). When scrolled, the sticky header transitions via `@container topbar scroll-state(stuck: top)` (with `IntersectionObserver` `.is-stuck` fallback) to a crisp frosted translucent surface (`--topbar-stuck-bg`) with `--topbar-shadow`. Drop shadows are otherwise limited to floating overlays (runtime details popover, login dialog, modal, and toast notifications).

## Shapes

Consistent architectural softness across all interactive elements: `14px` radius on primary sheets, `10px` on buttons and tabs, `6px` on form inputs, and `9999px` strictly on circular status dots and progress bar tracks.

## Motion & Micro-interaction

Transitions are brisk (`160ms`, `cubic-bezier(0.22, 1, 0.36, 1)`) and name explicit CSS properties (`background-color`, `border-color`, `color`, `transform`, `opacity`) — never `transition: all`. Tab panels enter cleanly with a subtle opacity/translate reveal. `@media (prefers-reduced-motion: reduce)` disables non-essential animation.

## Voice & Content Strategy

- **Tone:** Direct, calm, and operational. No marketing filler or decorative numbering.
- **Separators:** Strictly forbid the middot character (`U+00B7`) anywhere in UI prose or rendered templates; use `|` or spacing for inline metadata.
- **Action Labels:** Specific verb phrases naming outcomes (e.g., `保存设置`, `压缩会话`, `切换新会话`, `刷新额度`).
- **Telemetry Formatting:** Average reply time and latency format cleanly as `4.2 s` or `480 ms` with tabular alignment.

## Components

- **Top Masthead (`92px`):** High-clarity single-row sticky header with custom Gemini catgirl avatar brand mark (`44px`, `/logo.jpg`, also wired as page favicon), `22px` bold title, concise live status line (`bot` | `wx` | optional `深夜巡检`), native `popover="auto"` `运行详情` trigger (CSS Anchor Positioning + JS fallback) housing main engine, Decision, connection security, hot-mount, fast-reply pool, memory, and late-night window details, smart two-state theme toggle button, refresh button, conditional logout button, and primary start/pause button.
- **Global Banners:** Security alerts and pending approvals sit above the tablist and collapse cleanly when empty.
- **Navigation Tabs:** Accessible WAI-ARIA 6-tab bar (`总览`, `监听会话` with live count, `实时日志`, `记忆与人设`, `引擎与策略`, `系统与安全`) with arrow-key navigation, single-row horizontal scroll edge-fade hints, and crisp bottom indicator bar.
- **Telemetry & Recent Activity (`总览`):** Full-width tonal runtime summary strip (`.runtime-strip` displaying current engine name + monospace model ID, AGY hot-mount, fast-reply pool, long-term memory, late-night window, and update timestamp separated by hairline dividers), clean multi-column metric band (average reply time, account quota bars, daily token stats), and a `420px` newest-on-top recent activity list (last 50 entries, bottom-to-top chronological).
- **Session Carousel (`监听会话`):** Horizontal centered-focus scroll-snap carousel with widened `940px` desktop cards (`padding: 22px 24px`) split into two balanced columns (`1.18fr` / `0.82fr`, stacking vertically below `960px`): the left operational column holds session status, model override select (`max-width: 280px`), `3×2` metric strip, action bar, manual test sender, and optional `enableCompaction` status reflection (`已禁用` + disabled `手动压缩` when turned off in settings); the right column is a dedicated tonal reading panel for `最近 6 小时总结` (`max-height: 380px`, scrollable with preserved scroll offset). The centered C-position card renders sharp at full scale while adjacent peeking cards subtly blur (`blur(2.6px)`, `opacity: 0.58`, `scale(0.95)`) and focus on click. Includes overlaid circular Previous/Next buttons (docked above the card on mobile), quick-jump marker pills with `aria-current="true"`, keyboard arrow navigation on the track, and scroll deferral so 1s countdown refreshes never interrupt smooth scrolling.
- **Logs & Smart Sticky-Bottom (`实时日志`):** Chronological order (oldest on top, newest at bottom) with smart sticky-bottom scrolling: scrolling up pauses auto-follow and surfaces a floating `↓ 回到底部` / `↓ N 条新日志` button; returning to the bottom or clicking the button resumes auto-follow. `最近动态` (`总览`) uses newest-on-top order (bottom-to-top chronological).
- **Forms & Editors:** Aligned 2-column or 3-column grids with explicit `<label>` bindings, visible `:focus-visible` rings, sticky left anchor navigation (`top: 108px`), and at least `40px` interactive height.
- **Floating Dialogs & Modals (`<dialog>`):** 悬浮窗高度最高不超过整个窗口的 70%（`max-height: 70vh; max-height: 70dvh;`），内部主体区独立滚动并启用 `overscroll-behavior: contain`，保证操作栏与关闭按钮始终可见。

## Do's and Don'ts

- Do open directly into live operational telemetry without a decorative hero banner.
- Do use `font-variant-numeric: tabular-nums` on every latency, count, and quota figure.
- Do enforce zero `·` (`U+00B7`) middots across all HTML, JS, and labels.
- Don't nest bordered cards inside bordered cards; use `1px` hairlines or `#F0F3F0` surface tint instead.
- Don't attach decorative non-interactive badge walls above headings.
- Don't use `transition: all` or low-contrast muted text below 4.5:1.
