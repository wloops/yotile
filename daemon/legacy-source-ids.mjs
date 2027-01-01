import { createHash } from "node:crypto";

// Keep the migration ledger's occurrence numbers. Fenced examples, headings,
// and blank lines neither count as occurrences nor identify recall candidates.
export function legacySourceIds(file, lines, identify = true) {
  const occurrences = new Map();
  let fence = "";
  return lines.map((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = "";
      return undefined;
    }
    if (fence || !line.trim() || /^#+\s/.test(line)) return undefined;
    if (!identify) return true;
    const occurrence = occurrences.get(line) ?? 0;
    occurrences.set(line, occurrence + 1);
    return createHash("sha256").update(JSON.stringify([file, line, occurrence])).digest("hex");
  });
}
