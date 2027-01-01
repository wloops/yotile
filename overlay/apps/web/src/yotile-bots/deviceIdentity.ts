import { pickLocale } from "./i18n";
import { readDeviceRevocation } from "./deviceRevocation";

interface DeviceKey {
  id: string;
  privateKey: CryptoKey;
}

async function storeKey(
  mode: "read" | "write",
  record?: DeviceKey,
): Promise<DeviceKey | undefined> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("yotile-device", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("identity");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("identity", mode === "read" ? "readonly" : "readwrite");
      const store = tx.objectStore("identity");
      const request =
        mode === "read"
          ? store.get("local")
          : record
            ? store.put(record, "local")
            : store.delete("local");
      tx.oncomplete = () => resolve(mode === "read" ? request.result : record);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export const loadDeviceKey = () => storeKey("read");
export const forgetDeviceKey = () => storeKey("write");
const b64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const encode = (text: string) => new TextEncoder().encode(text);
export const daemonOrigin = () =>
  "http://127.0.0.1:" + Number(import.meta.env.VITE_YOTILE_BOTS_PORT || "28426");

async function generateAndRegister(
  endpoint: string,
  payload: (key: string) => Record<string, string>,
  errorMessage: string,
  accept: () => boolean,
  allowRevoked: boolean,
) {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
    "verify",
  ]);
  const key = b64(await crypto.subtle.exportKey("spki", keys.publicKey));
  const response = await fetch(daemonOrigin() + endpoint, {
    method: "POST",
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    signal: AbortSignal.timeout(5000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload(key)),
  });
  if (!response.ok) throw new Error(errorMessage);
  const { id, botIds } = (await response.json()) as { id: string; botIds: string[] };
  const record = { id, privateKey: keys.privateKey };
  const superseded = () => (!allowRevoked && readDeviceRevocation()) || !accept();
  if (superseded()) throw new Error(pickLocale("Device pairing was superseded", "设备配对已被更新的操作取代"));
  await storeKey("write", record);
  // Revocation can land while IndexedDB is committing. Never leave a late key usable on disk.
  if (superseded()) {
    await storeKey("write");
    throw new Error(pickLocale("Device pairing was superseded", "设备配对已被更新的操作取代"));
  }
  return { record, botIds };
}

export function pairDeviceKey(code: string, accept: () => boolean = () => true) {
  return generateAndRegister(
    "/bots/device/pair",
    (key) => ({ code, key }),
    pickLocale(
      "Device pairing failed. Check the one-time pairing code.",
      "设备配对失败，请核对本机一次性配对码",
    ),
    accept,
    true,
  );
}

export function autoPairDeviceKey(accept: () => boolean = () => true, explicit = false) {
  return generateAndRegister(
    "/bots/device/auto-pair",
    (key) => ({ key }),
    pickLocale(
      "Automatic pairing failed. Check that the local Yotile service is running.",
      "本机自动配对失败，请确认本机 Yotile 服务正在运行",
    ),
    accept,
    explicit,
  );
}

export async function deviceProof(
  record: DeviceKey,
  method: string,
  path: string,
  raw: string,
  signal: AbortSignal,
) {
  if (readDeviceRevocation() && !(method === "DELETE" && path === "/bots/device/session"))
    throw new Error(pickLocale("The local device identity was revoked", "本机设备身份已撤销"));
  const localTurn = /\/turn$/.test(path) && !/\"remote\"\s*:\s*true/.test(raw);
  const localAck = /\/context\/ack$/.test(path) && !/\"remote\"\s*:\s*true/.test(raw);
  const localRead = method === "GET" && !/(?:thread-focus|rooms|revisions|delivery-runs|kernel\/freezes|bots\/search)/.test(path);
  const challenge = localRead ? "?local=1" : localTurn || localAck ? "?preferLocal=1" : "";
  const response = await fetch(daemonOrigin() + "/bots/device/challenge" + challenge, {
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    signal,
  });
  if (!response.ok)
    throw new Error(
      pickLocale("Could not get the device authentication challenge", "无法获取设备认证挑战"),
    );
  const { nonce } = (await response.json()) as { nonce: string };
  const digest = await crypto.subtle.digest("SHA-256", encode(raw));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    record.privateKey,
    encode(JSON.stringify(["yotile-device-v1", record.id, nonce, method, path, hex])),
  );
  return "YotileDevice " + record.id + " " + nonce + " " + b64(signature);
}
