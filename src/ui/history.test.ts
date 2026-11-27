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
  amount: "1 tUSDC",
  from: "Z",
  fromAddress: "B",
});
const page = (
  items: HistoryItem[],
  cursors: HistoryPage["cursors"],
): HistoryPage => ({
  items,
  cursors,
  hasMore:
    cursors.transactions !== null ||
    Object.values(cursors.tokens).some((cursor) => cursor !== null),
  unavailable: [],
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

  it("is not held back by a source that loaded nothing", () => {
    const only = page([sent("s1", 50)], {
      transactions: null,
      tokens: { token: "retry" },
    });
    expect(mergeHistory([only]).map((item) => item.hash)).toEqual(["s1"]);
  });
});
