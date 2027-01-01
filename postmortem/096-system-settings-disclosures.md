# PM-096 · System Settings disclosures

The settings route previously rendered the engine overview as one panel. Its search validator now recognizes the disk, storage, and pipeline tabs, with the original route defaulting to the automation overview. The Bot pipeline link selects the Pipelines tab directly.

Disk settings keep the report-only scan path and the existing confirmation dialogs. Storage disclosures keep the snapshot confirmation and revision precondition on rollback. Browser regressions open the disclosures from the real settings controls before saving a scan schedule, taking a snapshot, or rolling back a revision.
