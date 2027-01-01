import { randomUUID } from "node:crypto";
import { storageError } from "./storage/errors.mjs";
import { protectCredential } from "./storage/repository.mjs";
import { snapshotManifest } from "./storage/migration.mjs";

export async function readHubBody(req, max = 24_000_000) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") throw storageError(415, "Expected application/json");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw storageError(413, "Request too large");
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw storageError(400, "Invalid JSON request"); }
}

export function requestNumber(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== "string" || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > max)
    throw storageError(400, "Invalid numeric query parameter");
  return Number(value);
}

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify(body));
}

export class HubServer {
  #streams = new Set();
  #focusChecks = new Map();
  #timer;
  constructor({ repo, hosts = "", mutate, acknowledge, roomEvents, hostContext, hubDeviceId, backupStatus }) {
    this.repo = repo;
    this.mutate = mutate;
    this.acknowledge = acknowledge;
    this.roomEvents = roomEvents;
    this.hostContext = hostContext;
    this.hubDeviceId = hubDeviceId;
    this.backupStatus = backupStatus;
    this.hosts = new Set(hosts.split(",").map((host) => host.trim().toLowerCase()).filter(Boolean));
    this.lastRevision = repo.latestRevision();
    this.#timer = setInterval(() => this.notify(), 1000).unref();
  }

  async handle(req, res) {
    try {
      const host = String(req.headers.host ?? "").toLowerCase();
      const bare = host.replace(/:\d+$/, "");
      if (!/^[a-z0-9.-]+(?::\d+)?$/.test(host) ||
          (!this.hosts.has(host) && !this.hosts.has(bare) && !["localhost", "127.0.0.1"].includes(bare)))
        throw storageError(403, "Invalid Hub Host");
      if (req.headers.origin || req.headers["sec-fetch-site"] || req.headers["sec-fetch-mode"] === "no-cors")
        throw storageError(403, "Hub requires a device connection");
      const authorization = req.headers.authorization;
      const device = this.repo.authenticateDevice(authorization);
      if (!device) throw storageError(401, "Invalid Hub device credential");
      protectCredential(authorization.slice("Bearer ".length));
      const url = new URL(req.url, "http://localhost");
      const method = req.method;
      if (method === "POST" && url.pathname === "/hub/v1/mutate") {
        const body = await readHubBody(req);
        const reauthenticate = () => this.repo.authenticateDevice(authorization);
        const current = reauthenticate();
        if (current?.id !== device.id) throw storageError(401, "Invalid Hub device credential");
        if (!current.canWrite && body.request?.method !== "GET") throw storageError(403, "Hub device is read-only", "HUB_DEVICE_READ_ONLY");
        const result = await this.mutate(current, body, reauthenticate);
        return json(res, 200, result);
      }
      if (method === "POST" && url.pathname === "/hub/v1/room-events" && this.roomEvents) {
        const body = await readHubBody(req, 32_000);
        const reauthenticate = () => this.repo.authenticateDevice(authorization);
        const current = reauthenticate();
        if (current?.id !== device.id) throw storageError(401, "Invalid Hub device credential");
        return await this.roomEvents(current, body, reauthenticate, res);
      }
      if (method === "POST" && url.pathname === "/hub/v1/ack" && this.acknowledge) {
        const body = await readHubBody(req, 4096);
        const reauthenticate = () => this.repo.authenticateDevice(authorization);
        const current = reauthenticate();
        if (current?.id !== device.id) throw storageError(401, "Invalid Hub device credential");
        if (!current.canWrite) throw storageError(403, "Hub device is read-only", "HUB_DEVICE_READ_ONLY");
        return json(res, 200, await this.acknowledge(current, body, reauthenticate));
      }
      if (method === "POST" && url.pathname === "/hub/v1/thread-focus-proof") {
        const { checkId, projectId, status, error } = await readHubBody(req, 4096);
        const current = this.repo.authenticateDevice(authorization);
        const check = this.#focusChecks.get(checkId);
        if (!current?.canWrite || check?.stream.deviceId !== current.id) throw storageError(403, "Invalid Hub focus verifier");
        if (typeof projectId === "string" && projectId.trim() && projectId.length <= 256 && !projectId.includes("\0") && status === undefined && error === undefined) {
          check.finish({ projectId });
        } else if (projectId === undefined && [409, 503].includes(status) && typeof error === "string" && error.length <= 256) {
          check.finish({ status, error });
        } else throw storageError(400, "Invalid Hub focus proof");
        return json(res, 200, { ok: true });
      }
      if (method !== "GET") throw storageError(405, "Unsupported Hub method");
      switch (url.pathname) {
        case "/hub/v1/health":
          return json(res, 200, { ok: true, latestRevision: this.repo.latestRevision(), writeRevision: this.repo.latestDocumentRevision(),
            authorizationRevision: this.repo.latestAuthorizationRevision(), readOnly: !device.canWrite, deviceId: device.id,
            hubDeviceId: this.hubDeviceId?.() ?? null, backupStatus: this.backupStatus?.() ?? null });
        case "/hub/v1/host-context": {
          if (!this.hostContext) throw storageError(404, "Unknown Hub endpoint");
          return json(res, 200, await this.hostContext(device));
        }
        case "/hub/v1/snapshot": {
          const { revision, documents } = this.repo.snapshot();
          return json(res, 200, { manifest: snapshotManifest(revision, documents), documents: documents.map(({ key, kind, content }) =>
            ({ key, kind, base64: Buffer.from(content).toString("base64") })) });
        }
        case "/hub/v1/revisions":
          return json(res, 200, { revisions: this.repo.revisions({ after: requestNumber(url.searchParams.get("after"), 0),
            limit: requestNumber(url.searchParams.get("limit"), 100, 1000) }), latestRevision: this.repo.latestRevision() });
        case "/hub/v1/search": {
          const scope = url.searchParams.get("scope") ?? undefined;
          if (scope && !["bot", "project", "global", "space", "rooms"].includes(scope)) throw storageError(400, "Invalid search scope");
          const scopeId = url.searchParams.get("scopeId");
          return json(res, 200, { hits: this.repo.search(url.searchParams.get("q") ?? "", { scope,
            scopeIds: scopeId ? [scopeId] : undefined, messages: scope === "rooms", limit: requestNumber(url.searchParams.get("limit"), 30, 1000) }) });
        }
        case "/hub/v1/events": {
          if (this.#streams.size >= 64) throw storageError(503, "Hub event streams are full");
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform",
            "X-Accel-Buffering": "no", "Connection": "keep-alive" });
          const stream = { res, deviceId: device.id, verifiesThreadFocus: device.canWrite && url.searchParams.get("threadFocus") === "1", revision: -1, at: 0 };
          this.#streams.add(stream);
          res.on("close", () => {
            this.#streams.delete(stream);
            for (const check of this.#focusChecks.values()) if (check.stream === stream) check.finish();
          });
          return this.notify();
        }
        default: throw storageError(404, "Unknown Hub endpoint");
      }
    } catch (error) {
      if (res.headersSent) return res.end();
      json(res, error.status ?? 500, { error: error.status ? error.message : "Hub operation failed", ...(error.status && error.code ? { code: error.code } : {}) });
    }
  }

  async verifyThreadFocus(deviceId, target) {
    const stream = [...this.#streams].findLast((stream) => stream.deviceId === deviceId &&
      stream.verifiesThreadFocus && !stream.res.writableEnded && !stream.res.destroyed);
    const unavailable = () => storageError(503, "会话所属设备未连接或暂时无法核验工作区", "THREAD_FOCUS_HOST_OFFLINE");
    if (!stream) throw unavailable();
    const checkId = randomUUID();
    const proof = await new Promise((resolve) => {
      const finish = (proof) => {
        clearTimeout(timer);
        this.#focusChecks.delete(checkId);
        resolve(proof);
      };
      const timer = setTimeout(finish, 1500).unref();
      this.#focusChecks.set(checkId, { stream, finish });
      stream.res.write("event: thread-focus-check\ndata: " + JSON.stringify({ checkId, ...target }) + "\n\n");
    });
    if (!proof) throw unavailable();
    if (proof.status) throw storageError(proof.status, proof.error);
    return { ...target, projectId: proof.projectId };
  }

  notify() {
    const revision = this.repo.latestRevision();
    this.lastRevision = revision;
    const active = new Set(this.repo.devices().filter((row) => row.revoked_at === null).map((row) => row.id));
    for (const stream of this.#streams) {
      if (!active.has(stream.deviceId) || stream.res.writableLength > 32_000) { stream.res.end(); continue; }
      if (stream.revision !== revision) {
        stream.res.write("id: " + revision + "\nevent: revision\ndata: " + JSON.stringify({ revision }) + "\n\n");
        stream.revision = revision;
        stream.at = Date.now();
      } else if (Date.now() - stream.at >= 5000) {
        stream.res.write(": heartbeat\n\n");
        stream.at = Date.now();
      }
    }
  }

  close() {
    clearInterval(this.#timer);
    for (const check of this.#focusChecks.values()) check.finish();
    for (const { res } of this.#streams) res.end();
    this.#streams.clear();
  }
}
