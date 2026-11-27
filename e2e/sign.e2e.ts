import {
  addressFromBase58,
  createThruputClient,
  hashFromBase58,
  localnet,
} from "@thruputchain/client";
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

const BROWSER = process.env.E2E_BROWSER ?? "chromium";
const SIGN_TITLE = "Sign for 127.0.0.1";

/** A client for the local node, with its faucet. */
const connectNode = (rpcUrl: string) =>
  createThruputClient({ cluster: localnet({ rpcUrl }) });

/**
 * Signing and submission through the approval window. The tests run in
 * order and share one connected dapp. The two that the user turns down come
 * last: after two, the wallet stops the site from asking for a minute.
 */
describe(`sign and submit (${BROWSER})`, () => {
  let setup: WalletSetup;
  let client: Awaited<ReturnType<typeof connectNode>>;
  let dapp: Page;

  beforeAll(async () => {
    setup = await startWallet(BROWSER);
    client = await connectNode(setup.node.rpcUrl);
    dapp = await openDapp(setup);
    await connect();
  });

  afterAll(() => setup?.stop());

  async function connect() {
    await dapp.click("Connect");
    await decide(await waitForApproval(setup.browser, "Connect to"), "Connect");
    await waitForText(dapp, "status", "connected");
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
    expect(receipt).toBeDefined();
    // The wallet tracks the transaction to its outcome.
    await waitFor(
      async () =>
        (
          await callWallet<{ hash: string; state: string }[]>(
            setup.wallet,
            "listTransactions",
          )
        ).some((entry) => entry.hash === hash && entry.state === "succeeded"),
      "the wallet to record the outcome",
    );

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

  it("warns about a wallet call that grants authority", async () => {
    const approval = await requestSignature("Sign grant");
    const text = await approval.bodyText();
    expect(text).toContain("grants authority in your account's name");
    expect(text).toContain("Grant 1");
    expect(text).toContain("0x010203");
    expect(text).toContain("Gets Grant 1");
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
    await waitForText(dapp, "result", "error 4001");
  });

  it("rejects when the user closes the approval window", async () => {
    const approval = await requestSignature();
    await approval.close();
    await waitForText(dapp, "result", "error 4001");
  });
});
