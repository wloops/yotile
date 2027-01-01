# 018. Space profile conflicts, deletion retries, and editor drafts

A profile conflict could discard an upstream rename when the local commit moved the Bot or Room. The rebase resolver now compares every top-level field with its ancestor, carries one-sided edits and deletions, and keeps local edits when both sides change an ordinary field. Different changes to Space membership abort with the conflicting path. The daemon smoke suite forces real Bot and Room conflicts in both directions and checks rollback on divergent membership.

Space deletion now writes every Bot's generated context before detaching any member. A failed context write leaves memberships available for retry. A failed profile rollback leaves that Bot's cleared context in place. Strict preflight also accepts orphan directories containing only generated files, system metadata, or empty subdirectories. Smoke tests inject both rollback failures, check write order and retry, and distinguish deleted Bot residue from damaged profiles.

The shared-memory editor keeps other tabs' drafts when saving the global document. A revision conflict offers an explicit reload of the affected tab. A deleted Space's draft remains available as copyable text, including after switching tabs. The navigation browser suite checks all three paths.
