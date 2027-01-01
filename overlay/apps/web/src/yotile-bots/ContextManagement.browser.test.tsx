import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render, stubGlobal } from "../../test/render";
import { botRequest, disconnectIdentity } from "./client";
import { ContextDiagnostics, LocalIdentityPanel, RulesPanel } from "./ManagementPanels";
import { ProjectsPanel } from "./ProjectsPanel";
import { beginDelivery, trackDelivery, type TurnContext } from "./contextDelivery";

const botId = "10000000-0000-4000-8000-000000000001";
const projectId = "20000000-0000-4000-8000-000000000002";
const token = "fixture-authorization-only-for-this-test";
const project = {
  id: projectId,
  name: "Demo App",
  slug: "new-product",
  aliases: [],
  description: "",
  spaceId: null,
  ownerBotId: botId,
  collaborators: [],
  resources: [],
  status: "active",
  permission: "owner",
  revision: "p1",
};

it("keeps credentials in the loopback header and retains rule and project drafts on conflicts", async () => {
  let ruleWrite: unknown;
  let projectWrite: unknown;
  let connected = false;
  using _fetch = stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(url.hostname).toBe("127.0.0.1");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer " + token);
      expect(init?.redirect).toBe("error");
      expect(String(init?.body)).not.toContain(token);
      expect(url.href).not.toContain(token);
      if (url.pathname === "/bots/projects") {
        expect(url.searchParams.get("botId")).toBe(botId);
        connected = true;
        return Response.json({
          projects: [project],
          writesEnabled: true,
          sync: { enabled: false, state: "idle", lastSyncAt: null },
        });
      }
      if (url.pathname === "/bots/projects/" + projectId && init?.method === "PATCH") {
        projectWrite = JSON.parse(String(init.body));
        return Response.json({ error: "Project was updated" }, { status: 409 });
      }
      if (url.pathname === "/bots/projects/" + projectId) return Response.json(project);
      if (url.pathname.endsWith("/documents/project")) {
        return Response.json({ path: "PROJECT.md", revision: "d1", content: "Project overview" });
      }
      if (url.pathname === "/bots/playbooks/shared" && init?.method === "PUT") {
        ruleWrite = JSON.parse(String(init.body));
        return Response.json({ error: "Rules were updated" }, { status: 409 });
      }
      if (url.pathname === "/bots/playbooks/shared") {
        return Response.json({ id: "shared", revision: "r1", content: "Existing rules" });
      }
      throw Error("Unexpected fixture request: " + url.pathname);
    }),
  );
  try {
    {
      await using _view = await render(<LocalIdentityPanel botId={botId} />);
      const input = page.getByLabelText("Credential");
      await input.fill(token);
      await expect.element(input).toHaveValue(token);
      const form = (input.element() as HTMLInputElement).form!;
      expect(form.checkValidity()).toBe(true);
      form.requestSubmit();
      await vi.waitFor(() => expect(connected).toBe(true), { timeout: 1000 });
      await vi.waitFor(() => expect(document.body.textContent).toContain("Connected for this page session only"), {
        timeout: 1000,
      });
      expect(connected).toBe(true);
      expect(JSON.stringify(localStorage)).not.toContain(token);
      expect(JSON.stringify(sessionStorage)).not.toContain(token);
    }
    {
      await using _view = await render(<RulesPanel botId={botId} />);
      const editor = page.getByRole("textbox", { name: "Global principles" });
      await editor.fill("My rule draft");
      await page.getByRole("button", { name: "Save rules" }).click();
      await page.getByRole("button", { name: "Confirm shared rule changes" }).click();
      await expect.element(page.getByRole("alert")).toHaveTextContent("Rules were updated");
      await expect.element(editor).toHaveValue("My rule draft");
      expect(ruleWrite).toEqual({
        content: "My rule draft",
        expectedRevision: "r1",
        confirmed: true,
      });
    }
    {
      await using _view = await render(<ProjectsPanel botId={botId} />);
      await page.getByRole("button", { name: /Demo App/ }).click();
      await page.getByRole("button", { name: "Project Settings" }).click();
      const name = page.getByRole("textbox", { name: "Name", exact: true });
      await name.fill("Demo App Renamed");
      await page.getByRole("button", { name: "Save Project" }).click();
      await expect.element(page.getByRole("alert")).toHaveTextContent("Project was updated");
      await expect.element(name).toHaveValue("Demo App Renamed");
      expect(projectWrite).toMatchObject({
        botId,
        confirmed: true,
        revision: "p1",
        project: { name: "Demo App Renamed" },
      });
    }
  } finally {
    disconnectIdentity(botId);
  }
  await expect(botRequest(botId, "/projects")).rejects.toThrow("Connect with a local credential or pair this device first");
});

it("shows delivery metadata without the injected text and clears it on identity loss", async () => {
  using _fetch = stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (new URL(String(input)).pathname === "/bots") {
        return Response.json({ root: "", spaces: [], bots: [] });
      }
      return Response.json({ error: "offline fixture" }, { status: 503 });
    }),
  );
  const receiver = { botId, environmentId: "remote", threadId: "fixture-thread", remote: true };
  const context: TurnContext = {
    version: 1,
    deliveryId: "delivery-fixture",
    blocks: [
      { kind: "core", action: "replace", reason: "new", revision: "c1", text: "Private content sample" },
    ],
    diagnostics: {
      focus: { primaryProjectId: projectId },
      recall: { chars: 12, mode: "lexical", degradedReason: "semantic-unavailable" },
      playbooks: null,
      providerCache: null,
    },
  };
  const ack = vi.fn(async () => {});
  const settle = trackDelivery(receiver, context, beginDelivery(receiver), ack);
  await using _view = await render(<ContextDiagnostics botId={botId} />);
  await page.getByText("Awaiting delivery").click();
  await expect.element(page.getByText("Remote")).toBeVisible();
  await expect.element(page.getByText(/Provider cache\s+Unknown/)).toBeVisible();
  await expect.element(page.getByText(/Semantic search unavailable/)).toBeVisible();
  await expect.element(page.getByText("Private content sample")).not.toBeInTheDocument();
  expect(ack).not.toHaveBeenCalled();
  await settle("run-completed");
  await expect.element(page.getByText("Delivered")).toBeVisible();
  disconnectIdentity(botId);
  await expect.element(page.getByText("No context deliveries yet")).toBeVisible();
});

it("keeps the device private key non-exportable across IndexedDB reads", async () => {
  const { pairDeviceKey, loadDeviceKey, forgetDeviceKey, deviceProof } =
    await import("./deviceIdentity");
  const id = crypto.randomUUID();
  const nonce = crypto.randomUUID();
  let publicKey: CryptoKey | undefined;
  using _fetch = stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input)).pathname.endsWith("/device/challenge")) return Response.json({ nonce });
    const { key } = JSON.parse(String(init?.body));
    publicKey = await crypto.subtle.importKey(
      "spki",
      Uint8Array.from(atob(key), (c) => c.charCodeAt(0)),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return Response.json({ id, botIds: [botId] });
  });
  try {
    await pairDeviceKey("fixture-pairing-code");
    const restored = await loadDeviceKey();
    expect(restored?.id).toBe(id);
    expect(restored?.privateKey.extractable).toBe(false);
    const path = "/bots/device/session";
    const proof = await deviceProof(restored!, "GET", path, "", AbortSignal.timeout(1000));
    const [, signedId, signedNonce, signature] = proof.split(" ");
    expect([signedId, signedNonce]).toEqual([id, nonce]);
    const digest = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    expect(
      await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        publicKey!,
        Uint8Array.from(atob(signature!), (c) => c.charCodeAt(0)),
        new TextEncoder().encode(
          JSON.stringify(["yotile-device-v1", id, nonce, "GET", path, digest]),
        ),
      ),
    ).toBe(true);
  } finally {
    await forgetDeviceKey();
  }
});

it("switches an existing Bot credential to device proof immediately and never restores it after revocation", async () => {
  const {
    connectIdentity,
    pairLocalDevice,
    revokeLocalDevice,
    identityIds,
    refreshDeviceIdentity,
  } = await import("./client");
  const id = crypto.randomUUID();
  const nonce = crypto.randomUUID();
  const memory = "/" + botId + "/memory/remember";
  const authorization: Array<string | null> = [];
  let resumeSession!: (response: Response) => void;
  let sessionRequested = false;
  using _fetch = stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/device/challenge")) return Response.json({ nonce });
    if (path.endsWith("/device/pair")) return Response.json({ id, botIds: [botId] });
    if (path.endsWith("/projects")) return Response.json({ projects: [] });
    if (path.endsWith("/device/session")) {
      if (init?.method === "DELETE") return Response.json({ revoked: true });
      sessionRequested = true;
      return new Promise<Response>((resolve) => {
        resumeSession = resolve;
      });
    }
    if (path.endsWith(memory)) {
      const auth = new Headers(init?.headers).get("Authorization");
      authorization.push(auth);
      return auth?.startsWith("YotileDevice ")
        ? Response.json({ saved: true })
        : Response.json({ error: "paired device required" }, { status: 401 });
    }
    throw Error("Unexpected fixture path " + path);
  });
  try {
    await connectIdentity(botId, token);
    await pairLocalDevice("fixture-pairing-code");
    expect(await botRequest(botId, memory, "POST", { fact: "fixture" })).toEqual({ saved: true });
    expect(authorization[0]).toMatch(/^YotileDevice /);
    const refreshing = refreshDeviceIdentity();
    await vi.waitFor(() => expect(sessionRequested).toBe(true));
    await revokeLocalDevice();
    resumeSession(Response.json({ botIds: [botId] }));
    await refreshing;
    expect(identityIds()).not.toContain(botId);
    await expect(botRequest(botId, memory, "POST", { fact: "fixture" })).rejects.toThrow(
      "paired device required",
    );
    expect(authorization[1]).toBeNull();
  } finally {
    disconnectIdentity(botId);
  }
});

it("discards a late automatic pair after revocation and never signs with it after reload", async () => {
  const { pairLocalDevice, revokeLocalDevice, recoverDeviceForTurn } = await import("./client");
  const { loadDeviceKey } = await import("./deviceIdentity");
  const oldId = crypto.randomUUID();
  let releasePair!: () => void;
  let autoPairs = 0;
  let authorization: string | null = null;
  using _fetch = stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/device/challenge")) return Response.json({ nonce: crypto.randomUUID() });
    if (path.endsWith("/device/pair")) return Response.json({ id: oldId, botIds: [botId] });
    if (path.endsWith("/device/session")) {
      if (init?.method === "DELETE") return Response.json({ revoked: true });
      return Response.json({ error: "expired" }, { status: 401 });
    }
    if (path.endsWith("/device/auto-pair")) {
      autoPairs++;
      await new Promise<void>((resolve) => { releasePair = resolve; });
      return Response.json({ id: crypto.randomUUID(), botIds: [botId] });
    }
    if (path.endsWith("/memory/state")) {
      authorization = new Headers(init?.headers).get("Authorization");
      return Response.json({ error: "revoked" }, { status: 401 });
    }
    throw Error("Unexpected fixture path " + path);
  });
  try {
    await pairLocalDevice("fixture-pairing-code");
    const recovering = recoverDeviceForTurn();
    await vi.waitFor(() => expect(autoPairs).toBe(1));
    await revokeLocalDevice();
    releasePair();
    await expect(recovering).resolves.toBe(false);
    expect(await loadDeviceKey()).toBeUndefined();
    vi.resetModules();
    const reloaded = await import("./client");
    await expect(reloaded.botRequest(botId, "/" + botId + "/memory/state", "PUT", { content: "blocked" })).rejects.toThrow(
      "revoked",
    );
    expect(authorization).toBeNull();
  } finally {
    localStorage.removeItem("yotile-device:manually-revoked");
    vi.resetModules();
  }
});

it("keeps explicit device revocation across a page module reload", async () => {
  localStorage.setItem("yotile-device:manually-revoked", "1");
  let requests = 0;
  using _fetch = stubGlobal("fetch", async () => {
    requests++;
    return Response.json({ id: crypto.randomUUID(), botIds: [botId] });
  });
  vi.resetModules();
  try {
    const { refreshDeviceIdentity } = await import("./client");
    await refreshDeviceIdentity();
    expect(requests).toBe(0);
  } finally {
    localStorage.removeItem("yotile-device:manually-revoked");
    vi.resetModules();
  }
});
