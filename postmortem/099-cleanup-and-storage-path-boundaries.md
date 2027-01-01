# PM-099 · Cleanup and storage path boundaries

A directory named like an upgrade backup inside a registered project could be quarantined with Owner approval. Cleanup now checks overlap in both directions against registered project roots, including the original location of a quarantined asset. The executor also rejects upgrade backup paths outside the local home before inspecting them.

A custom Bot directory could select a missing SQLite database beside it while the existing database was still in the standard directory. Startup now requires an explicit database or cache path in that case. Regression tests cover quarantine refusal, an eligible sibling backup, and database selection in standalone and Agent modes.
