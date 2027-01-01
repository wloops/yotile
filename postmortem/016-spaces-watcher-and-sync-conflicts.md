# 016. Space edits must refresh only the affected Bot instructions

A Bot can keep an outdated domain context when a Space is renamed, edited, or removed outside the app. Recomposition uses the stored membership so a missing Space clears the generated section even while the synchronized profile still references its UUID. During Git checkout the watcher waits for the existing final-worktree refresh. Conflicts in Space files abort the rebase and surface the file path so neither machine silently loses a rule or restores a deleted Space.

Bot and Room profiles also carry Space membership. When Git reports a profile conflict, the resolver compares `spaceId` in all available index stages. An absent field or base counts as unassigned. A one-sided move survives alongside the local version of other fields. Different moves on both sides or an unreadable profile abort the rebase and report its path.

The daemon smoke suite covers direct file edits, automatic sync to a bare test repository, cross-machine rebase rollback, dangling memberships, and scoped refreshes in both local and portable turns.
