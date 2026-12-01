import { onlineManager } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { WalletError } from "@/shared/errors";
import { createQueryClient, errorMessage, splitPasswordError } from "./wallet";

describe("query client", () => {
  it("calls the wallet while the browser is offline, so that a lock works", async () => {
    // Wallet calls are local extension messages, not network requests.
    onlineManager.setOnline(false);
    try {
      const client = createQueryClient();
      await expect(
        client.fetchQuery({ queryKey: ["state"], queryFn: async () => 1 }),
      ).resolves.toBe(1);
      const lock = client
        .getMutationCache()
        .build(client, { mutationFn: async () => "locked" });
      await expect(lock.execute(undefined)).resolves.toBe("locked");
    } finally {
      onlineManager.setOnline(true);
    }
  });
});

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
