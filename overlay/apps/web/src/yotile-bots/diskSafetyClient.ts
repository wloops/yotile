import * as Schema from "effect/Schema";
import { request } from "./client";
import { pickLocale } from "./i18n";

const endpoint = "/maintenance/cleanup";
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const kind = Schema.Literals(["worktree", "artifact", "backup"]);
const grade = Schema.Literals(["green", "yellow", "red"]);
const identity = Schema.Struct({
  host: Schema.String,
  path: Schema.String,
  dev: Schema.String,
  ino: Schema.String,
  head: Schema.NullOr(Schema.String),
  digest: Schema.String,
});
const asset = {
  kind,
  projectId: Schema.NullOr(Schema.String),
  path: Schema.String,
  identity,
};
const candidate = Schema.Struct({
  ...asset,
  grade,
  approvable: Schema.Boolean,
  bytes: Schema.NullOr(count),
  reasons: Schema.Array(Schema.Struct({ code: Schema.String, grade })),
  evidence: Schema.Struct({
    git: Schema.Unknown,
    nested: Schema.Unknown,
    threads: Schema.Unknown,
    reverseDependencies: Schema.Unknown,
    recovery: Schema.Unknown,
  }),
});
const item = Schema.Struct({
  id: Schema.String,
  state: Schema.Literals([
    "auto_queued",
    "approved",
    "quarantined",
    "restored",
    "purged",
    "needs-review",
  ]),
  asset: Schema.Struct(asset),
  expiresAt: Schema.NullOr(Schema.String),
  noticePending: Schema.Boolean,
  pending: Schema.optionalKey(Schema.NullOr(Schema.String)),
  reason: Schema.NullOr(Schema.String),
});
const settings = Schema.Struct({
  enabled: Schema.Boolean,
  projects: Schema.Array(Schema.String),
  batchLimit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(50)),
});
const decodeStatus = Schema.decodeUnknownSync(
  Schema.Struct({
    host: Schema.String,
    available: Schema.Boolean,
    canManageHost: Schema.Boolean,
    settings,
    projects: Schema.Array(
      Schema.Struct({
        projectId: Schema.String,
        path: Schema.String,
        eligible: Schema.Boolean,
      }),
    ),
    candidates: Schema.Array(candidate),
    items: Schema.Array(item),
    estimatedBytes: Schema.NullOr(count),
    recovery: Schema.NullOr(Schema.Struct({ keep: count, count: count, usableCount: count })),
    issues: Schema.Array(Schema.String),
  }),
);
const decodeReceipt = Schema.decodeUnknownSync(Schema.Struct({ ok: Schema.Literal(true) }));

export type CleanupStatus = ReturnType<typeof decodeStatus>;
export type CleanupCandidate = typeof candidate.Type;
export type CleanupItem = typeof item.Type;
export type CleanupSettings = typeof settings.Type;
export type CleanupAction =
  | { type: "settings"; body: CleanupSettings & { confirmed: true } }
  | { type: "approve"; body: Pick<CleanupCandidate, "identity" | "kind" | "projectId"> }
  | { type: "restore"; body: { id: string } }
  | { type: "release"; body: { id: string; confirmed: true } };

export async function getCleanupStatus() {
  const data = await request<unknown>(endpoint);
  try {
    return decodeStatus(data);
  } catch {
    throw new Error(
      pickLocale(
        "The local daemon returned an invalid disk cleanup status",
        "本机守护进程返回的磁盘清理状态格式无效",
      ),
    );
  }
}

export async function sendCleanupAction({ type, body }: CleanupAction) {
  const data = await request<unknown>(endpoint + "/" + type, "POST", body, 60_000);
  try {
    decodeReceipt(data);
  } catch {
    throw new Error(
      pickLocale("The local daemon did not confirm the operation", "本机守护进程未确认操作结果"),
    );
  }
}
