import { fail } from "./memory-store.mjs";

// T3 accepts option maps on input but uses selections in its frontend model.
export function botModelOptions(options, { validate = false } = {}) {
  if (options === undefined) return undefined;
  const invalid = () => {
    if (validate) fail(400, "无效字段 defaultModel.options");
  };
  if (options === null || typeof options !== "object") return invalid();
  const candidates = Array.isArray(options)
    ? options
    : Object.entries(options).map(([id, value]) => ({ id, value }));
  const selections = [];
  for (const option of candidates) {
    const id = typeof option?.id === "string" ? option.id.trim() : "";
    const raw = option?.value;
    const value = typeof raw === "string" ? raw.trim() : raw;
    if (id && (typeof value === "boolean" || (typeof value === "string" && value))) {
      selections.push({ id, value });
    } else {
      invalid();
    }
  }
  return selections;
}
