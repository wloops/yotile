# PM-102 · Cleanup rechecks under live T3 writes

On a live Mac, unrelated T3 writes changed the SQLite file stamp during cleanup. The scan accepted an equivalent logical projection, but the inspector and mutation guard rejected the physical change. All eight observed attempts left the source in place. The inspector and mutation guard now use the scan's comparison of projected projects, threads and runs when the file stamp changes.

The executor renews its 15-minute lease before inspections and at mutation boundaries. A five-minute heartbeat covers asynchronous inspections. Only the current token and PID can renew an unexpired lease. A missed heartbeat that lets the lease expire blocks further mutations, and another instance still cannot take over a live PID's lease.

Automation can reuse a needs-review row whose last audit event is a blocked quarantine when a fresh green candidate exactly matches it. The original directory must have the same device and inode, the quarantine destination must be empty, and the source must pass live verification. Pending, overlapping, restored, backup and failed-release records remain excluded from this retry. Each retry is audited.
