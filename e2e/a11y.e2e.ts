import { gasAmount, parsePublicKey, toBase58 } from "@thruputchain/client";
import axe from "axe-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Page } from "./browsers";
import {
  callWallet,
  decide,
  openDapp,
  PASSWORD,
  startWallet,
  waitForApproval,
  waitForBody,
  waitForText,
  type WalletSetup,
} from "./harness";
import { permitWallet, specMethod } from "./permit";

const BROWSER = process.env.E2E_BROWSER ?? "chromium";

/** The rules of WCAG 2.1, levels A and AA. */
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

/**
 * axe's findings on a page: each rule that fails, and where, and how many
 * rules passed, which shows that axe ran.
 */
function check(page: Page) {
  return page.evaluate<{
    violations: { id: string; targets: string[] }[];
    passes: number;
  }>(
    `${axe.source}
     const result = await axe.run(document, {
       runOnly: { type: "tag", values: ${JSON.stringify(TAGS)} },
     });
     return {
       violations: result.violations.map((violation) => ({
         id: violation.id,
         targets: violation.nodes.map((node) => node.target.join(" ")),
       })),
       passes: result.passes.length,
     };`,
  );
}

/**
 * Check a screen with axe, in both color schemes where the browser can
 * switch them. Chromium can; Firefox checks its default scheme.
 */
async function audit(page: Page, screen: string) {
  const schemes = page.colorScheme ? (["light", "dark"] as const) : [null];
  for (const scheme of schemes) {
    if (scheme) await page.colorScheme!(scheme);
    const { violations, passes } = await check(page);
    const label = `${screen} (${scheme ?? "default"})`;
    expect(violations, label).toEqual([]);
    expect(passes, label).toBeGreaterThan(0);
  }
}

/** The wallet's main screens and its approval windows, checked with axe. */
describe(`accessibility (${BROWSER})`, () => {
  let setup: WalletSetup;

  beforeAll(async () => {
    setup = await startWallet(BROWSER);
    // The wallet page opened before the wallet existed. Load it again.
    await setup.wallet.reload();
  });

  afterAll(() => setup?.stop());

  it("has no violations on the main screens", async () => {
    const { wallet } = setup;
    await waitForBody(wallet, "Receive");
    await audit(wallet, "Home");

    await wallet.click("Send");
    await waitForBody(wallet, "Review");
    await audit(wallet, "Send");
    await wallet.click("Back");

    await wallet.click("Receive");
    await waitForText(wallet, "receive-address", setup.account.address);
    await audit(wallet, "Receive");
    await wallet.click("Back");

    await wallet.click("Activity");
    await waitForBody(wallet, "Refresh");
    await audit(wallet, "Activity");

    await wallet.click("Settings");
    await waitForBody(wallet, "Connected sites");
    await audit(wallet, "Settings");

    await callWallet(wallet, "lock");
    await waitForBody(wallet, "Forgot your password?");
    await audit(wallet, "Unlock");
    await callWallet(wallet, "unlock", { password: PASSWORD });
  });

  it("has no violations in the approval windows", async () => {
    const dapp = await openDapp(setup);
    await dapp.click("Connect");
    const connect = await waitForApproval(setup.browser, "Connect to");
    await audit(connect, "Connect approval");
    await decide(connect, "Connect");
    await waitForText(dapp, "status", "connected");

    await dapp.click("Sign transfer");
    const sign = await waitForApproval(setup.browser, "Sign for");
    await audit(sign, "Sign approval");
    await decide(sign, "Reject");

    // A SignedOp operation, for a permit wallet that the account owns.
    const sender = setup.scenario.actor("sender");
    const permit = permitWallet(sender.account.address);
    const { address } = await sender.deploy(permit.deployment, {
      amount: 50_000_000n,
      initializer: specMethod(permit.spec, "PermitWallet", "initialize").call({
        address: permit.deployment.address,
        gasLimit: gasAmount(2_000_000n),
        args: {
          administrator: sender.account.address,
          owner: parsePublicKey(setup.account.publicKey),
        },
      }),
    });
    await dapp.fill("Verifying contract", toBase58(address));
    await dapp.fill("Spender", toBase58(sender.account.address));
    await dapp.click("Sign permit");
    const operation = await waitForApproval(setup.browser, "WalletRequest");
    await audit(operation, "Operation approval");
    await decide(operation, "Reject");
  });
});
