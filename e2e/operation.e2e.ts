import {
  fromHex0x,
  gasAmount,
  isThruputError,
  parsePublicKey,
  toBase58,
} from "@thruputchain/client";
import { NATIVE_TOKEN_ADDRESS } from "@thruputchain/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Page } from "./browsers";
import {
  decide,
  openDapp,
  startWallet,
  waitFor,
  waitForApproval,
  waitForText,
  type WalletSetup,
} from "./harness";
import { permitWallet, specMethod } from "./permit";

const BROWSER = process.env.E2E_BROWSER ?? "chromium";
const GAS = gasAmount(2_000_000n);

/**
 * Signing a `SignedOp` operation: the wallet types the request from the
 * verifying contract's on-chain spec, and the contract accepts the
 * signature.
 */
describe(`sign operations (${BROWSER})`, () => {
  let setup: WalletSetup;
  let dapp: Page;

  beforeAll(async () => {
    setup = await startWallet(BROWSER);
    dapp = await openDapp(setup);
    await dapp.click("Connect");
    await decide(await waitForApproval(setup.browser, "Connect to"), "Connect");
    await waitForText(dapp, "status", "connected");
  });

  afterAll(() => setup?.stop());

  /** What the dapp reports after it asks the wallet. */
  function dappResult(prefix: string) {
    return waitFor(
      async () => {
        const text = await dapp.text("result");
        return text.startsWith(prefix) && text.slice(prefix.length);
      },
      `the dapp to report "${prefix}"`,
      { context: () => dapp.bodyText() },
    );
  }

  it("shows a request typed from the chain, and the contract accepts its signature", async () => {
    const { scenario, account } = setup;
    const sender = scenario.actor("sender");
    // A permit wallet whose owner key is the wallet's account.
    const permit = permitWallet(sender.account.address);
    const { address: verifier } = await sender.deploy(permit.deployment, {
      amount: 50_000_000n,
      initializer: specMethod(permit.spec, "PermitWallet", "initialize").call({
        address: permit.deployment.address,
        gasLimit: GAS,
        args: {
          administrator: sender.account.address,
          owner: parsePublicKey(account.publicKey),
        },
      }),
    });

    await dapp.fill("Verifying contract", toBase58(verifier));
    await dapp.fill("Spender", toBase58(sender.account.address));
    await dapp.click("Sign permit");
    const approval = await waitForApproval(setup.browser, "WalletRequest");
    expect(await approval.text("operation-request")).toBe(
      `Permit({ token: ${toBase58(NATIVE_TOKEN_ADDRESS)} (Native token), spender: ${toBase58(sender.account.address)}, amount: 2000 })`,
    );
    expect(await approval.text("operation-contract")).toBe(toBase58(verifier));
    await decide(approval, "Sign");
    const signed = JSON.parse(await dappResult("operation ")) as {
      blockExpiryHeight: string;
      nonce: string;
      signature: string;
    };

    // The sender relays the operation: the contract checks the signature
    // against its owner's key, and consumes the operation.
    const issue = specMethod(permit.spec, "SignedOp", "execute_signed_op").call(
      {
        address: verifier,
        gasLimit: GAS,
        args: {
          op: {
            block_expiry_height: BigInt(signed.blockExpiryHeight),
            nonce: BigInt(signed.nonce),
            body: {
              case: "Permit",
              value: [
                {
                  token: NATIVE_TOKEN_ADDRESS,
                  spender: sender.account.address,
                  amount: 2_000n,
                },
              ],
            },
          },
          signature: fromHex0x(signed.signature),
        },
      },
    );
    await sender.call([issue]);
    // The contract consumed it: the same operation does not run twice.
    await expect(sender.call([issue])).rejects.toSatisfy((error) =>
      isThruputError(error, "transactionFailed"),
    );
  });

  it("refuses an operation for a contract whose spec cannot type it", async () => {
    await dapp.fill("Verifying contract", toBase58(NATIVE_TOKEN_ADDRESS));
    await dapp.click("Sign raw operation");
    expect(await dappResult("error ")).toBe("-32602");
  });
});
