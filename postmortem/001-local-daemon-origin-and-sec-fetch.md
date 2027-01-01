# 001: Local Daemon Origin and `Sec-Fetch-*` Guard vs Production T3 Desktop

2026-12-26 · security / daemon HTTP boundary

## Symptom

Local companion daemon `127.0.0.1:28426` already validates `Host` and `Origin`, but an unauthenticated browser page could still attempt cross-site `GET` probes (without `Origin`) or `no-cors` `POST` requests against mutating endpoints. Conversely, blindly rejecting all missing-`Origin` requests or all `Sec-Fetch-Site: cross-site` requests breaks T3 Code Desktop.

## Root Cause

1. In Chromium, requests from `t3code://app` or `http://localhost:5173` to `http://127.0.0.1:28426` are cross-site under the Fetch spec, so the browser legitimately attaches `Sec-Fetch-Site: cross-site` alongside an allowed `Origin`.
2. Production T3 Code Desktop (`t3code/apps/desktop/src/window/RemoteRequestHeaders.ts`) strips **both** `Origin` (`t3code://app`) and all `Sec-Fetch-*` headers on outbound main-window requests.

## Fix

In `daemon/yotile-bot-daemon.mjs`:
- Always enforce loopback `Host` (`127.0.0.1` / `localhost`) to block DNS rebinding.
- When `Origin` is present, strictly require `t3code*://app` or loopback `http(s)://(localhost|127.0.0.1)`.
- When `Origin` is absent, reject `Sec-Fetch-Site: cross-site` with `403` (blocks third-party browser probes while preserving Production T3 Desktop and local CLI callers, which send no `Sec-Fetch-*`).
- Reject `Sec-Fetch-Mode: no-cors` on non-safe methods (`POST`/`PUT`/`PATCH`/`DELETE`) with `403`.

## Rejected Alternatives

- Rejecting every request without `Origin`: breaks Production T3 Code Desktop.
- Rejecting every request with `Sec-Fetch-Site: cross-site` regardless of `Origin`: breaks Vite dev (`localhost` → `127.0.0.1`) and `t3code://app` when `Origin` is preserved.

## Lesson

Always check `t3code/apps/desktop/src/window/RemoteRequestHeaders.ts` before tightening header checks in the companion daemon, and cover all four caller profiles (allowed Origin + cross-site, Production Desktop with stripped headers, third-party cross-site without Origin, and `no-cors` POST) in `scripts/smoke-daemon.mjs`.
