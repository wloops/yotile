---
name: yotile-verify
description: Verify Yotile repository changes through its Fast checks and core user journeys. Use for Bot connectivity, context, loopback latency, upstream patches, or desktop UI changes.
---

# Verify Yotile

Read [the feature map](../../../docs/feature-map.md) for the journey that changed.

- For daemon, signing or context changes, run **node --test scripts/verify-fast.mjs** from the repository root. Record the observed HTTP results, concurrent read maximum and total elapsed time.
- For frontend or patch changes, first prepare and build an isolated T3 checkout with **node setup.mjs**. Rerun Fast and confirm the source and build checks actually ran.
- For user-visible changes, use the map's UI steps on the target Desktop when available. Record what the window showed separately from API results.
- Run the additional checks required by the repository's **AGENTS.md**. Report failures and any skipped build or desktop verification.
