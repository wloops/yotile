# PM-104 · Hub backup and snapshot publishing latency

Process samples from the Mac Hub caught SQLite VACUUM INTO and the recursive copy of the snapshot repository’s .git directory on the HTTP process’s main thread. The daemon now runs each operation in a bounded child process. The disk backup uses a read-only SQLite connection, and the export reads the completed backup so its manifest and documents come from the same database revision. The CLI retains its synchronous entry point.

Only complete results are published. The daemon fsyncs the temporary database before renaming it into the backup directory. The snapshot child populates a sibling staging directory, and the daemon rechecks publication permission and the destination before replacement. Failed or cancelled children leave the previous snapshot available. The daemon cancels active child work when it closes.
