import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Page } from "./browsers";
import {
  callWallet,
  PASSWORD,
  startEnvironment,
  waitFor,
  waitForBody,
  type Environment,
} from "./harness";

const BROWSER = process.env.E2E_BROWSER ?? "chromium";

/**
 * Onboarding through the UI, as a user does it: create a wallet, lock and
 * unlock it, then reset it and restore the same phrase. The other tests set
 * up their wallet with wallet operations instead.
 */
describe(`onboarding (${BROWSER})`, () => {
  let environment: Environment;
  let wallet: Page;
  let words: string[];
  let address: string;

  beforeAll(async () => {
    environment = await startEnvironment(BROWSER);
    wallet = environment.wallet;
  });

  afterAll(() => environment?.stop());

  /** Set the password on the last onboarding step. */
  async function setPassword() {
    await waitForBody(wallet, "Set a password");
    await wallet.fill("Password", PASSWORD);
    await wallet.fill("Repeat the password", PASSWORD);
    await wallet.click("Create wallet");
  }

  it("creates a wallet, after the user checks the recovery phrase", async () => {
    await wallet.click("Create a new wallet");
    await waitForBody(wallet, "I wrote down my recovery phrase.");
    words = await wallet.evaluate<string[]>(
      `return [...document.querySelectorAll('[aria-label="Recovery phrase"] li')]
         .map((item) => item.lastElementChild.textContent);`,
    );
    expect(words).toHaveLength(24);
    await wallet.check("I wrote down my recovery phrase.");
    await wallet.click("Continue");

    // The check asks for some words by their position.
    await waitForBody(wallet, "Check your phrase");
    const positions = await wallet.evaluate<number[]>(
      `return [...document.querySelectorAll("label")]
         .map((label) => /^Word (\\d+)$/.exec(label.textContent)?.[1])
         .filter(Boolean)
         .map(Number);`,
    );
    expect(positions.length).toBeGreaterThan(0);
    // A wrong word does not pass.
    const [first, ...rest] = positions;
    const wrong = words.find((word) => word !== words[first! - 1])!;
    await wallet.fill(`Word ${first}`, wrong);
    for (const position of rest)
      await wallet.fill(`Word ${position}`, words[position - 1]!);
    await wallet.click("Continue");
    await waitForBody(wallet, "These words do not match");

    await wallet.fill(`Word ${first}`, words[first! - 1]!);
    await wallet.click("Continue");
    await setPassword();

    await waitFor(
      async () => !(await callWallet(wallet, "getState")).locked,
      "the new wallet",
    );
    const state = await callWallet(wallet, "getState");
    expect(state.accounts).toHaveLength(1);
    address = state.accounts[0]!.address;
  });

  it("refuses a wrong password, and unlocks with the right one", async () => {
    await wallet.click("Lock the wallet");
    await waitForBody(wallet, "Forgot your password?");
    await wallet.fill("Password", "not the password");
    await wallet.click("Unlock");
    await waitForBody(wallet, "Wrong password");
    expect((await callWallet(wallet, "getState")).locked).toBe(true);

    await wallet.fill("Password", PASSWORD);
    await wallet.click("Unlock");
    await waitFor(
      async () => !(await callWallet(wallet, "getState")).locked,
      "the wallet to unlock",
    );
  });

  it("resets the wallet, and restores the same account from its phrase", async () => {
    await wallet.click("Lock the wallet");
    await wallet.click("Forgot your password?");
    await wallet.check(
      "I have my recovery phrase, and I want to reset this wallet.",
    );
    await wallet.click("Reset the wallet");
    await waitFor(
      async () => !(await callWallet(wallet, "getState")).hasVault,
      "the reset",
    );

    await wallet.click("Restore from a recovery phrase");
    await wallet.fill("Recovery phrase", words.join(" "));
    await wallet.click("Continue");
    await setPassword();
    await waitFor(
      async () => !(await callWallet(wallet, "getState")).locked,
      "the restored wallet",
    );
    const state = await callWallet(wallet, "getState");
    expect(state.accounts[0]!.address).toBe(address);
  });
});
