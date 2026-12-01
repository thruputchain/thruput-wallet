import { kNativeTokenDivisibility } from "@thruputchain/protocol";
import { expect, it } from "vitest";
import { NATIVE_DECIMALS } from "./tokens";

it("takes the native decimals from the protocol's divisibility", () => {
  expect(10n ** BigInt(NATIVE_DECIMALS)).toBe(kNativeTokenDivisibility);
});
