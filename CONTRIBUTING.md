# Contributing to Yotile

Start from a fresh checkout and use the tools listed in the [README](README.md). Run `node setup.mjs` to prepare the pinned upstream checkout, install frontend dependencies, and build the overlay.

## Frontend development

1. Edit the prepared sources in `t3code/apps/web/src/yotile-bots/`. Keep feature logic in the overlay and reserve upstream changes for required integration points.
2. Add English and Simplified Chinese strings together through the shared localization layer. Follow the Desktop language setting and check both languages, including errors and accessible names.
3. Run `node export.mjs` to sync the overlay and export the upstream patch. Inspect `git diff HEAD --stat -- t3code.patch` and `git diff HEAD -- t3code.patch`.
4. Run `node setup.mjs` again to apply the exported overlay, type-check, and produce a fresh build. Test against the matching Desktop Nightly. Use a separate checkout if Desktop is watching a build you use regularly.

## Daemon and verification

Use the [feature map](docs/feature-map.md) and run **node --test scripts/verify-fast.mjs** for a quick check of signed desktop traffic, loopback responsiveness and local frontend build freshness.

Use Node 24 or 26 for the daemon and script tests. Run this smoke test when changing daemon HTTP.

~~~sh
GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.autocrlf GIT_CONFIG_VALUE_0=false node --test scripts/smoke-daemon.mjs
~~~

Run the checks listed for your change in [AGENTS.md](AGENTS.md). The [CI workflow](.github/workflows/ci.yml) lists the suite run on GitHub Actions. For non-obvious fixes, record the cause, fix, and regression coverage in [postmortem/](postmortem/). Check existing postmortems before changing an area with historical regressions.

The daemon smoke suite and CI run the repository guards. Run `node scripts/repository-guards.mjs` for quick feedback. Use async IO on the daemon main thread. Only isolated worker and child process entry points named `*-worker.mjs` or `*-task.mjs` under `daemon/` can introduce synchronous IO. The fingerprint list records the existing exceptions and is not a way to add new ones. Resolve personal paths and Bot or environment IDs at runtime. Tests and fixtures can use synthetic values, and a genuine constant ID can use `// yotile-allow-literal-id: reason`. With a prepared T3 checkout the guard verifies the patch's changes in its source. A source-only CI run checks patch format and reports that source verification was skipped. For a frontend change, run `node setup.mjs` to apply the patch and rebuild, then verify the running UI.

Describe the user-visible change and how you verified it in your pull request. Use synthetic Bot and project data in fixtures and screenshots. Retain license and attribution notices, and use Yotile branding for public assets.
