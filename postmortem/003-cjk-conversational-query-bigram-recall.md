# 003: CJK Conversational Queries Failing Pure Ratio Bigram Thresholds

2026-12-26 · memory search / Pre-turn recall

## Symptom

Pre-turn recall missed relevant historical notes and `people/*.md` profiles when the user asked natural Chinese questions like `"之前李明那边金属打样报价是多少？"`, even though the target note contained `"李明反馈金属支架打样报价 52 元一件"`.

## Root Cause

1. A 15-character conversational sentence produces ~14 CJK bigrams, most of which are wrapper filler (`之前`, `那边`, `是多少`). Dividing matched bigrams (4–5) by total query bigrams (14) diluted the score below the Pre-turn recall threshold (`0.35`).
2. Person-profile matching scored `person.name` against the full query string instead of also checking whether the query contains `person.name` (`tokens.raw.includes(personNameLow)`).

## Fix

In `daemon/memory-store.mjs`:
- Combine ratio scoring with an absolute matched-bigram floor (`>= 2` bigrams → `0.34`, `>= 3` bigrams → `0.28 + n * 0.08`, capped at `0.65`) so 1 accidental bigram is still filtered out while multi-bigram domain hits reliably clear `0.35`.
- Give `people/<name>.md` a direct containment boost (`0.68`) when the query mentions `person.name` (length ≥ 2).

## Lesson

Always test lexical/CJK retrieval with full conversational questions (with filler words), not only clean keyword queries.
