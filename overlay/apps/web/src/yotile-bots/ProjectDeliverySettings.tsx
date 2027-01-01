import { useState, type ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { cardClass, SaveError, selectClass, useManagementAction } from "./ManagementPanels";
import { saveProjectDelivery, type DeliveryPolicy, type DeliveryProject } from "./delivery";
import { useYotileText } from "./i18n";

const defaults: DeliveryPolicy = {
  enabled: false,
  baseRef: "origin/main",
  reviewPolicy: "risk_based",
  checkCommands: [],
  environments: [],
};

const trackerId = /^[a-z0-9_-]{1,128}$/i;
const githubRepo = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/i;

type TrackerField = (typeof customFields)[number];
const customFields = ["workspaceId", "projectId", "repo"] as const;

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid min-w-0 gap-1 text-sm">
      <span>{label}</span>
      {children}
    </label>
  );
}

export function ProjectDeliverySettings({
  botId,
  project,
  canWrite,
  saved,
}: {
  botId: string;
  project: DeliveryProject;
  canWrite: boolean;
  saved: () => void;
}) {
  const { text } = useYotileText();
  const trackerFields = {
    workspaceId: { label: text("Workspace ID", "工作区 ID"), maxLength: 128 },
    projectId: { label: text("Project ID", "项目 ID"), maxLength: 128 },
    repo: { label: text("Repository", "仓库"), maxLength: 256 },
  };
  const policy = project.delivery ?? defaults;
  const initialTracker = policy.tracker;
  const initialAdapter = initialTracker?.adapter ?? "";
  const customAdapter = initialAdapter === "github" ? "" : initialAdapter;
  const [draft, setDraft] = useState(initialTracker);
  const adapter = draft?.adapter ?? "";
  const fields: TrackerField[] =
    adapter === "github"
      ? ["repo"]
      : adapter
        ? customFields.filter((field) => initialTracker?.[field])
        : [];

  const action = useManagementAction();
  const editable = canWrite && project.permission === "owner" && project.ownerBotId === botId;
  const repo = draft?.repo?.trim() ?? "";
  const dirty =
    adapter !== initialAdapter ||
    fields.some((field) => (draft?.[field]?.trim() ?? "") !== (initialTracker?.[field] ?? ""));
  const invalid =
    (adapter === "github" &&
      (!githubRepo.test(repo) || [".", ".."].includes(repo.split("/")[1] ?? ""))) ||
    fields.some((field) => {
      const value = draft?.[field]?.trim();
      return field !== "repo" && !!value && !trackerId.test(value);
    });

  return (
    <form
      className={cardClass}
      aria-label={text("Issue Tracker Binding", "工单平台绑定")}
      onSubmit={(event) => {
        event.preventDefault();
        if (!editable || !dirty || invalid || action.busy) return;
        void action.run(async () => {
          await saveProjectDelivery(botId, project, {
            ...policy,
            enabled: !!draft,
            baseRef: policy.baseRef || defaults.baseRef,
            tracker: draft && {
              ...draft,
              ...Object.fromEntries(
                fields.map((field) => [field, draft[field]?.trim() || undefined]),
              ),
            },
          });
          saved();
        });
      }}
    >
      <h3 className="text-sm font-semibold">{text("Issue Tracker Binding", "工单平台绑定")}</h3>
      <p className="text-xs text-muted-foreground">
        {text(
          "Link the issue tracker repository or project here. Document required checks, reviews, and releases in project docs or the repository’s AGENTS.md.",
          "仅绑定关联的工单仓库/项目。必跑检查、评审与发版说明建议写在项目文档或仓库 AGENTS.md。",
        )}
      </p>
      <fieldset disabled={!editable || action.busy} className="min-w-0 space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={text("Issue Tracker", "工单平台")}>
            <select
              className={selectClass}
              value={adapter}
              onChange={(event) => {
                const value = event.target.value;
                setDraft(
                  value === initialAdapter
                    ? initialTracker
                    : value
                      ? { adapter: value }
                      : undefined,
                );
              }}
            >
              <option value="">{text("Unbound", "未绑定")}</option>
              <option value="github">GitHub</option>
              {customAdapter && (
                <option value={customAdapter}>
                  {text(`Custom Adapter (${customAdapter})`, `自定义适配器（${customAdapter}）`)}
                </option>
              )}
            </select>
          </Field>
          {draft &&
            fields.map((field) => {
              const { label, maxLength } = trackerFields[field];
              const fieldLabel =
                adapter === "github"
                  ? text("GitHub Repository (owner/repo)", "GitHub 仓库（owner/repo）")
                  : label;
              return (
                <Field key={field} label={fieldLabel}>
                  <Input
                    value={draft[field] ?? ""}
                    maxLength={maxLength}
                    placeholder={adapter === "github" ? "owner/repo" : undefined}
                    onChange={(event) => setDraft({ ...draft, [field]: event.target.value })}
                  />
                </Field>
              );
            })}
        </div>
        {editable && dirty && invalid && (
          <p className="text-xs text-muted-foreground">
            {adapter === "github"
              ? text(
                  "Enter a valid GitHub repository in owner/repo format.",
                  "请输入有效的 GitHub 仓库（owner/repo）。",
                )
              : text("Check the workspace and project IDs.", "请检查工作区 ID 和项目 ID。")}
          </p>
        )}
        {editable && (
          <Button type="submit" size="sm" disabled={!dirty || invalid || action.busy}>
            {text("Save Binding", "保存绑定")}
          </Button>
        )}
      </fieldset>
      <SaveError error={action.error} />
    </form>
  );
}
