# 007: Bot New Sessions Never Auto-Renamed After First Message

2026-12-26 · frontend overlay / BotHeader

## Symptom

Creating a new session from a Bot's header menu ("新建会话" / "在 <设备> 新建会话") left the session permanently titled `"新会话"` even after sending messages and running long conversations, whereas ordinary T3 threads automatically seed and AI-generate a concise title after the first user message.

## Root Cause

`BotHeader.tsx` launched new sessions via `orchestration.launchThread` with `title: "新会话"` (without an `initialMessage`). When the user later sent the first message, T3's `useComposerSend` dispatched `message.dispatch` with `titleSeed`, and upstream `Orchestrator.ts` evaluated `hasTitleSetBeforeFirstMessage(thread, titleSeed)`:

```ts
title.length > 0 && title !== "New thread" && !isPlaceholderThreadTitle(title) && title !== titleSeed?.trim()
```

Because `"新会话"` did not match the upstream untitled sentinel `"New thread"`, `hasTitleSetBeforeFirstMessage` returned `true`, treating `"新会话"` as an explicitly chosen title and suppressing both immediate `titleSeed` replacement and the `thread-title.generate` AI effect.

## Fix

In `overlay/apps/web/src/yotile-bots/BotHeader.tsx`:
- Launch new Bot sessions with `UNTITLED_SESSION_TITLE = "New thread"` so upstream `Orchestrator` recognizes the thread as untitled and triggers first-message seeding + AI title generation automatically.
- Map `"New thread"` (or blank title) to `"新会话"` purely at display time via `displaySessionTitle(...)` across the header trigger, session dropdown, rename dialog, and archive dialog.
- Expose a `"重新生成标题"` menu item (`threadEnvironment.regenerateTitle`) and regenerating shimmer state so users can also regenerate titles for existing sessions (including legacy `"新会话"` threads).

## Lesson

Localized placeholder titles must live in the UI display layer, never replace upstream protocol sentinels like `"New thread"` stored on the server.
