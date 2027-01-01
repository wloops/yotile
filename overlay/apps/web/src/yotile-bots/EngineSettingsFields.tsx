import { useId, type ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "~/components/ui/number-field";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "~/components/ui/sheet";
import { useYotileText } from "./i18n";

export function EngineField({
  label,
  help,
  children,
}: {
  label: string;
  help?: string | undefined;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="min-w-0 space-y-1.5">
      <label htmlFor={id} className="block text-xs font-medium">
        {label}
      </label>
      {children(id)}
      {help && <p className="text-xs text-muted-foreground">{help}</p>}
    </div>
  );
}

export function EngineNumber({
  label,
  value,
  onChange,
  min,
  max,
  step = 1,
  disabled,
}: {
  label: string;
  value: number | null;
  onChange: (value: number | null) => void;
  min: number;
  max: number;
  step?: number | "any";
  disabled?: boolean;
}) {
  const { text } = useYotileText();
  return (
    <EngineField label={label}>
      {(id) => (
        <NumberField
          id={id}
          size="sm"
          value={value}
          min={min}
          max={max}
          step={step}
          required
          disabled={disabled ?? false}
          onValueChange={onChange}
        >
          <NumberFieldGroup>
            <NumberFieldDecrement aria-label={text("Decrease ", "减少") + label} />
            <NumberFieldInput />
            <NumberFieldIncrement aria-label={text("Increase ", "增加") + label} />
          </NumberFieldGroup>
        </NumberField>
      )}
    </EngineField>
  );
}

export function EngineSelect({
  label,
  help,
  value,
  options,
  onChange,
}: {
  label: string;
  help?: string | undefined;
  value: string;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
}) {
  const { text } = useYotileText();
  return (
    <EngineField label={label} help={help}>
      {(id) => (
        <Select
          items={options}
          value={value}
          onValueChange={(next) => next !== null && onChange(next)}
        >
          <SelectTrigger id={id} size="sm" className="min-w-0">
            <SelectValue placeholder={text("Select an option", "请选择")} />
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      )}
    </EngineField>
  );
}

export function StringRows({
  label,
  itemLabel,
  values,
  onChange,
  help,
  placeholder,
  addLabel,
}: {
  label: string;
  itemLabel: string;
  values: string[];
  onChange: (values: string[]) => void;
  help?: string;
  placeholder?: string;
  addLabel?: string;
}) {
  const { text } = useYotileText();
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="mb-1 text-xs font-medium">{label}</legend>
      {help && <p className="text-xs text-muted-foreground">{help}</p>}
      {values.map((value, index) => (
        <div key={index} className="flex items-center gap-2">
          <Input
            aria-label={itemLabel + " " + (index + 1)}
            value={value}
            placeholder={placeholder}
            onChange={(event) => {
              const next = event.currentTarget.value;
              onChange(values.map((item, row) => (row === index ? next : item)));
            }}
          />
          <Button
            size="sm"
            variant="outline"
            type="button"
            aria-label={text("Remove ", "删除") + itemLabel + " " + (index + 1)}
            onClick={() => onChange(values.filter((_, row) => row !== index))}
          >
            {text("Delete", "删除")}
          </Button>
        </div>
      ))}
      <Button size="sm" variant="outline" type="button" onClick={() => onChange([...values, ""])}>
        {addLabel ?? text("Add ", "添加") + itemLabel}
      </Button>
    </fieldset>
  );
}

export function EngineSettingsSheet({
  title,
  onClose,
  busy = false,
  children,
}: {
  title: string;
  onClose: () => void;
  busy?: boolean;
  children: ReactNode;
}) {
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <SheetContent className="max-w-lg">
        <SheetHeader className="shrink-0 border-b border-border/70 pe-12">
          <SheetTitle>{title}</SheetTitle>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-5 sm:p-6">
          {children}
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function SettingsActions({
  onCancel,
  busy,
  invalid,
}: {
  onCancel: () => void;
  busy: boolean;
  invalid: boolean;
}) {
  const { text } = useYotileText();
  return (
    <div className="flex justify-end gap-2 border-t border-border/70 pt-4">
      <Button type="button" size="sm" variant="outline" onClick={onCancel} disabled={busy}>
        {text("Cancel", "取消")}
      </Button>
      <Button type="submit" size="sm" disabled={busy || invalid}>
        {text("Save Settings", "保存设置")}
      </Button>
    </div>
  );
}

export const cleanRows = (rows: string[]) => rows.map((row) => row.trim()).filter(Boolean);
