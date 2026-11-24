import { describe, expect, it } from "vitest";
import { WalletError } from "@/shared/errors";
import { errorMessage, splitPasswordError } from "./wallet";

describe("error display", () => {
  it("shows wallet error messages, and hides other errors", () => {
    expect(errorMessage(new WalletError("locked", "Unlock first"))).toBe(
      "Unlock first",
    );
    expect(errorMessage(new Error("stack detail"))).toBe(
      "Something went wrong. Try again.",
    );
  });

  it("puts a wrong password under the field, and other errors in a notice", () => {
    expect(
      splitPasswordError(new WalletError("wrongPassword", "Wrong password")),
    ).toEqual({ field: "Wrong password" });
    expect(
      splitPasswordError(new WalletError("stale", "The wallet changed")),
    ).toEqual({ notice: "The wallet changed" });
    expect(splitPasswordError(null)).toEqual({});
  });
});
