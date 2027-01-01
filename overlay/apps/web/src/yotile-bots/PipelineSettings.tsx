import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import type {
  PipelineOptionField,
  PipelineOptionValue,
  PipelineSettingsPatch,
  PipelineStatus,
} from "./client";
import {
  cleanRows,
  EngineField,
  EngineSelect,
  SettingsActions,
  StringRows,
} from "./EngineSettingsFields";
import { useYotileText } from "./i18n";

function OptionEditor({
  field,
  value,
  onChange,
}: {
  field: PipelineOptionField;
  value: PipelineOptionValue | undefined;
  onChange: (value: PipelineOptionValue) => void;
}) {
  const { text } = useYotileText();
  const stringValue = typeof value === "string" ? value : "";
  switch (field.type) {
    case "select":
      return (
        <EngineSelect
          label={field.label}
          help={field.help}
          value={stringValue}
          options={field.options ?? []}
          onChange={onChange}
        />
      );
    case "string":
      return (
        <EngineField label={field.label} help={field.help}>
          {(id) => (
            <Input
              id={id}
              value={stringValue}
              placeholder={field.placeholder}
              onChange={(event) => onChange(event.currentTarget.value)}
            />
          )}
        </EngineField>
      );
    case "stringList":
      return (
        <StringRows
          label={field.label}
          itemLabel={field.label}
          values={
            Array.isArray(value)
              ? value.filter((item): item is string => typeof item === "string")
              : []
          }
          onChange={onChange}
          {...(field.help && { help: field.help })}
          {...(field.placeholder && { placeholder: field.placeholder })}
          addLabel={text("Add Item", "添加一项")}
        />
      );
    case "keywordGroups": {
      const groups = Array.isArray(value) ? value.filter(Array.isArray) : [];
      return (
        <fieldset className="space-y-2">
          <legend className="mb-1 text-xs font-medium">{field.label}</legend>
          {field.help && <p className="text-xs text-muted-foreground">{field.help}</p>}
          {groups.map((group, index) => (
            <div key={index} className="space-y-2 rounded-lg border border-border/70 p-3">
              <StringRows
                label={text("Keyword Group ", "关键词组 ") + (index + 1)}
                itemLabel={text("Group ", "第 ") + (index + 1) + text(" Keyword", " 组关键词")}
                addLabel={text("Add Keyword", "添加关键词")}
                values={group}
                onChange={(next) =>
                  onChange(groups.map((item, row) => (row === index ? next : item)))
                }
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onChange(groups.filter((_, row) => row !== index))}
              >
                {text("Remove Keyword Group ", "删除关键词组 ")} {index + 1}
              </Button>
            </div>
          ))}
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => onChange([...groups, [""]])}
          >
            {text("Add Keyword Group", "添加关键词组")}
          </Button>
        </fieldset>
      );
    }
  }
}

function cleanOption(value: PipelineOptionValue): PipelineOptionValue {
  if (typeof value === "string") return value.trim();
  if (value.some(Array.isArray))
    return (value as string[][]).map(cleanRows).filter((group) => group.length > 0);
  return cleanRows(value as string[]);
}

export function PipelineSettings({
  pipeline,
  busy,
  error,
  onCancel,
  onSave,
}: {
  pipeline: PipelineStatus;
  busy: boolean;
  error: string;
  onCancel: () => void;
  onSave: (settings: PipelineSettingsPatch, identityChanged: boolean) => void;
}) {
  const { text } = useYotileText();
  const [initial] = useState(pipeline);
  const [enabled, setEnabled] = useState(initial.enabled);
  const [projectName, setProjectName] = useState(initial.projectName);
  const [model, setModel] = useState(initial.t3?.model ?? "");
  const [baseRef, setBaseRef] = useState(initial.t3?.baseRef ?? "");
  const [edits, setEdits] = useState<Record<string, PipelineOptionValue>>({});
  const options = Object.fromEntries(
    Object.entries(edits).flatMap(([key, value]) => {
      const next = cleanOption(value);
      return JSON.stringify(next) ===
        JSON.stringify(initial.optionValues[key] ?? (Array.isArray(next) ? [] : ""))
        ? []
        : [[key, next]];
    }),
  );
  const t3 = {
    ...(model.trim() !== (initial.t3?.model ?? "") && { model: model.trim() }),
    ...(baseRef.trim() !== (initial.t3?.baseRef ?? "") && { baseRef: baseRef.trim() }),
  };
  const patch: PipelineSettingsPatch = {
    ...(enabled !== initial.enabled && { enabled }),
    ...(projectName.trim() !== initial.projectName && { projectName: projectName.trim() }),
    ...(Object.keys(t3).length && { t3 }),
    ...(Object.keys(options).length && { options }),
  };
  const identityChanged = initial.optionSchema.some(
    (field) => field.affectsIdentity && Object.hasOwn(options, field.key),
  );
  const invalid =
    !Object.keys(patch).length || !projectName.trim() || t3.model === "" || t3.baseRef === "";
  return (
    <form
      aria-label={text("Pipeline Settings", "流水线设置")}
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!invalid && !busy) onSave({ ...patch, revision: initial.revision }, identityChanged);
      }}
    >
      <fieldset disabled={busy} className="space-y-4">
        <label className="flex items-center justify-between gap-3 text-sm font-medium">
          {text("Enable Pipeline Schedule ", "启用流水线调度 ")}{" "}
          <Switch size="sm" checked={enabled} onCheckedChange={setEnabled} />
        </label>
        <EngineField label={text("Project Display Name", "项目显示名")}>
          {(id) => (
            <Input
              id={id}
              required
              value={projectName}
              onChange={(event) => setProjectName(event.currentTarget.value)}
            />
          )}
        </EngineField>
        {initial.optionSchema.map((field) => (
          <OptionEditor
            key={field.key}
            field={field}
            value={edits[field.key] ?? initial.optionValues[field.key]}
            onChange={(value) => setEdits((previous) => ({ ...previous, [field.key]: value }))}
          />
        ))}
        {initial.t3 && (
          <Collapsible className="border-t border-border/70 pt-3">
            <CollapsibleTrigger
              render={<Button type="button" variant="outline" size="sm" />}
              className="group"
            >
              <ChevronDown className="size-3.5 group-aria-expanded:rotate-180" />{" "}
              {text(" Advanced Execution Settings", " 高级执行设置")}
            </CollapsibleTrigger>
            <CollapsiblePanel className="space-y-3">
              <div className="pt-3">
                <EngineField label={text("Execution Model", "执行模型")}>
                  {(id) => (
                    <Input
                      id={id}
                      value={model}
                      onChange={(event) => setModel(event.currentTarget.value)}
                    />
                  )}
                </EngineField>
              </div>
              <EngineField label={text("Base Branch", "基线分支")}>
                {(id) => (
                  <Input
                    id={id}
                    value={baseRef}
                    onChange={(event) => setBaseRef(event.currentTarget.value)}
                  />
                )}
              </EngineField>
            </CollapsiblePanel>
          </Collapsible>
        )}
      </fieldset>
      {!!pipeline.bindings?.length && (
        <section
          aria-label={text("External Bindings", "外部绑定信息")}
          className="space-y-2 rounded-lg border border-border/70 bg-muted/30 p-3"
        >
          <h3 className="text-xs font-medium">
            {text("External Bindings ", "外部绑定信息 ")}{" "}
            <span className="font-normal text-muted-foreground">
              {text("(read-only)", "（只读）")}
            </span>
          </h3>
          <dl className="space-y-1.5 text-xs">
            {pipeline.bindings.map(({ label, value }, index) => (
              <div key={index} className="grid gap-x-3 gap-y-0.5 sm:grid-cols-[8rem_minmax(0,1fr)]">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="select-text wrap-anywhere">{value}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive-foreground">
          {error}
        </p>
      )}
      <SettingsActions busy={busy} invalid={invalid} onCancel={onCancel} />
    </form>
  );
}
