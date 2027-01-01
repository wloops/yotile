import path from "node:path";

export function canApproveCleanup({ grade, approvable, reasons }) {
  return (grade === "green" || (grade === "yellow" && approvable)) && !reasons.some((reason) => reason.grade === "red");
}

export function compareCleanupSize(a, b) {
  return (b.bytes ?? -1) - (a.bytes ?? -1) || a.path.localeCompare(b.path);
}

export function cleanupBytes(assets) {
  const paths = new Set(assets.filter(({ bytes }) => bytes != null).map(({ path }) => path));
  const counted = new Set();
  return assets.reduce((total, asset) => {
    if (asset.bytes == null || counted.has(asset.path)) return total;
    counted.add(asset.path);
    for (let parent = path.dirname(asset.path); parent !== path.dirname(parent); parent = path.dirname(parent)) {
      if (paths.has(parent)) return total;
    }
    return total + asset.bytes;
  }, 0);
}

const detailLimit = 12;

function sampleLists(record, keys) {
  const result = { ...record };
  for (const key of keys) {
    const values = result[key];
    if (values?.length > detailLimit) {
      result[key] = values.slice(0, detailLimit);
      (result.omitted ??= {})[key] = values.length - detailLimit;
    }
  }
  return result;
}

const gitLists = ["tracked", "untracked", "ignored", "skipWorktree", "submodules", "alternates", "worktrees"];

export function summarizeCleanupAsset(asset) {
  const evidence = sampleLists(asset.evidence, ["threads", "nested", "reverseDependencies"]);
  if (evidence.git) evidence.git = sampleLists(evidence.git, gitLists);
  evidence.nested = evidence.nested.map((repo) => sampleLists(repo, gitLists));
  evidence.threads = evidence.threads.map((thread) => sampleLists(thread, ["runs"]));
  return { ...asset, evidence };
}

export function* cleanupReportJson(report) {
  yield "{\n";
  for (const [index, [key, value]] of Object.entries(report).entries()) {
    yield (index ? ",\n" : "") + "  " + JSON.stringify(key) + ": ";
    if (!Array.isArray(value)) {
      yield JSON.stringify(value);
      continue;
    }
    yield "[";
    for (const [row, item] of value.entries()) {
      if (row) yield ",";
      yield "\n    " + JSON.stringify(item);
    }
    yield value.length ? "\n  ]" : "]";
  }
  yield "\n}\n";
}
