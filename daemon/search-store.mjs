import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fail, isValidDateKey, searchBotMemory, tokenizeQuery } from "./memory-store.mjs";
import { legacySourceIds } from "./legacy-source-ids.mjs";
import { createSpacesStore } from "./spaces-store.mjs";

const MAX_MARKDOWN = 1024 * 1024;
const MAX_TRANSCRIPT = 4 * 1024 * 1024;
const MAX_NATIVE_MEMORY = 8 * MAX_MARKDOWN;
const ID_PATTERN = /^[a-z0-9_-]+$/i;

async function stat(file) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function readText(file, bytes, tail = false) {
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ELOOP") return "";
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || !info.size || (!tail && info.size > bytes)) return "";
    const start = Math.max(0, info.size - bytes);
    const buffer = Buffer.alloc(Math.min(info.size, bytes));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const text = buffer.toString("utf8", 0, bytesRead);
    if (!start) return text;
    const firstNewline = text.indexOf("\n");
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : "";
  } finally {
    await handle.close();
  }
}

// Mirror memory-store's lexical weights and conversational CJK floors for non-Bot documents.
function match(text, tokens) {
  const lower = text.toLowerCase();
  const exact = lower.indexOf(tokens.raw);
  let score = exact >= 0 ? (tokens.raw.length >= 2 ? 0.65 : 0.25) : 0;
  let index = exact;
  function count(terms) {
    let n = 0;
    for (const term of terms) {
      const pos = lower.indexOf(term);
      if (pos < 0) continue;
      if (index < 0) index = pos;
      n++;
    }
    return n;
  }
  if (tokens.words.length) {
    const n = count(tokens.words);
    score += Math.max(
      (n / tokens.words.length) * 0.55,
      n >= 2 ? Math.min(0.55, 0.25 + n * 0.1) : 0,
    );
    if (n === tokens.words.length && n > 1) score += 0.15;
  }
  if (tokens.bigrams.length) {
    const n = count(tokens.bigrams);
    const floor = n >= 3 ? Math.min(0.65, 0.28 + n * 0.08) : n === 2 ? 0.34 : 0;
    score += Math.max((n / tokens.bigrams.length) * (tokens.words.length ? 0.35 : 0.75), floor);
  }
  if (score < 0.2) return null;
  return { index, score: Math.min(1, Number(score.toFixed(4))) };
}

function snippetAt(text, index = 0) {
  const start = Math.max(0, index - 65);
  const end = start + 260;
  return (
    (start ? "…" : "") +
    text.slice(start, end).replace(/\s+/g, " ").trim() +
    (text.length > end ? "…" : "")
  );
}

function rank(a, b) {
  return (
    b.score - a.score ||
    (b.createdAt ?? b.updatedAt ?? "").localeCompare(a.createdAt ?? a.updatedAt ?? "")
  );
}

function keepBest(hits, hit, limit) {
  if (hits.length === limit && rank(hit, hits.at(-1)) >= 0) return;
  hits.push(hit);
  hits.sort(rank);
  if (hits.length > limit) hits.pop();
}

function scanLines(content, tokens, add, sourceFile, hidden) {
  const lines = content.split(/\r?\n/);
  const sourceIds = hidden && legacySourceIds(sourceFile, lines);
  for (const [index, raw] of lines.entries()) {
    if (hidden?.has(sourceIds[index])) continue;
    const line = index + 1;
    const text = raw.trim();
    if (!text) continue;
    const result = match(text, tokens);
    if (result) add({ score: result.score, snippet: snippetAt(text, result.index), line });
  }
}

async function readConfig(file) {
  const text = await readText(file, MAX_MARKDOWN);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
}

async function listBots(root) {
  const bots = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !ID_PATTERN.test(entry.name)) continue;
    const profile = await readConfig(path.join(root, entry.name, "bot.json"));
    if (typeof profile?.name === "string") bots.push({ ...profile, id: entry.name });
  }
  return bots;
}

async function searchMemory(root, bots, tokens, limit, hits, spaceId, suppressedSources, indexed) {
  const shared = path.join(root, "SHARED.md");
  const updatedAt = (await stat(shared))?.mtime.toISOString();
  if (!indexed || indexed.has("SHARED.md")) scanLines(await readText(shared, MAX_MARKDOWN), tokens, (hit) => {
    keepBest(
      hits,
      { kind: "shared_memory", title: "全局共享记忆 (SHARED.md)", updatedAt, ...hit },
      limit,
    );
  });
  const spaceStore = createSpacesStore(root);
  for (const { id } of spaceStore.list()) {
    if (spaceId !== undefined && spaceId !== id) continue;
    if (indexed && !indexed.has("_spaces/" + id + "/SHARED.md")) continue;
    const space = spaceStore.readDoc(id);
    if (!space) continue;
    const updatedAt = (await stat(space.path))?.mtime.toISOString();
    scanLines(space.content, tokens, (hit) => {
      keepBest(hits, {
        kind: "shared_memory",
        spaceId: space.id,
        spaceName: space.name,
        title: space.name + " · 领域共享记忆 (SHARED.md)",
        updatedAt,
        ...hit,
      }, limit);
    });
  }
  for (const bot of bots) {
    if (typeof bot.id !== "string" || !ID_PATTERN.test(bot.id)) continue;
    if (indexed && ![...indexed].some((key) => key.startsWith(bot.id + "/")) &&
        !(await stat(path.join(root, bot.id, "people")))?.isDirectory()) continue;
    const dir = path.join(root, bot.id);
    if (!(await stat(dir))?.isDirectory()) continue;
    const add = (source, sourceLabel, updatedAt, hit) =>
      keepBest(
        hits,
        {
          kind: "bot_memory",
          botId: bot.id,
          botName: bot.name,
          botIcon: bot.icon ?? "🤖",
          ...(bot.avatarAppearance ? { botAvatarAppearance: bot.avatarAppearance } : {}),
          botColor: bot.color ?? "#6366f1",
          source,
          sourceLabel,
          updatedAt,
          ...hit,
        },
        limit,
      );
    // The native search reads whole files synchronously. Fall back to bounded scans for oversized stores.
    const files = new Map();
    let canSearchNatively = tokens.allTerms.length > 0;
    for (const name of ["MEMORY.md", "STATE.md"]) {
      const info = await stat(path.join(dir, name));
      if (info?.isFile()) files.set(name, info);
    }
    for (const folder of ["memory", "people", "notes"]) {
      const subdir = path.join(dir, folder);
      const folderInfo = await stat(subdir);
      if (!folderInfo?.isDirectory()) {
        if (folderInfo && folder !== "notes") canSearchNatively = false;
        continue;
      }
      for (const entry of await fs.readdir(subdir, { withFileTypes: true })) {
        if (
          !entry.isFile() ||
          !entry.name.endsWith(".md") ||
          entry.name.startsWith(".") ||
          (folder === "people" && entry.name.toLowerCase() === "readme.md") ||
          (folder === "memory" && !isValidDateKey(entry.name.slice(0, -3)))
        )
          continue;
        const rel = folder + "/" + entry.name;
        const info = await stat(path.join(dir, rel));
        if (info?.isFile()) files.set(rel, info);
      }
    }
    const hiddenByFile = suppressedSources?.get(bot.id);
    const nativeFiles = [...files].filter(([rel]) => !rel.startsWith("notes/"));
    canSearchNatively &&=
      nativeFiles.every(([, info]) => info.size <= MAX_MARKDOWN) &&
      nativeFiles.reduce((size, [, info]) => size + info.size, 0) <= MAX_NATIVE_MEMORY;
    if (canSearchNatively) {
      const { hits: matches } = await searchBotMemory(dir, tokens.raw, { limit: 100, suppressedSources: hiddenByFile });
      for (const hit of matches) {
        add(hit.source, hit.relPath, files.get(hit.relPath)?.mtime.toISOString(), {
          line: hit.line,
          snippet: hit.text,
          score: hit.score,
        });
      }
    }
    const olderNotes = new Set(
      nativeFiles
        .map(([rel]) => rel)
        .filter((rel) => rel.startsWith("memory/"))
        .sort()
        .reverse()
        .slice(120),
    );
    for (const [rel, info] of files) {
      if (canSearchNatively && !rel.startsWith("notes/") && !olderNotes.has(rel)) continue;
      const source =
        rel === "MEMORY.md"
          ? "memory"
          : rel === "STATE.md"
            ? "state"
            : rel.startsWith("people/")
              ? "person"
              : "note";
      scanLines(await readText(path.join(dir, rel), MAX_MARKDOWN), tokens,
        (hit) => add(source, rel, info.mtime.toISOString(), hit),
        bot.id + "/" + rel, hiddenByFile?.get(rel));
    }
  }
}

async function searchRooms(root, rooms, tokens, limit, hits, readRoomMessages) {
  const base = path.join(root, "_rooms");
  if (!(await stat(base))?.isDirectory()) return;
  const entries =
    rooms ??
    (await fs.readdir(base, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({ id: entry.name }));
  for (const room of entries) {
    if (typeof room.id !== "string" || !ID_PATTERN.test(room.id)) continue;
    const dir = path.join(base, room.id);
    if (!(await stat(dir))?.isDirectory()) continue;
    const config = await readConfig(path.join(dir, "room.json"));
    if (!config && !rooms) continue;
    const roomName = String(config?.name || config?.title || room.name || room.title || room.id);
    const topic = String(
      config?.topic || config?.description || room.topic || room.description || "",
    );
    const roomText = [roomName, topic].filter(Boolean).join(" · ");
    let metadata = match(roomText, tokens);
    const seen = new Set();
    const transcripts = readRoomMessages
      ? [(await readRoomMessages(room.id)).map((message) => JSON.stringify(message)).join("\n")]
      : await Promise.all(["messages.jsonl", "transcript.jsonl"].map((filename) => readText(path.join(dir, filename), MAX_TRANSCRIPT, true)));
    for (const transcript of transcripts) {
      for (const raw of transcript.split("\n").reverse()) {
        if (!raw.trim()) continue;
        let message;
        try {
          message = JSON.parse(raw);
        } catch {
          continue;
        }
        if (
          typeof message?.id !== "string" ||
          seen.has(message.id) ||
          typeof message.text !== "string" ||
          !message.text.trim() ||
          message.type === "divider" ||
          message.kind === "divider" ||
          message.senderType === "divider" ||
          message.isDivider === true ||
          /^(?:(?:\s*[-*_]){3,})\s*$/.test(message.text)
        )
          continue;
        seen.add(message.id);
        const senderName = String(message.senderName ?? "");
        const bodyMatch = match(message.text, tokens);
        const senderMatch = match(senderName, tokens);
        const score = Math.max(bodyMatch?.score ?? 0, senderMatch?.score ?? 0);
        if (score || metadata) {
          keepBest(
            hits,
            {
              kind: "room_message",
              roomId: room.id,
              roomName,
              messageId: message.id,
              senderName,
              senderType: message.senderType,
              senderBotId: message.botId ?? message.senderBotId ?? null,
              snippet: score
                ? snippetAt(message.text, bodyMatch?.index)
                : snippetAt(roomText, metadata.index),
              createdAt: String(message.createdAt ?? ""),
              score: score || metadata.score * 0.5,
            },
            limit,
          );
        }
        // Give room title/topic matches one transcript result rather than one per message.
        metadata = null;
      }
    }
  }
}

export async function searchWorkspace({ root, bots, rooms, spaceId, suppressedSources, query, scope = "all", limit = 30, readRoomMessages, indexed }) {
  const tokens = tokenizeQuery(
    String(query ?? "")
      .trim()
      .slice(0, 256),
  );
  const hits = [];
  if (!tokens.raw) return { hits };
  if (!["all", "memory", "rooms"].includes(scope)) fail(400, "搜索范围无效");
  const requested = Number(limit);
  const cap = Number.isNaN(requested) ? 30 : Math.min(100, Math.max(1, Math.floor(requested)));
  if (scope !== "rooms")
    await searchMemory(root, bots ?? (await listBots(root)), tokens, cap, hits, spaceId, suppressedSources, indexed);
  if (scope !== "memory") await searchRooms(root, rooms, tokens, cap, hits, readRoomMessages);
  return { hits };
}

export function searchFromUrl(root, url, audience = {}) {
  const params = url.searchParams;
  return searchWorkspace({
    ...audience,
    root,
    query: params.get("q"),
    scope: params.get("scope") ?? "all",
    limit: params.get("limit") || 30,
    ...audience,
  });
}
