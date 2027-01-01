import { parseArgs } from "node:util";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { collectCleanupEvidence } from "../daemon/maintenance/cleanup-evidence.mjs";
import { cleanupReportJson } from "../daemon/maintenance/cleanup-report.mjs";

const { values: { home } } = parseArgs({ options: { home: { type: "string" } } });
const evidence = await collectCleanupEvidence({ home });
await pipeline(Readable.from(cleanupReportJson(evidence)), process.stdout);
