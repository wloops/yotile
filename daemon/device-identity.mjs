import { createPublicKey, randomUUID, verify } from "node:crypto";
import { fail, sha256 } from "./memory-store.mjs";

function canonicalPublicKey(key) {
  if (typeof key !== "string" || key.length > 160) fail(400, "无效设备公钥");
  try {
    const publicKey = createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" });
    if (publicKey.asymmetricKeyType !== "ec" || publicKey.asymmetricKeyDetails.namedCurve !== "prime256v1")
      throw Error();
    return publicKey.export({ format: "der", type: "spki" }).toString("base64");
  } catch {
    fail(400, "无效设备公钥");
  }
}

export function createDeviceIdentity({ load, save, consumePairing, listBotIds }) {
  const challenges = new Map();
  function nonce(sharedId, audience = null) {
    const id = sharedId ?? randomUUID();
    challenges.set(id, { expires: Date.now() + 30_000, audience });
    if (challenges.size > 1024) challenges.delete(challenges.keys().next().value);
    return id;
  }
  function pair({ code, key }) {
    if (typeof code !== "string" || !/^[a-f0-9]{64}$/.test(code) || typeof key !== "string" || key.length > 160)
      fail(400, "无效设备配对信息");
    const canonical = canonicalPublicKey(key);
    consumePairing(sha256(code));
    const id = randomUUID();
    const botIds = listBotIds();
    save({ ...load(), [id]: { key: canonical, botIds } });
    return { id, botIds };
  }
  function autoPair({ key }) {
    const canonical = canonicalPublicKey(key);
    const id = randomUUID();
    const botIds = listBotIds();
    save({ ...load(), [id]: { key: canonical, allBots: true, botIds } });
    return { id, botIds };
  }
  function validate(proof, method, url, raw, audience, lookup) {
    const parts = /^YotileDevice ([a-f0-9-]{36}) ([a-f0-9-]{36}) ([A-Za-z0-9+/=]{88})$/.exec(proof);
    if (!parts) fail(401, "无效设备请求");
    const [, id, nonce, signature] = parts;
    const entry = lookup(id);
    const challenge = challenges.get(nonce);
    if (!entry || !challenge || challenge.audience !== audience || challenge.expires <= Date.now()) fail(401, "设备会话已撤销或请求已过期");
    const message = JSON.stringify(["yotile-device-v1", id, nonce, method, url, sha256(raw)]);
    if (!verify("sha256", Buffer.from(message), { key: Buffer.from(entry.key, "base64"), format: "der", type: "spki", dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64")))
      fail(401, "设备请求签名无效");
    return { id, nonce };
  }
  function authenticate(proof, method, url, raw, audience = null, { consume = true } = {}) {
    const { id, nonce } = validate(proof, method, url, raw, audience, (id) => load()[id]);
    if (consume) challenges.delete(nonce);
    return id;
  }
  function verifyDelegation({ id, key }, proof, method, url, raw, audience) {
    const entry = { key: canonicalPublicKey(key) };
    validate(proof, method, url, raw, audience, (requested) => requested === id ? entry : null);
  }
  function consume(proof) {
    const nonce = /^YotileDevice [a-f0-9-]{36} ([a-f0-9-]{36}) [A-Za-z0-9+/=]{88}$/.exec(proof)?.[1];
    if (nonce) challenges.delete(nonce);
  }
  function scope(id, { interactive = false } = {}) {
    const entry = load()[id];
    if (!entry) fail(401, "设备已撤销");
    const live = listBotIds();
    if (interactive || entry.allBots) return live;
    const liveSet = new Set(live);
    return entry.botIds.filter((botId) => liveSet.has(botId));
  }
  function canManageHost(id) {
    return Boolean(id && Object.hasOwn(load(), id));
  }
  function revoke(id) {
    scope(id);
    const next = { ...load() };
    delete next[id];
    save(next);
  }
  return { nonce, pair, autoPair, authenticate, verifyDelegation, consume, scope, canManageHost, revoke };
}
