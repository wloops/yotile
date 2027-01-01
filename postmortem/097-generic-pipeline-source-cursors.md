# PM-097 · Generic pipeline source cursors

Removing a bundled adapter also removed the engine's version 1 source maps. Custom adapters with bound history then failed ownership checks before their first poll. The engine now validates and loads the per-source histories under the existing adapter and project binding. Source IDs scope batches and attachment paths. Direct sources keep hashed boundary IDs, and a failed cursor save restores the previous in-memory row before any later save.

Pipeline regressions cover a saved channel and direct cursor with overlapping message IDs, a resumed registration, independent attachment paths, credential origin and binding checks, revocation between reads, and a failed direct cursor save followed by successful channel writes.
