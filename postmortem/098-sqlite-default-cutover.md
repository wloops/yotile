# PM-098 · SQLite default cutover

The daemon now starts in SQLite standalone mode on an empty installation. Existing file trees still require verified migration. The public UTF-8 projection stays readable by tools while writes use the daemon or governance CLI. Signed POST requests to /bots/sync still refresh an Agent from its Hub after confirmation. The Git configuration route is retired.

Default-mode regressions exposed two authorization edge cases. SQLite now persists local context invalidation when a write returns 409, matching the Hub relay boundary while rolling back document changes. A project Sleep run checks the preview revision before it starts, then rechecks ownership and scope during the run. The consolidation guard verifies the source and archive before writing, so the run's own changes do not invalidate its completed authorization check.

Daemon smoke coverage checks fresh startup, UTF-8 readback after restart, projection isolation, context invalidation, and project Sleep. Hub coverage checks the signed Agent refresh and the one-way Git snapshot round trip.
