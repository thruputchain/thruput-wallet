import { describe, expect, it } from "vitest";
import {
  addressPlaceholder,
  displayAddress,
  expiresIn,
  explorerLink,
  formatCount,
  minutesLabel,
  shorten,
} from "./format";

describe("format", () => {
  it("shows base58 by default, and a Z StrKey in Stellar mode", () => {
    const base58 = "BHfqrDnWrT259PjciruPMzWQuHRS8c5ebK34PqpAtLig";
    expect(displayAddress(base58, false)).toBe(base58);
    expect(displayAddress(base58, true)).toMatch(/^Z[A-Z2-7]{55}$/);
    expect(addressPlaceholder(false)).toBe("Base58 address");
    expect(addressPlaceholder(true)).toBe("Z…");
  });

  it("groups the digits of large counts", () => {
    expect(formatCount("1000000")).toBe("1,000,000");
    expect(formatCount("18446744073709551615")).toBe(
      "18,446,744,073,709,551,615",
    );
  });

  it("says how far away an expiry is", () => {
    expect(expiresIn(0n)).toBe("expired");
    expect(expiresIn(1n)).toBe("in 1 block, under a minute");
    expect(expiresIn(100n)).toBe("in 100 blocks, about 3 minutes");
    expect(expiresIn(1_800n)).toBe("in 1,800 blocks, about 60 minutes");
  });

  it("joins explorer links without a double slash", () => {
    expect(explorerLink("https://x.example/", "/tx/a")).toBe(
      "https://x.example/tx/a",
    );
    expect(explorerLink("https://x.example/base", "/tx/a")).toBe(
      "https://x.example/base/tx/a",
    );
  });

  it("shortens long values only", () => {
    expect(shorten("ABCDEFGHIJKLMNOP")).toBe("ABCDEF…KLMNOP");
    expect(shorten("ABCDEFGHIJKLM")).toBe("ABCDEFGHIJKLM");
  });

  it.each([
    [5, "5 minutes"],
    [60, "1 hour"],
    [240, "4 hours"],
  ])("labels %i minutes as %s", (minutes, label) => {
    expect(minutesLabel(minutes)).toBe(label);
  });
});
