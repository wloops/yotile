import { parseMarkdownWithMath } from "@t3tools/shared/markdownMath";
import { pickLocale } from "./i18n";

export const sections = ["Pinned", "Learned"] as const;
export type Section = (typeof sections)[number];
export const initialMemory = "# Memory\n\n## Pinned\n\n## Learned\n";
export interface MemoryEntry {
  start: number;
  end: number;
  prefix: string;
  text: string;
}
export function readMemory(source: string) {
  const tree = parseMarkdownWithMath(source);
  const bom = source.startsWith("\uFEFF") ? 1 : 0;
  const headings: Partial<Record<Section, number>> = {};
  const entries: Record<Section, MemoryEntry[]> = { Pinned: [], Learned: [] };
  let current: Section | undefined;
  let duplicate = false;
  for (const node of tree.children) {
    if (node.type === "heading") {
      const { start, end } = node.position!;
      const heading = source.slice(start.offset! + bom, end.offset! + bom).trimEnd();
      current = sections.find((section) => heading === "## " + section);
      if (current) {
        duplicate ||= headings[current] !== undefined;
        headings[current] = end.offset! + bom;
      }
    } else if (current && node.type === "list") {
      for (const item of node.children) {
        const start = item.position!.start.offset! + bom;
        const end = item.position!.end.offset! + bom;
        const raw = source.slice(start, end);
        const prefix = /^(?:[-*+]|\d+[.)])(?:[ \t]+|$)/.exec(raw)?.[0];
        if (prefix) entries[current].push({ start, end, prefix, text: raw.slice(prefix.length) });
      }
    }
  }
  const valid =
    !duplicate &&
    headings.Pinned !== undefined &&
    headings.Learned !== undefined &&
    headings.Pinned < headings.Learned;
  return { entries, headings, valid };
}
export function insertEntry(source: string, section: Section, raw: string) {
  const { headings, valid } = readMemory(source);
  if (!valid)
    throw new Error(
      pickLocale(
        "Keep the ## Pinned and ## Learned headings in that order",
        "请在源码中按顺序保留 ## Pinned 和 ## Learned",
      ),
    );
  const at = headings[section]!;
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const rest = source.slice(at);
  const separator = rest && !rest.startsWith(eol + eol) && rest !== eol ? eol : "";
  return source.slice(0, at) + eol + raw + separator + rest;
}
export function removeEntry(source: string, entry: MemoryEntry) {
  const after = source.slice(entry.end);
  return source.slice(0, entry.start) + after.replace(/^\r?\n/, "");
}
export function replaceEntry(source: string, entry: MemoryEntry, text: string) {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  return (
    source.slice(0, entry.start) +
    entry.prefix +
    text.replace(/\r?\n/g, eol) +
    source.slice(entry.end)
  );
}

export interface MemoryEntryMeta {
  recordedDate: string | null;
  expiresAt: string | null;
  temporary: boolean;
  expired: boolean;
}

export function formatLocalDate(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function addDaysLocalDate(days: number, base = new Date()): string {
  return formatLocalDate(new Date(base.getFullYear(), base.getMonth(), base.getDate() + days));
}

export function parseEntryMeta(text: string, today = formatLocalDate()): MemoryEntryMeta {
  const expiresMatch = /\[(?:expires|expire|到期)\s*[:：]\s*(\d{4}-\d{2}-\d{2})\]/i.exec(text);
  const expiresAt = expiresMatch?.[1] ?? null;
  const temporary = Boolean(expiresAt) || /\[(?:temp|temporary|临时)\]/i.test(text);
  const withoutExpires = text.replace(
    /\[(?:expires|expire|到期)\s*[:：]\s*\d{4}-\d{2}-\d{2}\]/gi,
    "",
  );
  const dateMatch = /\[(\d{4}-\d{2}-\d{2})\]/.exec(withoutExpires);
  const recordedDate = dateMatch?.[1] ?? null;
  const expired = Boolean(expiresAt && expiresAt < today);
  return { recordedDate, expiresAt, temporary, expired };
}

export function formatFactWithMeta(
  fact: string,
  options?: { temporary?: boolean; ttlDays?: number },
): string {
  const trimmed = fact.trim();
  if (!options?.temporary) return trimmed;
  const today = formatLocalDate();
  const days = Math.max(1, Math.min(365, Math.round(options.ttlDays ?? 14)));
  const expires = addDaysLocalDate(days);
  const hasDate = /\[\d{4}-\d{2}-\d{2}\]/.test(trimmed);
  const hasExpires = /\[(?:expires|expire|到期)\s*[:：]\s*\d{4}-\d{2}-\d{2}\]/i.test(trimmed);
  const parts = [trimmed];
  if (!hasDate) parts.push(`[${today}]`);
  if (!hasExpires) parts.push(`[expires: ${expires}]`);
  return parts.join(" ");
}
