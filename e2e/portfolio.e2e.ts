import { readFileSync } from "node:fs";
import {
  addressFromBase58,
  addressToStrkey,
  createPubkeyAccount,
  createThruputClient,
  createWalletClient,
  Ed25519Signer,
  gasAmount,
  formatUnits,
  localnet,
  parseUnits,
  prepareContractDeployment,
  rv32Contract,
  toBase58,
} from "@thruputchain/client";
import { ERC20, ERC20Metadata } from "@thruputchain/client/contracts";
import { NATIVE_TOKEN_ADDRESS } from "@thruputchain/protocol";
import { afterAll, beforeAll, describe, it } from "vitest";
import { startWallet, waitFor, waitForText, type WalletSetup } from "./harness";

const BROWSER = process.env.E2E_BROWSER ?? "chromium";
const GAS = gasAmount(5_000_000n);

/** A funded account on the test node, outside the wallet. */
async function funder(rpcUrl: string) {
  const client = await createThruputClient({ cluster: localnet({ rpcUrl }) });
  const account = createPubkeyAccount({
    signer: Ed25519Signer.fromSeed(crypto.getRandomValues(new Uint8Array(32))),
    nonce: 0n,
  });
  const wallet = createWalletClient({ client, account });
  await wallet.requestAirdrop();
  return wallet;
}

describe(`portfolio (${BROWSER})`, () => {
  let setup: WalletSetup;

  beforeAll(async () => {
    setup = await startWallet(BROWSER);
    // The wallet page opened before the wallet existed. Load it again.
    await setup.wallet.reload();
  });

  afterAll(() => setup?.stop());

  it("gets test tokens from the faucet, and refreshes the balance", async () => {
    const { wallet } = setup;
    await waitForText(wallet, "balance-native", "0");
    await wallet.click("Get test tokens");
    // The local faucet sends 10 native tokens. The first credit also pays a
    // small storage deposit for the new balance, so the balance is less.
    await waitFor(
      async () =>
        (await wallet.bodyText()).includes("You received 10 test tokens."),
      "the faucet",
      { context: () => wallet.bodyText() },
    );
    const funded = await waitFor(async () => {
      const text = await wallet.text("balance-native");
      return text !== "0" && text;
    }, "the new balance");

    // Tokens that arrive from elsewhere show after a refresh.
    const other = await funder(setup.node.rpcUrl);
    const sent = parseUnits("1.5", 7);
    await other.executeAndWait({
      invocation: ERC20.v0_1.transfer.invocation(NATIVE_TOKEN_ADDRESS, GAS, {
        receiver: addressFromBase58(setup.account.address),
        amount: sent,
      }),
      gasLimit: gasAmount(10_000_000n),
    });
    await wallet.click("Refresh balances");
    await waitForText(
      wallet,
      "balance-native",
      formatUnits(parseUnits(String(funded), 7) + sent, 7),
    );
  });

  it("adds a token by its contract address, and shows its balance", async () => {
    const owner = await funder(setup.node.rpcUrl);
    const deployment = prepareContractDeployment({
      deployer: owner.account.address,
      contract: rv32Contract(
        readFileSync(new URL("./fixtures/erc20.rv32a", import.meta.url)),
      ),
    });
    await owner.deployContractAndWait(deployment, {
      gasLimit: gasAmount(20_000_000n),
      amount: parseUnits("1", 7),
      initializer: ERC20Metadata.v0_1.initialize.invocation(
        deployment.address,
        GAS,
        {
          administrator: owner.account.address,
          name: "Test USDC",
          symbol: "tUSDC",
          decimals: 6n,
        },
      ),
    });
    await owner.executeAndWait({
      invocation: ERC20.v0_1.mint.invocation(deployment.address, GAS, {
        receiver: addressFromBase58(setup.account.address),
        amount: 1_500_000n,
      }),
      gasLimit: gasAmount(10_000_000n),
    });

    const { wallet } = setup;
    await wallet.click("Add token");
    await wallet.fill("Contract address", addressToStrkey(deployment.address));
    await wallet.click("Add token");
    await waitForText(wallet, `balance-${toBase58(deployment.address)}`, "1.5");
  });
});
