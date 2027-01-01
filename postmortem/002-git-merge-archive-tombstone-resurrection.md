# 002: Git Union Merge Resurrecting Archived `## Learned` Memories

2026-12-26 · multi-machine Git sync / Memory Sleep

## Symptom

When Machine A runs Memory Sleep (archiving an expired or duplicate `## Learned` bullet into `archive/memory-archive.jsonl` and removing it from `MEMORY.md`) while Machine B edits `MEMORY.md` offline, a pure bullet-union rebase merge brings the archived bullet back from Machine B's commit into `MEMORY.md`.

## Root Cause

`mergeMemory()` in `daemon/sync-git.mjs` only knew how to take the union of `## Pinned` and `## Learned` bullets from stage 2 and stage 3 without consulting `archive/memory-archive.jsonl`, and rebase conflict resolution had no ordering guarantee between `archive/memory-archive.jsonl` and `MEMORY.md`.

## Fix

In `daemon/sync-git.mjs`:
1. Sort conflicted files in `pull()` so `archive/memory-archive.jsonl` is always merged (union by `id`) **before** `MEMORY.md`.
2. When merging `MEMORY.md`, load active `Learned` tombstones from the Bot's merged `archive/memory-archive.jsonl` and drop matching bullets from both sides under `## Learned`.
3. Never tombstone `## Pinned`, and restoring an entry via `restoreArchiveEntry` removes it from `archive/memory-archive.jsonl` so restored facts stay live.

## Lesson

Union merges work great for append-only logs (`memory/YYYY-MM-DD.md`, `archive/memory-archive.jsonl`), but any store that supports automated deletion/archiving needs a tombstone source during conflict resolution.
