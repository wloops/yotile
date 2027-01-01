// Use the shared prefix and suffix once so large documents have linear preview cost.
export function changedLines(current: string | null, previous: string | null) {
  const removed = current?.split("\n") ?? [];
  const added = previous?.split("\n") ?? [];
  let first = 0;
  while (first < removed.length && first < added.length && removed[first] === added[first]) first++;
  let endBefore = removed.length;
  let endAfter = added.length;
  while (endBefore > first && endAfter > first && removed[endBefore - 1] === added[endAfter - 1]) {
    endBefore--;
    endAfter--;
  }
  return { before: removed.slice(first, endBefore), after: added.slice(first, endAfter), firstLine: first + 1 };
}
