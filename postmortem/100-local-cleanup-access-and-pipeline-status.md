# PM-100 · Local cleanup access and pipeline status

The cleanup service required a device override at startup, so a paired Desktop client could see no candidates on a default installation. The daemon now uses its local host-management permission by default and accepts an explicit device ID to narrow access. Invalid overrides disable cleanup. Only the paired local Desktop can administer cleanup, and the automatic cleanup setting still checks the device that enabled it.

The engine overview omitted the redactor when aggregating saved pipeline channel cursors. This threw before the overview could return. Both status entry points now use the same redacted aggregation. Regression coverage includes channel history and direct cursors with and without business history.
