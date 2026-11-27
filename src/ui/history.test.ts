import { describe, expect, it } from "vitest";
import type { HistoryItem, HistoryPage } from "@/shared/messages";
import { mergeHistory } from "./history";

const sent = (hash: string, height: number): HistoryItem => ({
  source: "sent",
  kind: "sent",
  hash,
  blockHeight: String(height),
  summary: "Send 1 tUSDC",
  preview: null,
  outcome: "succeeded",
});
const received = (hash: string, height: number): HistoryItem => ({
  source: "token",
  kind: "received",
  hash,
  blockHeight: String(height),
  sequence: 0,
  amount: "1 tUSDC",
  from: "Z",
  fromAddress: "B",
});
const page = (
  items: HistoryItem[],
  cursors: HistoryPage["cursors"],
  unavailable: HistoryPage["unavailable"] = [],
): HistoryPage => ({
  networkId: "local",
  networkHash: "hash",
  items,
  cursors,
  hasMore:
    cursors.transactions !== null ||
    Object.values(cursors.tokens).some((cursor) => cursor !== null),
  unavailable,
  oldestBlock: null,
});

describe("mergeHistory", () => {
  it("shows only what no later page can come before", () => {
    const first = page([sent("s1", 50), sent("s2", 40), received("r1", 30)], {
      transactions: "more",
      tokens: { token: null },
    });
    // The sent source may still hold entries between 40 and 30.
    expect(mergeHistory([first]).map((item) => item.hash)).toEqual([
      "s1",
      "s2",
    ]);
    const second = page([sent("s3", 35), sent("s4", 20)], {
      transactions: null,
      tokens: { token: null },
    });
    expect(mergeHistory([first, second]).map((item) => item.hash)).toEqual([
      "s1",
      "s2",
      "s3",
      "r1",
      "s4",
    ]);
  });

  it("takes the most recent frontier over the open sources", () => {
    const only = page([sent("s1", 50), received("r1", 45), sent("s2", 10)], {
      transactions: "more",
      tokens: { token: "more" },
    });
    expect(mergeHistory([only]).map((item) => item.hash)).toEqual(["s1", "r1"]);
  });

  it("shows nothing while an open source has loaded nothing", () => {
    // An empty page with a cursor is not the end: the source can still
    // hold the newest entry.
    const only = page([sent("s1", 50)], {
      transactions: null,
      tokens: { token: "more" },
    });
    expect(mergeHistory([only])).toEqual([]);
  });

  it("is not held back by a source that failed", () => {
    const only = page(
      [sent("s1", 50), sent("s2", 40)],
      { transactions: "more", tokens: { token: undefined } },
      [{ source: "token", label: "tUSDC" }],
    );
    expect(mergeHistory([only]).map((item) => item.hash)).toEqual(["s1", "s2"]);
  });

  it("keeps entries at the frontier's height", () => {
    const only = page([sent("s1", 50), received("r1", 40), sent("s2", 40)], {
      transactions: "more",
      tokens: { token: null },
    });
    expect(mergeHistory([only]).map((item) => item.hash)).toEqual([
      "s1",
      "r1",
      "s2",
    ]);
  });
});
