import { secretSeedToStrkey } from "@thruputchain/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { browser } from "wxt/browser";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { createAccounts, MAX_ACCOUNTS } from "./accounts";
import { deriveSeed, publicIdentity } from "./keys";
import { createSession } from "./session";
import { createSettings } from "./settings";
import { createStore } from "./store";

// SEP-0005 test 3.
const PHRASE =
  "bench hurt jump file august wise shallow faculty impulse spring exact slush thunder author capable act festival slice deposit sauce coconut afford frown better";
const PASSWORD = "correct horse";

beforeEach(() => fakeBrowser.reset());

/** A new background instance that reads the current storage. */
async function start() {
  const store = createStore();
  const settings = createSettings(store);
  const session = createSession({ store, settings });
  const accounts = createAccounts({ store, session, iterations: 1_000 });
  await store.load();
  await session.restore();
  return { accounts, session };
}

async function created() {
  const wallet = await start();
  await wallet.accounts.create(PHRASE, PASSWORD);
  return wallet;
}

const addressAt = (index: number) =>
  publicIdentity(deriveSeed(PHRASE, index)).address;

describe("create and unlock", () => {
  it("creates a wallet with the first SEP-0005 account, and unlocks it", async () => {
    const { accounts, session } = await created();

    expect(accounts.hasVault()).toBe(true);
    expect(session.isUnlocked()).toBe(true);
    const [first] = accounts.list();
    expect(first).toMatchObject({
      name: "Account 1",
      kind: "derived",
      index: 0,
      hidden: false,
      address: addressAt(0),
    });
    expect(accounts.selectedId()).toBe(first!.id);
  });

  it("stores no secrets in plain text", async () => {
    await created();
    const stored = JSON.stringify(await browser.storage.local.get(null));
    expect(stored).not.toContain("bench");
    expect(stored).not.toContain(PASSWORD);
  });

  it("refuses a second wallet and an invalid phrase", async () => {
    const { accounts } = await created();
    await expect(accounts.create(PHRASE, PASSWORD)).rejects.toMatchObject({
      code: "forbidden",
    });

    const fresh = await (async () => {
      fakeBrowser.reset();
      return start();
    })();
    await expect(
      fresh.accounts.create("not a phrase", PASSWORD),
    ).rejects.toMatchObject({ code: "invalidInput" });
    await expect(fresh.accounts.create(PHRASE, "short")).rejects.toMatchObject({
      code: "invalidInput",
    });
    expect(fresh.accounts.hasVault()).toBe(false);
  });

  it("stays locked when a lock happens while the password is checked", async () => {
    const { accounts, session } = await created();
    await session.lock();

    const unlocking = accounts.unlock(PASSWORD);
    await session.lock();

    await expect(unlocking).rejects.toMatchObject({ code: "stale" });
    expect(session.isUnlocked()).toBe(false);
  });

  it("unlocks after a restart with the right password only", async () => {
    const first = await created();
    await first.session.lock();

    const { accounts, session } = await start();
    expect(accounts.list()).toEqual([]);
    await expect(accounts.unlock("wrong password")).rejects.toMatchObject({
      code: "wrongPassword",
    });
    expect(session.isUnlocked()).toBe(false);

    await accounts.unlock(PASSWORD);
    expect(session.isUnlocked()).toBe(true);
    expect(accounts.list()).toHaveLength(1);
  });
});

describe("accounts", () => {
  it("adds derived accounts in order and selects the new one", async () => {
    const { accounts } = await created();
    await accounts.addAccount();
    await accounts.addAccount("Savings");

    const list = accounts.list();
    expect(
      list.map((entry) => [entry.name, entry.index, entry.address]),
    ).toEqual([
      ["Account 1", 0, addressAt(0)],
      ["Account 2", 1, addressAt(1)],
      ["Savings", 2, addressAt(2)],
    ]);
    expect(accounts.selectedId()).toBe(list[2]!.id);
  });

  it("never reuses the index of a hidden account", async () => {
    const { accounts } = await created();
    await accounts.addAccount();
    await accounts.setHidden(accounts.list()[1]!.id, true);
    await accounts.addAccount();
    expect(accounts.list().map((entry) => entry.index)).toEqual([0, 1, 2]);
  });

  it("keeps one account visible, and moves the selection off a hidden account", async () => {
    const { accounts } = await created();
    const first = accounts.list()[0]!;
    await expect(accounts.setHidden(first.id, true)).rejects.toMatchObject({
      code: "invalidInput",
    });

    await accounts.addAccount();
    const second = accounts.list()[1]!;
    await accounts.setHidden(second.id, true);
    expect(accounts.selectedId()).toBe(first.id);
    await expect(accounts.select(second.id)).rejects.toMatchObject({
      code: "invalidInput",
    });
  });

  it("skips an index whose key was imported, so addresses stay unique", async () => {
    const { accounts } = await created();
    await accounts.importAccount(secretSeedToStrkey(deriveSeed(PHRASE, 1)));
    await accounts.addAccount();
    await accounts.addAccount();

    const list = accounts.list();
    expect(list.map((entry) => [entry.kind, entry.index ?? null])).toEqual([
      ["derived", 0],
      ["imported", null],
      ["derived", 2],
      ["derived", 3],
    ]);
    expect(list[2]!.name).toBe("Account 3");
    expect(new Set(list.map((entry) => entry.address)).size).toBe(4);
  });

  it("renames accounts and checks names", async () => {
    const { accounts } = await created();
    const { id } = accounts.list()[0]!;
    await accounts.renameAccount(id, "  Main  ");
    expect(accounts.list()[0]!.name).toBe("Main");
    await expect(accounts.renameAccount(id, " ")).rejects.toMatchObject({
      code: "invalidInput",
    });
    await expect(accounts.renameAccount("nope", "Name")).rejects.toMatchObject({
      code: "invalidInput",
    });
  });

  it(`allows at most ${MAX_ACCOUNTS} accounts`, async () => {
    const { accounts } = await created();
    for (let i = 1; i < MAX_ACCOUNTS; i++) await accounts.addAccount();
    await expect(accounts.addAccount()).rejects.toMatchObject({
      code: "invalidInput",
    });
  });

  it("needs an unlocked wallet", async () => {
    const { accounts, session } = await created();
    await session.lock();
    await expect(accounts.addAccount()).rejects.toMatchObject({
      code: "locked",
    });
    await expect(accounts.renameAccount("any", "Name")).rejects.toMatchObject({
      code: "locked",
    });
  });
});

describe("imported keys", () => {
  const seed = new Uint8Array(32).fill(9);

  it("imports an S seed and signs with it after a restart", async () => {
    const first = await created();
    await first.accounts.importAccount(secretSeedToStrkey(seed));
    await first.session.lock();

    const { accounts } = await start();
    await accounts.unlock(PASSWORD);
    const imported = accounts.list()[1]!;
    expect(imported).toMatchObject({
      name: "Imported 1",
      kind: "imported",
      address: publicIdentity(seed).address,
    });
    expect(accounts.selectedId()).toBe(imported.id);
    expect(await accounts.seedFor(imported.id)).toEqual(seed);
  });

  it("rejects duplicates and invalid secrets", async () => {
    const { accounts } = await created();
    await expect(
      accounts.importAccount(secretSeedToStrkey(deriveSeed(PHRASE, 0))),
    ).rejects.toMatchObject({
      message: "This account is already in the wallet",
    });
    await expect(accounts.importAccount("SNOTAKEY")).rejects.toMatchObject({
      code: "invalidInput",
    });
    expect(accounts.list()).toHaveLength(1);
  });
});

describe("export, password and reset", () => {
  it("exports the phrase and S seeds only with the password", async () => {
    const { accounts } = await created();
    const { id } = accounts.list()[0]!;
    await expect(
      accounts.exportMnemonic("wrong password"),
    ).rejects.toMatchObject({
      code: "wrongPassword",
    });
    expect(await accounts.exportMnemonic(PASSWORD)).toBe(PHRASE);
    // SEP-0005 test 3, m/44'/148'/0'.
    expect(await accounts.exportSecret(id, PASSWORD)).toBe(
      "SAEWIVK3VLNEJ3WEJRZXQGDAS5NVG2BYSYDFRSH4GKVTS5RXNVED5AX7",
    );
  });

  it("returns no secret after a lock during export", async () => {
    const { accounts, session } = await created();
    const { id } = accounts.list()[0]!;

    const phrase = accounts.exportMnemonic(PASSWORD);
    await session.lock();
    await expect(phrase).rejects.toMatchObject({
      code: expect.stringMatching(/^(locked|stale)$/),
    });

    await accounts.unlock(PASSWORD);
    const secret = accounts.exportSecret(id, PASSWORD);
    await session.lock();
    await expect(secret).rejects.toMatchObject({
      code: expect.stringMatching(/^(locked|stale)$/),
    });
  });

  it("changes the password and stays unlocked", async () => {
    const { accounts, session } = await created();
    await accounts.changePassword(PASSWORD, "new password");
    expect(session.isUnlocked()).toBe(true);
    await accounts.addAccount();

    await session.lock();
    await expect(accounts.unlock(PASSWORD)).rejects.toMatchObject({
      code: "wrongPassword",
    });
    await accounts.unlock("new password");
    expect(accounts.list()).toHaveLength(2);
  });

  it("says that the password changed when the session key cannot follow", async () => {
    const { accounts, session } = await created();
    vi.spyOn(session, "replaceKey").mockRejectedValueOnce(new Error("quota"));
    await expect(
      accounts.changePassword(PASSWORD, "new password"),
    ).rejects.toMatchObject({
      code: "locked",
      message: "Your password changed. Unlock with the new password.",
    });
    expect(session.isUnlocked()).toBe(false);
    await accounts.unlock("new password");
  });

  it("rejects a password change with the wrong current password", async () => {
    const { accounts } = await created();
    await expect(
      accounts.changePassword("wrong password", "new password"),
    ).rejects.toMatchObject({ code: "wrongPassword" });
  });

  it("resets the wallet", async () => {
    const { accounts, session } = await created();
    await accounts.reset();
    expect(accounts.hasVault()).toBe(false);
    expect(session.isUnlocked()).toBe(false);
    await accounts.create(PHRASE, PASSWORD);
    expect(accounts.list()).toHaveLength(1);
  });
});
