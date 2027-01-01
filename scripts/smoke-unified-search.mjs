import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { searchFromUrl, searchWorkspace } from "../daemon/search-store.mjs";

const alpha = {
  id: "alpha",
  name: "demo-bot",
  icon: "plush:nuage",
  color: "#6366f1",
  avatarAppearance: { material: "sticker", expression: "curious", view: "side" },
};
const beta = { id: "beta", name: "工坊", icon: "🛠", color: "#0284c7" };
const rooms = [{ id: "workshop" }];
const timestamp = "2026-12-26T10:00:00.000Z";
const roomDir = "_rooms/workshop";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "yotile-workspace-search-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  async function write(file, text) {
    const target = path.join(root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, text);
  }
  function message(id, text, more = {}) {
    return JSON.stringify({
      id,
      text,
      senderName: "主人",
      senderType: "human",
      createdAt: timestamp,
      ...more,
    });
  }
  await Promise.all([
    write("SHARED.md", "# 共享记忆\n金属打样流程由demo-bot跟进。\nAcme vendor list\n"),
    write("alpha/bot.json", JSON.stringify(alpha)),
    write("alpha/MEMORY.md", "# 记忆\n- 金属打样报价为 38 元。\n"),
    write("alpha/STATE.md", "正在跟进金属打样交期。\n"),
    write("alpha/memory/2026-12-26.md", "李明确认金属打样和尺寸。\n"),
    write("alpha/people/李明.md", "金属打样联系人。\n"),
    write("beta/bot.json", JSON.stringify(beta)),
    write("beta/MEMORY.md", "# 记忆\n- Keep an AcMe calibration sample.\n"),
    write("beta/STATE.md", "Acme needs a new checklist.\n"),
    write("beta/notes/2026-12-26.md", "Acme sent the first batch.\n"),
    write("beta/people/Alice.md", "Handles Acme orders.\n"),
    write(roomDir + "/room.json", JSON.stringify({ title: "协作工坊", topic: "新品验收" })),
    write(
      roomDir + "/transcript.jsonl",
      [
        message("zh", "李明反馈金属支架打样报价 52 元一件"),
        message("en", "ACME expects final QC tomorrow", {
          senderName: "Review Bot",
          senderType: "bot",
          senderBotId: beta.id,
        }),
        message("empty", "  ", { senderName: "Review Bot" }),
        message("divider", "金属打样 ACME", { kind: "divider" }),
        "{partial",
      ].join("\n") + "\n",
    ),
  ]);
  const search = (query, options) =>
    searchWorkspace({ root, bots: [alpha, beta], rooms, query, ...options });
  return { root, search, write, message };
}

test("searches shared memory, Bot layers, and room transcripts together", async (t) => {
  const { search } = await fixture(t);
  const { hits } = await search("金属打样");
  assert.deepEqual(
    new Set(hits.map(({ kind }) => kind)),
    new Set(["shared_memory", "bot_memory", "room_message"]),
  );
  const shared = hits.find(({ kind }) => kind === "shared_memory");
  assert.equal(shared.title, "全局共享记忆 (SHARED.md)");
  assert.match(shared.snippet, /金属打样/);
  const memory = hits.filter(({ kind }) => kind === "bot_memory");
  assert.deepEqual(
    new Set(memory.map(({ sourceLabel }) => sourceLabel)),
    new Set(["MEMORY.md", "STATE.md", "memory/2026-12-26.md", "people/李明.md"]),
  );
  for (const hit of memory) {
    assert.equal(hit.botId, alpha.id);
    assert.equal(hit.botName, alpha.name);
    assert.equal(hit.botIcon, alpha.icon);
    assert.equal(hit.botColor, alpha.color);
    assert.deepEqual(hit.botAvatarAppearance, alpha.avatarAppearance);
    assert.ok(Number.isFinite(Date.parse(hit.updatedAt)));
  }
  assert.equal(hits.find(({ kind }) => kind === "room_message").messageId, "zh");
  assert.ok(
    hits.every(({ score }, i) => score > 0 && score <= 1 && (!i || hits[i - 1].score >= score)),
  );
});

test("filters scopes and matches case-insensitive English across Bots", async (t) => {
  const { search } = await fixture(t);
  const { hits } = await search("aCmE", { scope: "memory" });
  assert.ok(hits.every(({ kind }) => kind !== "room_message"));
  const memory = hits.filter(({ kind }) => kind === "bot_memory");
  assert.deepEqual(
    new Set(memory.map(({ source }) => source)),
    new Set(["memory", "state", "note", "person"]),
  );
  assert.ok(memory.every(({ botId }) => botId === beta.id));
  assert.ok(memory.some(({ sourceLabel }) => sourceLabel === "notes/2026-12-26.md"));
  const result = await search("AcMe", { scope: "rooms" });
  assert.deepEqual(
    result.hits.map(({ messageId }) => messageId),
    ["en"],
  );
  assert.deepEqual(result.hits[0], {
    kind: "room_message",
    roomId: rooms[0].id,
    roomName: "协作工坊",
    messageId: "en",
    senderName: "Review Bot",
    senderType: "bot",
    senderBotId: beta.id,
    createdAt: timestamp,
    score: 1,
    snippet: "ACME expects final QC tomorrow",
  });
});

test("matches conversational CJK, sender names, and room title or topic", async (t) => {
  const { search } = await fixture(t);
  for (const [query, messageId] of [
    ["之前李明那边金属打样报价是多少？", "zh"],
    ["review bot", "en"],
    ["协作工坊", "en"],
    ["新品验收", "en"],
  ]) {
    const { hits } = await search(query, { scope: "rooms" });
    assert.deepEqual(
      hits.map((hit) => hit.messageId),
      [messageId],
      query,
    );
  }
});

test("returns no hits for blank queries and enforces ranked total limits", async (t) => {
  const { search, write } = await fixture(t);
  assert.deepEqual(await search(" \t\n　"), { hits: [] });
  assert.deepEqual(await search("not-present"), { hits: [] });
  await write("SHARED.md", Array.from({ length: 105 }, (_, i) => "Acme reference " + i).join("\n"));
  const { hits } = await search("ACME", { limit: 1000 });
  assert.equal(hits.length, 100);
  assert.equal((await search("ACME")).hits.length, 30);
  assert.deepEqual((await search("ACME", { limit: "2" })).hits, hits.slice(0, 2));
  assert.equal((await search("ACME", { limit: -1 })).hits.length, 1);
});

test("HTTP query helper discovers live Bot and room layouts with bounded reads", async (t) => {
  const { root, write, message } = await fixture(t);
  await write("alpha/STATE.md", "x".repeat(1024 * 1024 + 1) + " oversized-only");
  await write(roomDir + "/room.json", JSON.stringify({ name: "设备联调", description: "Cutover" }));
  await write(
    roomDir + "/messages.jsonl",
    [
      message("stale", "expired-marker"),
      "x".repeat(4 * 1024 * 1024),
      message("live", "live marker", { senderType: "bot", botId: alpha.id }),
    ].join("\n"),
  );
  const query = (params) =>
    searchFromUrl(root, new URL("http://localhost/bots/search?" + new URLSearchParams(params)));
  const room = await query({ q: "live marker", scope: "rooms", limit: "1" });
  assert.equal(room.hits[0].messageId, "live");
  assert.equal(room.hits[0].roomName, "设备联调");
  assert.equal(room.hits[0].senderBotId, alpha.id);
  assert.equal((await query({ q: "CUTOVER" })).hits[0].messageId, "live");
  assert.equal((await query({ q: "ACME", scope: "rooms" })).hits[0].messageId, "en");
  assert.deepEqual(await query({ q: "expired-marker", scope: "rooms" }), { hits: [] });
  assert.deepEqual(await query({ q: "oversized-only", scope: "memory" }), { hits: [] });
  assert.ok(
    (await query({ q: "金属打样", scope: "memory" })).hits.some(({ botId }) => botId === alpha.id),
  );
  await assert.rejects(query({ q: "live", scope: "bad" }), { status: 400 });
});
