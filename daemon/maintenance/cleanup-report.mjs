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
