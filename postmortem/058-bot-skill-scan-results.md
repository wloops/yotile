# 058. Bot skill discovery uses each scan result

Fedora reported all five Review Bot skills as unrecognized even though Codex listed all five from the Bot workspace. The management page refreshed several providers concurrently and then looked for workspace snapshots in the shared catalog. A fresh scan can evict the other providers’ snapshots for the same directory.

The page combines the workspace snapshots returned by the individual refresh calls using the requested provider and Bot directory. Missing, fallback, or pending snapshots do not establish that a skill is absent. The daemon smoke suite checks selection from separate refresh responses. The browser regression covers a Codex result present in its scan response and absent from the shared catalog, plus unavailable scans.
