import {
  addressFromBase58,
  hashFromBase58,
  hashSignedTransaction,
  toBase58,
  toHex0x,
} from "@thruputchain/client";
import { parseSignedTransactionHex } from "@thruputchain/client/provider";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Page } from "./browsers";
import {
  callWallet,
  decide,
  openDapp,
  startWallet,
  waitFor,
  waitForApproval,
  waitForText,
  type WalletSetup,
} from "./harness";
import { nativePermit } from "./permit";

const BROWSER = process.env.E2E_BROWSER ?? "chromium";
const SIGN_TITLE = "Sign for 127.0.0.1";

/**
 * Signing and submission through the approval window. The tests run in
 * order and share one connected dapp. The two that the user turns down come
 * last: after two, the wallet stops the site from asking for a minute.
 */
describe(`sign and submit (${BROWSER})`, () => {
  let setup: WalletSetup;
  let client: WalletSetup["scenario"]["client"];
  let dapp: Page;

  beforeAll(async () => {
    setup = await startWallet(BROWSER);
    client = setup.scenario.client;
    dapp = await openDapp(setup);
    await connect();
  });

  afterAll(() => setup?.stop());

  async function connect() {
    await dapp.click("Connect");
    await decide(await waitForApproval(setup.browser, "Connect to"), "Connect");
    await waitForText(dapp, "status", "connected");
  }

  /** The wallet tracks a transaction that it sent to its outcome. */
  function waitForOutcome(hash: string) {
    return waitFor(
      async () =>
        (await callWallet(setup.wallet, "listTransactions")).some(
          (entry) => entry.hash === hash && entry.state === "succeeded",
        ),
      "the wallet to record the outcome",
    );
  }

  /** What the dapp reports after an execution: its hash, and more. */
  function executed(timeoutMs?: number) {
    return waitFor(
      async () => {
        const text = await dapp.text("result");
        return text.startsWith("executed ") && text.slice("executed ".length);
      },
      "the execution",
      { context: () => dapp.bodyText(), timeoutMs },
    );
  }

  /** Ask the dapp to sign, and wait for the approval window. */
  async function requestSignature(button = "Sign transfer") {
    await dapp.click(button);
    return waitForApproval(setup.browser, SIGN_TITLE);
  }

  it("warns when the compute limit is larger than the free balance", async () => {
    const approval = await requestSignature();
    const text = await approval.bodyText();
    // The preview decodes the native transfer with the built-in interface.
    expect(text).toContain("ERC20.transfer");
    expect(text).toContain("Native token");
    expect(text).toContain("0.0000001 native tokens");
    expect(text).toContain("Compute limit");
    expect(text).toContain("1,000,000");
    expect(text).toContain("the network will drop this transaction");
    await decide(approval, "Sign");
    await waitForText(dapp, "result", "signed");
  });

  it("broadcasts the approved bytes once, and refuses a second submission", async () => {
    await client.requestAirdrop({
      recipient: addressFromBase58(setup.account.address),
    });
    const approval = await requestSignature();
    expect(await approval.bodyText()).not.toContain("will drop");
    await decide(approval, "Sign");
    await waitForText(dapp, "result", "signed");
    const hash = await dapp.text("hash");

    await dapp.click("Submit");
    await waitForText(dapp, "result", `submitted ${hash}`);
    // The exact bytes that the user approved reach the chain.
    const receipt = await client.waitForTransactionReceipt(
      hashFromBase58(hash),
    );
    expect(toBase58(receipt.transactionHash)).toBe(hash);
    await waitForOutcome(hash);

    await dapp.click("Submit");
    await waitForText(dapp, "result", "error 4100");
  });

  it("signs and submits a batch with the same flow", async () => {
    await decide(await requestSignature("Sign batch"), "Sign");
    await waitForText(dapp, "result", "signed");
    const hash = await dapp.text("hash");
    await dapp.click("Submit");
    await waitForText(dapp, "result", `submitted ${hash}`);
  });

  it("advertises its batch limit, that it shows grants, and that it signs operations", async () => {
    await dapp.click("Check capabilities");
    await waitForText(dapp, "result", "maxCalls 16");
    expect((await dapp.text("methods")).split(",")).toEqual([
      "getCapabilities",
      "tokenAuthorization",
      "signOperation",
    ]);
  });

  it("executes with useExecute, and the dapp observes the receipt", async () => {
    await decide(await requestSignature("Execute transfer"), "Sign");
    const hash = await executed();
    // onSigned received the hash, and saved the signed evidence.
    expect(await dapp.text("pending")).toBe(hash);
    const saved = JSON.parse(
      (await dapp.evaluate<string | null>(
        `return localStorage.getItem("thruput:pending");`,
      )) ?? "null",
    ) as Record<string, string> | null;
    expect(saved).toMatchObject({
      hash,
      account: setup.account.address,
      networkHash: toBase58(client.network.networkHash),
    });
    // The saved bytes are the transaction that the wallet sent.
    expect(
      toBase58(
        hashSignedTransaction(
          parseSignedTransactionHex(saved!.signedTransaction!),
        ),
      ),
    ).toBe(hash);
    await waitForText(dapp, "receipt", "succeeded");
    await waitForOutcome(hash);
  });

  it("executes its largest batch as typed calls", async () => {
    const approval = await requestSignature("Execute calls");
    // The review shows every call.
    const text = await approval.bodyText();
    expect(text.split("ERC20.transfer").length - 1).toBe(16);
    await decide(approval, "Sign");
    const result = await executed(60_000);
    const [hash, results] = result.split(" with ");
    expect(results).toBe("16 results");
    // The receipt that shows is the batch's own.
    expect(await dapp.text("pending")).toBe(hash);
    await waitForText(dapp, "receipt", "succeeded", 60_000);
  });

  it("refuses a batch with more calls than it can show, without a prompt", async () => {
    await dapp.click("Sign oversized batch");
    // A prompt would hold the request, and the result would stay "waiting".
    await waitForText(dapp, "result", "error walletInvalidParams");
  });

  it("deploys a contract", async () => {
    const approval = await requestSignature("Deploy");
    expect(await approval.bodyText()).toContain("Deploy a contract");
    await decide(approval, "Sign");
    const address = await waitFor(
      async () => {
        const text = await dapp.text("result");
        return text.startsWith("deployed ") && text.slice("deployed ".length);
      },
      "the deployment",
      { timeoutMs: 60_000, context: () => dapp.bodyText() },
    );
    // A read right after the receipt can see the state before it.
    await waitFor(
      async () =>
        (
          await client.getContractDeployment({
            address: addressFromBase58(address),
          })
        ).deployment !== null,
      "the node to show the deployment",
    );
  });

  it("shows a grant, and the transaction that spends it succeeds", async () => {
    const approval = await requestSignature("Execute grant");
    const text = await approval.bodyText();
    expect(text).toContain("grants authority in your account's name");
    expect(text).toContain("For contract · Native token");
    // The grant's data: the permit that the dapp asks the wallet to mint.
    const { payload } = nativePermit(setup.account.address, 1n);
    expect(text).toContain(toHex0x(payload));
    expect(text).toContain("Gets Grant 1");
    await decide(approval, "Sign");
    const hash = await executed();
    expect(await dapp.text("pending")).toBe(hash);
    await waitForText(dapp, "receipt", "succeeded");
    await waitForOutcome(hash);
  });

  it("shows a token that an earlier call returns", async () => {
    const approval = await requestSignature("Sign returned token");
    expect(await approval.bodyText()).toContain("Gets Token 1 from call 1");
    await decide(approval, "Sign");
    await waitForText(dapp, "result", "signed");
  });

  it("ends the request when the page navigates", async () => {
    const approval = await requestSignature();
    await dapp.reload();
    await waitFor(() => approval.isClosed(), "the approval window to close");
    // The dapp does not restore its connection after a reload.
    await connect();
  });

  it("rejects when the user rejects", async () => {
    await decide(await requestSignature(), "Reject");
    await waitForText(dapp, "result", "error userRejected");
  });

  it("rejects when the user closes the approval window", async () => {
    const approval = await requestSignature();
    await approval.close();
    await waitForText(dapp, "result", "error userRejected");
  });
});
