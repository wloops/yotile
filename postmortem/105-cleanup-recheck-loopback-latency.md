# PM-105 · Cleanup recheck and release latency

The Mac Hub still missed loopback deadlines while the cleanup ledger was inspecting and moving assets. The recheck took new T3 SQLite and recovery evidence for each candidate. The execution path also traversed the entire asset synchronously to check mount boundaries, then waited synchronously for Git or Python file operations.

The daemon uses bounded workers for discovery, reinspection, projection comparison and the mount walk. It retains the synchronous final file stamp comparison, live Owner and project checks, the host lease, and the persisted mutation intent. Fixture tests cover loopback GETs during a delayed release, the thread running each directory walk, and existing release and authorization failures. The physical operation runs asynchronously and uses the existing exclusive rename or registered Git worktree command. Settings updates cannot cross a persisted in-flight intent, and interrupted intents remain reviewable.
