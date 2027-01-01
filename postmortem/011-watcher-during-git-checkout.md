# 011. The file watcher read Bot files during Git checkout

2026-12-27 · daemon and Git sync

During a two-machine sync, the watcher could read an empty or briefly missing `bot.json` as Git replayed a commit. Both machines still matched the remote after a successful rebase. A failed rebase had a lasting effect when the intermediate checkout contained a legacy profile. Regenerating `AGENTS.md` exposed memory conflict markers and copied the intermediate session bindings into `local.json`. Git's abort restored the tracked files but could not restore those local bindings.

The daemon now finishes active Bot requests before changing the worktree. It pauses the watcher and new Bot requests through checkout and conflict resolution, then regenerates local instructions from the final files after success or rollback. Fetch, push and sync status remain available independently. The watcher checks for pending changes before requesting another sync. A failed profile refresh during a shared-rule update is reported with the Bot ID and the other Bots still receive the saved rule.

The smoke suite holds a real Git conflict open and checks the derived instructions, local bindings and a concurrent Bot read before and after rollback. It also covers an externally edited profile reaching the remote, and a healthy Bot receiving a shared rule while another profile is incomplete.
