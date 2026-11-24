import { describe, expect, it } from "vitest";
import {
  createUiRequest,
  createWalletEvent,
  isUiRequest,
  isWalletEvent,
  operations,
  PASSIVE_OPERATIONS,
  READ_OPERATIONS,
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
