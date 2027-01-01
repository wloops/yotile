import { createHash } from "node:crypto";
import { document } from "./storage/repository.mjs";
import { validateSnapshot } from "./storage/migration.mjs";
import { storageError } from "./storage/errors.mjs";

export const offline = () => storageError(503, "Hub is offline. The local cache is read-only.", "HUB_OFFLINE_READ_ONLY");
const invalidSnapshot = () => storageError(502, "Hub returned an invalid snapshot");

export class HubClient {
  #token;
  #controller = new AbortController();
  #timer;
  #refresh;
  #revision = null;
  #snapshotDocumentRevision = null;
  #healthy = false;
  #readOnly = true;
  #writeRevision = null;
  #stream;
  #sseOnline = false;
  #hubDeviceId = null;
  #deviceId = null;
  #backupStatus = null;
  #hostContextRevision = null;
  #configurationId;
  onHostContext = null;
  constructor({ url, token, onSnapshot, pollMs = 1500, timeoutMs = 2500 }) {
    const parsed = URL.parse(url ?? "");
    if (!parsed || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash ||
        (parsed.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)))
      throw new TypeError("Hub URL must use HTTPS or loopback HTTP, without credentials");
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(token ?? "")) throw new TypeError("Hub device credential is missing or invalid");
    this.url = parsed.href.replace(/\/+$/, "");
    this.#configurationId = createHash("sha256").update(JSON.stringify([this.url, token])).digest("hex");
    this.#token = token;
    this.onSnapshot = onSnapshot;
    this.pollMs = pollMs;
    this.timeoutMs = timeoutMs;
  }

  status() { return { degraded: !this.#healthy, readOnly: !this.#healthy || this.#readOnly,
    sseOnline: this.#sseOnline && this.#healthy, hubUrl: this.url, hubDeviceId: this.#hubDeviceId, hostId: this.#deviceId,
    hostConfigId: this.#configurationId,
    upstream: this.#backupStatus }; }

  async #request(endpoint, body, signal = AbortSignal.timeout(this.timeoutMs)) {
    let response;
    try {
      response = await fetch(this.url + "/hub/v1/" + endpoint, { method: body === undefined ? "GET" : "POST",
        signal: AbortSignal.any([signal, this.#controller.signal]), redirect: "error",
        headers: { Authorization: "Bearer " + this.#token, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch { this.#healthy = false; throw offline(); }
    if (!response.ok && !["mutate", "ack", "room-events", "thread-focus-proof", "host-context"].includes(endpoint)) {
      this.#healthy = false;
      await response.body?.cancel();
      throw offline();
    }
    return response;
  }

  async #json(endpoint, body, signal) {
    const response = await this.#request(endpoint, body, signal);
    try {
      const value = await response.json();
      if (!response.ok) {
        if (response.status === 401 && value.error === "Invalid Hub device credential") {
          this.#healthy = false;
          throw offline();
        }
        return { status: response.status, contentType: "application/json", body: Buffer.from(JSON.stringify(value)).toString("base64") };
      }
      return value;
    }
    catch { this.#healthy = false; throw offline(); }
  }

  refresh() {
    if (this.#refresh) return this.#refresh;
    this.#refresh = this.#update().catch((error) => { this.#healthy = false; throw error; })
      .finally(() => { this.#refresh = null; });
    return this.#refresh;
  }

  async #update() {
    const health = await this.#json("health");
    this.#deviceId = health.deviceId ?? null;
    this.#hubDeviceId = health.hubDeviceId ?? null;
    this.#backupStatus = health.backupStatus ?? null;
    this.#writeRevision = health.writeRevision;
    if (health.writeRevision !== this.#snapshotDocumentRevision) {
      const { manifest, documents } = await this.#json("snapshot");
      if (!Array.isArray(documents)) throw invalidSnapshot();
      const files = documents.map(({ key, kind, base64 }) => {
        if (typeof base64 !== "string") throw invalidSnapshot();
        const content = Buffer.from(base64, "base64");
        if (content.toString("base64") !== base64) throw invalidSnapshot();
        return document({ key, kind, content });
      });
      const revision = validateSnapshot(manifest, files);
      await this.onSnapshot(files, revision);
      this.#revision = revision;
      this.#snapshotDocumentRevision = health.writeRevision;
    }
    if (health.latestRevision !== this.#hostContextRevision) {
      const context = await this.#json("host-context");
      if (context.status === 404) {
        // An older Hub can still relay online turns, but cannot seed the offline boundary mirror.
      } else if (context.status !== undefined) throw offline();
      else await this.onHostContext?.(context);
      this.#hostContextRevision = health.latestRevision;
    }
    if (Number.isSafeInteger(health.latestRevision)) this.#revision = Math.max(this.#revision ?? 0, health.latestRevision);
    this.#healthy = true;
    this.#readOnly = health.readOnly === true;
    return this.#revision;
  }


  roomEvents(request, registration, signal) { return this.#request("room-events", { request, registration }, signal); }

  async acknowledge(delivery) {
    const response = await this.#request("ack", delivery);
    const result = await response.json();
    if (!response.ok) throw storageError(response.status, "Hub could not acknowledge local T3 receipt");
    if (result.acknowledged !== true) throw invalidSnapshot();
    return result;
  }

  async mutate(request, { expectedRevision = this.#writeRevision, registration, signal } = {}) {
    const result = await this.#json("mutate", { request, expectedRevision, registration }, signal);
    if (!Number.isSafeInteger(result.status) || result.status < 200 || result.status > 599) throw invalidSnapshot();
    return result;
  }

  async start({ verifyThreadFocus } = {}) {
    await this.refresh().catch(() => {});
    if (this.#controller.signal.aborted) return;
    const tick = () => {
      void this.refresh().catch(() => {});
      if (!this.#stream) this.#stream = this.#listen(verifyThreadFocus).finally(() => { this.#stream = null; });
    };
    tick();
    this.#timer = setInterval(tick, this.pollMs).unref();
  }

  async #listen(verifyThreadFocus) {
    // A silent stream is recycled periodically; polling also detects outages and missed events.
    try {
      const response = await this.#request(verifyThreadFocus ? "events?threadFocus=1" : "events", undefined, AbortSignal.timeout(60_000));
      this.#sseOnline = true;
      const sendFocusProof = async (payload) => {
        const { checkId, ...target } = JSON.parse(payload);
        const proof = await this.#request("thread-focus-proof", { checkId, ...verifyThreadFocus(target) });
        await proof.body?.cancel();
      };
      const decoder = new TextDecoder();
      let pending = "";
      for await (const chunk of response.body) {
        pending += decoder.decode(chunk, { stream: true });
        if (pending.length > 8192) break;
        const events = pending.split("\n\n");
        pending = events.pop();
        for (const event of events) {
          if (event.includes("\nevent: revision\n")) void this.refresh().catch(() => {});
          const prefix = "event: thread-focus-check\ndata: ";
          if (verifyThreadFocus && event.startsWith(prefix)) void sendFocusProof(event.slice(prefix.length)).catch(() => {});
        }
      }
    } catch { /* The next refresh reports connection state. */ }
    finally { this.#sseOnline = false; }
  }

  close() {
    clearInterval(this.#timer);
    this.#controller.abort();
  }
}
