import {
  SENT_SOURCE,
  type HistoryItem,
  type HistoryPage,
} from "@/shared/messages";

/**
 * The loaded history, newest first, cut where it is complete.
 *
 * Each source pages on its own, so the next page of one source can hold
 * entries newer than those already loaded from another. An entry shows only
 * when it is at or above the oldest loaded entry of every source that has
 * more: nothing that a later page loads can be newer than it.
 */
export function mergeHistory(pages: readonly HistoryPage[]): HistoryItem[] {
  const items = pages
    .flatMap((page) => page.items)
    .sort((a, b) => compareHeights(b.blockHeight, a.blockHeight));
  const last = pages.at(-1);
  if (!last?.hasMore) return items;
  const open = new Set(
    Object.entries(last.cursors.tokens)
      .filter(([, cursor]) => cursor !== null)
      .map(([source]) => source),
  );
  if (last.cursors.transactions !== null) open.add(SENT_SOURCE);
  // A failed source does not hold the list back: it may fail every time.
  for (const { source } of last.unavailable) open.delete(source);
  // The oldest loaded entry of each source that has more.
  const oldest = new Map<string, bigint>();
  for (const item of items)
    if (open.has(item.source))
      oldest.set(item.source, BigInt(item.blockHeight));
  // A source that has loaded nothing yet could hold an entry newer than any.
  if ([...open].some((source) => !oldest.has(source))) return [];
  let frontier: bigint | null = null;
  for (const height of oldest.values())
    if (frontier === null || height > frontier) frontier = height;
  return frontier === null
    ? items
    : items.filter((item) => BigInt(item.blockHeight) >= frontier);
}

function compareHeights(a: string, b: string): number {
  const difference = BigInt(a) - BigInt(b);
  return difference > 0n ? 1 : difference < 0n ? -1 : 0;
}
