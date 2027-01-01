import path from "node:path";
import { scoreText, tokenizeQuery, truncateText, isValidDateKey, listDailyNotes, listPeople } from "../memory-store.mjs";

const sourceOrder = { state: 0, memory: 1, person: 2, note: 3, archive: 4 };
const candidateLimit = 100_000;
const sourceFor = (kind) => ({ state: "state", daily: "note", people: "person", archive: "archive" })[kind] ?? "memory";

export function searchBot(repo, id, query, { dir, limit = 20, includeArchive, excludeMemoryMd, excludeState,
  excludeDates, suppressedSources, minScore = 0.2 } = {}) {
  const tokens = tokenizeQuery(query);
  const hits = [];
  const dates = dir && new Set(listDailyNotes(dir, { limit: 120 }).map(({ date }) => date));
  const candidates = repo.search(query, { scope: "bot", scopeIds: [id], limit: candidateLimit });
  for (const row of candidates) {
    const relPath = row.path.slice(id.length + 1);
    const source = sourceFor(row.kind);
    if (suppressedSources?.get(relPath)?.has(row.source_id) || (source === "archive" && !includeArchive) ||
        (source === "state" && excludeState) || (source === "memory" && excludeMemoryMd)) continue;
    const date = source === "note" ? path.basename(relPath, ".md") : undefined;
    if (date && (!relPath.startsWith("memory/") || !isValidDateKey(date) || (dates && !dates.has(date)) || excludeDates?.has(date))) continue;
    const name = source === "person" ? path.basename(relPath, ".md") : undefined;
    if (name?.toLowerCase() === "readme") continue;
    const body = (source === "archive" ? row.content : row.raw).trim();
    if (!body || /^#{1,6}\s*$|^```|^~~~/.test(body)) continue;
    const score = scoreText(body, tokens);
    if (score >= minScore) {
      const archive = source === "archive" ? JSON.parse(row.raw) : null;
      hits.push({ source, relPath, ...(archive ? { id: archive.id, reason: archive.reason, archivedAt: archive.archivedAt } : { line: row.line }),
        ...(name ? { name } : {}), ...(date ? { date } : {}), text: truncateText(body), score: archive ? Number((score * 0.9).toFixed(4)) : score });
    }
  }
  const people = dir ? listPeople(dir).map(({ relPath }) => id + "/" + relPath) :
    new Set(candidates.filter((row) => row.kind === "people").map((row) => row.path));
  for (const key of people) {
    const relPath = key.slice(id.length + 1), name = path.basename(key, ".md");
    const lower = name.toLowerCase();
    if (lower === "readme") continue;
    const score = Math.max(scoreText(name, tokens), lower.length >= 2 && tokens.raw.includes(lower) ? 0.68 : 0);
    if (score < minScore) continue;
    const doc = repo.getDocument(key);
    if (!doc) continue;
    const raw = Buffer.from(doc.content).toString();
    const preview = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 3).join(" / ");
    const previous = hits.findIndex((row) => row.relPath === relPath && row.line === 1);
    const hit = { source: "person", relPath, name, line: 1, text: truncateText(name + ": " + (preview || "（空白档案）")), score: Math.min(1, score + 0.1) };
    if (previous < 0) hits.push(hit);
    else if (hits[previous].score < hit.score) hits[previous] = hit;
  }
  return { mode: "lexical", hits: hits.sort((a, b) => b.score - a.score || sourceOrder[a.source] - sourceOrder[b.source] ||
    (b.date ?? "").localeCompare(a.date ?? "") || (a.line ?? 0) - (b.line ?? 0))
    .slice(0, Math.min(100, Math.max(1, Number(limit) || 20))) };
}

// The original response builders and lexical ranker still enforce audience and
// stable response fields. FTS provides a prefilter for the candidate files.
export function candidateFiles(repo, query, { scope, scopeIds } = {}) {
  if (!tokenizeQuery(query).allTerms.length) return null;
  const candidates = repo.search(query, { scope, scopeIds, limit: candidateLimit });
  return candidates.length === candidateLimit ? null : new Set(candidates.map((row) => row.path));
}
