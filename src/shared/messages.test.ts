import fc from "fast-check";
import * as v from "valibot";
import { describe, expect, it } from "vitest";
import {
  createUiRequest,
  createWalletEvent,
  isUiRequest,
  isWalletEvent,
  operations,
  PASSIVE_OPERATIONS,
  READ_OPERATIONS,
  type Operation,
} from "./messages";

describe("messages", () => {
  it("tells requests and events apart", () => {
    expect(isWalletEvent(createWalletEvent())).toBe(true);
    expect(isUiRequest(createWalletEvent())).toBe(false);
    expect(isUiRequest(createUiRequest("lock", undefined))).toBe(true);
    expect(isWalletEvent(createUiRequest("lock", undefined))).toBe(false);
    expect(isWalletEvent(null)).toBe(false);
    expect(isUiRequest("thruput-wallet/request")).toBe(false);
  });

  it("lists only known operations as reads, and passive ones as reads", () => {
    for (const op of READ_OPERATIONS) expect(operations).toHaveProperty(op);
    for (const op of PASSIVE_OPERATIONS)
      expect(READ_OPERATIONS.has(op)).toBe(true);
  });
});

describe("operation schemas, on any input", () => {
  it("check any value without throwing", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...(Object.keys(operations) as Operation[])),
        fc.anything({ withNullPrototype: true, withObjectString: true }),
        (op, input) => {
          v.safeParse(operations[op], input);
        },
      ),
      { numRuns: 3_000 },
    );
  });
});
