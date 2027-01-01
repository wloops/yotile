# 006: Room Timeline Missing T3 Custom Theme Readability Scrim

2026-12-26 · frontend / T3 custom wallpaper themes

## Symptom

Under T3 custom wallpaper/dark themes (such as `t3-nyx-theme`, `nyx-plus`, and `nyxmas`), the Collaboration Room timeline rendered white text directly on top of the full-brightness animated/pixel starfield background, making messages hard to read compared to native `ChatView`.

## Root Cause

T3 wallpaper themes make `[data-slot="sidebar-inset"]` and its immediate child transparent (`background: #0000`) so the wallpaper shows through, and apply the dark readability scrim (`#000000bd` in dark / `#f5f7fdb3` in light) specifically to:
- `[data-chat-canvas]:has(.messages-timeline-scroll):not([data-side-chat-pane] *)`

They also style the composer glass glow, send/stop buttons, and user message bubbles via:
- `[data-chat-column]`, `[data-chat-header]`, `[data-workspace-area="conversation"]`, `[data-chat-composer-form="true"]`, and `[data-user-message-bubble]`.

`RoomPage.tsx` previously rendered directly inside `<SidebarInset>` without `[data-chat-canvas]`, `.messages-timeline-scroll`, `[data-chat-composer-form="true"]`, or `[data-user-message-bubble]`.

## Fix

Aligned `RoomPage.tsx` with native `ChatView`'s exact container contract (`[data-chat-column]` → `[data-chat-header]` + `[data-chat-canvas]` → `[data-workspace-area="conversation"]` → `.messages-timeline-scroll` + `.chat-composer-lane[data-chat-composer-form="true"]`, plus `data-user-message-bubble` on human bubbles), and slightly raised sender metadata contrast.

## Lesson

Any custom chat-like overlay route inside T3 Code should adopt `ChatView`'s exact `data-chat-*` / `.messages-timeline-scroll` / `.chat-composer-lane` / `data-user-message-bubble` DOM contract so both built-in themes and third-party wallpaper themes apply identical scrims, gutters, and glass surfaces automatically.
