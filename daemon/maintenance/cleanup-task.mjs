import { parentPort, workerData } from "node:worker_threads";
import { collectCleanupEvidence, createCleanupInspector, matchingProjectionRevision } from "./cleanup-evidence.mjs";
import { assertNoMounts } from "./cleanup-files.mjs";

const { operation, input } = workerData;
try {
  let value;
  switch (operation) {
    case "collect": {
      const { assets: _assets, ...report } = await collectCleanupEvidence(input.options);
      value = report;
      break;
    }
    case "inspect":
      value = await createCleanupInspector(input.options, { includeProjection: true })(input.request);
      break;
    case "revision":
      value = matchingProjectionRevision(input.projectionCheck);
      break;
    case "mounts":
      assertNoMounts(input.file, input.device);
      break;
    default: throw new Error("Unknown cleanup task");
  }
  parentPort.postMessage({ value });
} catch (error) {
  parentPort.postMessage({ error: { message: error.message, status: error.status } });
}
