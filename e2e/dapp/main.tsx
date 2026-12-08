import {
  addressFromBase58,
  createProviderWalletClient,
  createThruputClient,
  defineSignedOperation,
  gasAmount,
  isThruputError,
  localnet,
  parseUnits,
  prepareContractDeployment,
  randomNonce,
  rv32Contract,
  signedToken,
  toBase58,
  toHex0x,
  walletGasLimit,
  type Invocation,
  type TransactionReceipt,
} from "@thruputchain/client";
import {
  DefaultWallet,
  ERC20,
  ERC20Permit,
} from "@thruputchain/client/contracts";
import {
  MAX_DEFAULT_WALLET_CALLS,
  parseSubmitTransactionResult,
  parseWalletProviderError,
  parseWalletSession,
  type SignTransactionResult,
} from "@thruputchain/client/provider";
import { getEffectiveContractSpec } from "@thruputchain/client/actions";
import type { PendingWalletTransaction } from "@thruputchain/client/wallet";
import {
  codec,
  NATIVE_TOKEN_ADDRESS,
  serialize,
  type AuthTokenNode,
} from "@thruputchain/protocol";
import {
  useBalance,
  useClient,
  useExecute,
  useWaitForTransactionReceipt,
  useWallet,
  useWalletClient,
  WalletProvider,
} from "@thruputchain/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { nativePermit } from "../permit";

/** Gas for one native transfer. */
const TRANSFER_GAS = gasAmount(500_000n);
/** The DefaultWallet's own work around its calls, with a wide margin. */
const WALLET_OVERHEAD = gasAmount(1_000_000n);
/** Where the dapp saves a signed transaction before the wallet sends it. */
const PENDING_KEY = "thruput:pending";

/** A typed transfer of one base unit of the native token to the account itself. */
function selfTransfer(address: string) {
  return ERC20.v0_1.transfer.call({
    address: NATIVE_TOKEN_ADDRESS,
    gasLimit: TRANSFER_GAS,
    args: { receiver: addressFromBase58(address), amount: 1n },
  });
}

/** A call inside a `DefaultWallet.execute` root. */
type WalletCall = DefaultWallet.v0_1.ExecuteArgs["calls"][number];

/** A call inside a `DefaultWallet.execute` root, with the tokens it gets. */
function walletCall(
  invocation: Invocation,
  tokens: WalletCall["tokens"] = [],
): WalletCall {
  return {
    target: invocation.invoked_address,
    entrypoint: invocation.entrypoint,
    gas_limit: invocation.gas_limit,
    calldata: invocation.calldata,
    tokens,
  };
}

/**
 * An error for the page. Errors from the SDK adapter have named codes, such
 * as `userRejected`. Errors from the raw provider have wire codes, such as
 * 4100.
 */
function describeError(error: unknown): string {
  if (isThruputError(error)) return `error ${error.code}`;
  try {
    return `error ${parseWalletProviderError(error).code}`;
  } catch {
    return `error ${String(error)}`;
  }
}

/** Whether a receipt shows successful execution. */
function succeeded(receipt: TransactionReceipt): boolean {
  const { execution } = receipt;
  return "result" in execution && execution.result === "return";
}

/**
 * Save signed evidence before the wallet broadcasts it. This shows the
 * pattern that an app needs: after a reload, it observes the saved hash
 * instead of signing again. The test dapp itself does not restore it.
 */
function savePending(pending: PendingWalletTransaction) {
  localStorage.setItem(
    PENDING_KEY,
    JSON.stringify({
      hash: pending.hash,
      networkHash: pending.networkHash,
      account: pending.account.address,
      signedTransaction: pending.signedTransaction,
    }),
  );
}

/**
 * A test dapp for the end-to-end tests. It uses `@thruputchain/react` the way
 * an app would. `?rpc=` is the RPC URL of the test node. Elements that tests
 * read have a `data-testid`.
 *
 * Every flow uses the SDK adapter, which checks each wallet result, except
 * the second submission: only the raw provider can send it (see `submit`).
 */
function App() {
  const wallet = useWallet();
  const walletClient = useWalletClient();
  const client = useClient();
  // A SignedOp operation: the contract that verifies it, and who may spend
  // the grant it mints.
  const [verifier, setVerifier] = useState("");
  const [spender, setSpender] = useState("");
  const balance = useBalance();
  const execute = useExecute();
  const [signed, setSigned] = useState<SignTransactionResult | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const receipt = useWaitForTransactionReceipt({ hash: pending });
  const [result, setResult] = useState("");
  // Whether the browser restored this page from the back-forward cache.
  const [restored, setRestored] = useState(false);
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) setRestored(true);
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  function run(task: () => Promise<string>) {
    setResult("waiting");
    task().then(setResult, (error: unknown) => setResult(describeError(error)));
  }

  function connected() {
    if (!walletClient || !wallet.provider || !wallet.address)
      throw new Error("Not connected");
    return {
      walletClient,
      provider: wallet.provider,
      address: wallet.address,
    };
  }

  /** Save the evidence, and observe the hash with the receipt hook. */
  function onSigned(transaction: PendingWalletTransaction) {
    savePending(transaction);
    setPending(transaction.hash);
  }

  const sign = (calls: number) =>
    run(async () => {
      const { walletClient, address } = connected();
      const invocations = Array.from(
        { length: calls },
        () => selfTransfer(address).invocation,
      );
      const transaction =
        calls === 1
          ? await walletClient.prepareExecution({
              invocation: invocations[0]!,
              gasLimit: gasAmount(1_000_000n),
            })
          : await walletClient.prepareBatchExecution({
              invocations,
              gasLimit: walletGasLimit(invocations, WALLET_OVERHEAD),
            });
      setSigned(await walletClient.signTransaction(transaction));
      return "signed";
    });

  /**
   * Sign a `DefaultWallet.execute` root that the dapp builds with the
   * generated binding, from one prepared transfer's defaults.
   */
  async function signExecute(mints: AuthTokenNode[], calls: WalletCall[]) {
    const { walletClient, address } = connected();
    const prepared = await walletClient.prepareExecution({
      invocation: selfTransfer(address).invocation,
      gasLimit: gasAmount(2_000_000n),
    });
    return walletClient.signTransaction({
      ...prepared,
      invocation: DefaultWallet.v0_1.execute.invocation(
        addressFromBase58(address),
        prepared.invocation.gas_limit,
        {
          mints: mints.map((node) => serialize(node, codec.AuthTokenNode)),
          calls,
        },
      ),
    });
  }

  /**
   * Spend one base unit of the account's native tokens with a permit grant
   * that the wallet mints. The wallet must show the grant, and the
   * transaction must succeed on chain.
   */
  const executeGrant = () =>
    run(async () => {
      const { walletClient, address } = connected();
      const spend = ERC20Permit.v0_1.transferFromSigned.invocation(
        NATIVE_TOKEN_ADDRESS,
        TRANSFER_GAS,
        {
          grant: signedToken(),
          receiver: addressFromBase58(address),
          amount: 1n,
        },
      );
      const signed = await signExecute(
        [nativePermit(address, 1n)],
        [walletCall(spend, [{ case: "Minted", value: [0n] }])],
      );
      // Observe the receipt. Unlike onSigned, this test flow does not save
      // the signed evidence first; an app must (see savePending).
      setPending(signed.hash);
      const { hash } = await walletClient.submitTransaction(signed);
      return `executed ${hash}`;
    });

  /**
   * Sign a batch whose second call gets the token that the first call
   * returns. The wallet must show the reference. A transfer returns no
   * token, so the test never submits it.
   */
  const signReturnedToken = () =>
    run(async () => {
      const { address } = connected();
      const transfer = selfTransfer(address).invocation;
      await signExecute(
        [],
        [
          walletCall(transfer),
          walletCall(transfer, [
            { case: "Returned", value: { call: 0n, index: 0n } },
          ]),
        ],
      );
      return "signed";
    });

  /**
   * Submit the signed bytes through the raw provider. The adapter forgets
   * its approval after one submission, so only the raw provider can test
   * that the wallet refuses a second one.
   */
  const submit = () =>
    run(async () => {
      const { provider, address } = connected();
      if (!signed) throw new Error("Sign first");
      const reply = parseSubmitTransactionResult(
        await provider.request({
          method: "submitTransaction",
          params: {
            account: address,
            networkHash: wallet.networkHash,
            signedTransaction: signed.signedTransaction,
          },
        }),
      );
      return `submitted ${reply.hash}`;
    });

  /**
   * Ask the wallet to sign a permit for the verifying contract. The dapp
   * reads the contract's spec from the chain to encode the request; the
   * wallet reads it again to type what it shows.
   */
  const signPermit = () =>
    run(async () => {
      const { provider, address: account } = connected();
      // The client's own adapter: the React bindings' wallet client has no
      // signOperation yet.
      const session = parseWalletSession(
        await provider.request({ method: "getSession" }),
      );
      const operations = createProviderWalletClient({
        client,
        provider,
        account: session.accounts.find((entry) => entry.address === account)!,
        networkHash: session.networkHash,
      });
      const address = addressFromBase58(verifier);
      const contract = await getEffectiveContractSpec(client, {
        address,
        context: "nested",
      });
      if (contract.artifactSpec?.kind !== "spec")
        throw new Error("The contract has no spec");
      const signing = defineSignedOperation({
        spec: contract.artifactSpec.spec,
      });
      const { op, signature } = await operations.signOperation(signing, {
        verifyingContract: address,
        blockExpiryHeight: (await client.getChainTip()).blockHeight + 100n,
        nonce: randomNonce(),
        body: {
          case: "Permit",
          value: [
            {
              token: NATIVE_TOKEN_ADDRESS,
              spender: addressFromBase58(spender),
              amount: 2_000n,
            },
          ],
        },
      });
      operations.dispose();
      return `operation ${JSON.stringify({
        blockExpiryHeight: op.block_expiry_height.toString(),
        nonce: op.nonce.toString(),
        signature: toHex0x(signature),
      })}`;
    });

  /** A raw request with any body, for a contract the dapp does not check. */
  const signRawOperation = () =>
    run(async () => {
      const { provider, address } = connected();
      await provider.request({
        method: "signOperation",
        params: {
          account: address,
          networkHash: wallet.networkHash,
          verifyingContract: verifier,
          blockExpiryHeight: (
            (await client.getChainTip()).blockHeight + 100n
          ).toString(),
          nonce: "1",
          body: "0x00",
        },
      });
      return "signed";
    });

  const checkCapabilities = () =>
    run(async () => {
      const { atomicBatch } = await connected().walletClient.getCapabilities();
      return `maxCalls ${atomicBatch?.maxCalls ?? "none"}`;
    });

  /** One transfer with `useExecute`: sign, save, submit and wait. */
  const executeTransfer = () =>
    run(async () => {
      const { address } = connected();
      const invocation = selfTransfer(address).invocation;
      const { transactionHash } = await execute.mutateAsync({
        request: {
          invocation,
          gasLimit: walletGasLimit([invocation], WALLET_OVERHEAD),
        },
        options: { onSigned },
      });
      return `executed ${toBase58(transactionHash)}`;
    });

  /** The wallet's largest batch, as typed calls with decoded results. */
  const executeCalls = () =>
    run(async () => {
      const { walletClient, address } = connected();
      const calls = Array.from({ length: MAX_DEFAULT_WALLET_CALLS }, () =>
        selfTransfer(address),
      );
      const { transactionHash, values } =
        await walletClient.executeCallsAndWait(
          {
            calls,
            gasLimit: walletGasLimit(
              calls.map((call) => call.invocation),
              WALLET_OVERHEAD,
            ),
          },
          { onSigned },
        );
      return `executed ${toBase58(transactionHash)} with ${values.length} results`;
    });

  /**
   * Ask the wallet to sign one call more than it can show: the wallet must
   * refuse it. The SDK's batch builders refuse more than 16 calls, so the
   * dapp builds the root with the generated DefaultWallet binding.
   */
  const signOversizedBatch = () =>
    run(async () => {
      const { walletClient, address } = connected();
      const transfer = selfTransfer(address).invocation;
      const prepared = await walletClient.prepareExecution({
        invocation: transfer,
        gasLimit: gasAmount(1_000_000n),
      });
      await walletClient.signTransaction({
        ...prepared,
        invocation: DefaultWallet.v0_1.execute.invocation(
          addressFromBase58(address),
          prepared.invocation.gas_limit,
          {
            mints: [],
            calls: Array.from({ length: MAX_DEFAULT_WALLET_CALLS + 1 }, () =>
              walletCall(transfer),
            ),
          },
        ),
      });
      return "signed";
    });

  /** Deploy the example ERC20 contract from the account. */
  const deploy = () =>
    run(async () => {
      const { walletClient, address } = connected();
      const artifact = await fetch(
        new URL("../fixtures/erc20.rv32a", import.meta.url),
      ).then((response) => response.arrayBuffer());
      const deployment = prepareContractDeployment({
        deployer: addressFromBase58(address),
        contract: rv32Contract(new Uint8Array(artifact)),
      });
      const deployed = await walletClient.deployContractAndWait(
        deployment,
        { gasLimit: gasAmount(20_000_000n), amount: parseUnits("1", 7) },
        { onSigned },
      );
      return `deployed ${toBase58(deployed.address)}`;
    });

  return (
    <main>
      <h1>Test dapp</h1>
      <p data-testid="providers">
        {wallet.providers.map((provider) => provider.info.id).join(",")}
      </p>
      <p data-testid="methods">
        {wallet.provider?.supportedMethods?.join(",") ?? ""}
      </p>
      <p data-testid="status">{wallet.status}</p>
      <p data-testid="address">{wallet.address ?? ""}</p>
      <p data-testid="balance">{balance.data?.rawBalance.toString() ?? ""}</p>
      <p data-testid="error">{wallet.error?.message ?? ""}</p>
      <p data-testid="result">{result}</p>
      <p data-testid="restored">{restored ? "restored" : ""}</p>
      <p data-testid="hash">{signed?.hash ?? ""}</p>
      <p data-testid="pending">{pending ?? ""}</p>
      <p data-testid="receipt">
        {receipt.data
          ? succeeded(receipt.data)
            ? "succeeded"
            : "failed"
          : receipt.status}
      </p>
      <button type="button" onClick={() => void wallet.connect()}>
        Connect
      </button>
      <button type="button" onClick={() => void wallet.disconnect()}>
        Disconnect
      </button>
      <button type="button" onClick={() => sign(1)}>
        Sign transfer
      </button>
      <button type="button" onClick={() => sign(2)}>
        Sign batch
      </button>
      <button type="button" onClick={submit}>
        Submit
      </button>
      <button type="button" onClick={executeGrant}>
        Execute grant
      </button>
      <button type="button" onClick={signReturnedToken}>
        Sign returned token
      </button>
      <button type="button" onClick={checkCapabilities}>
        Check capabilities
      </button>
      <button type="button" onClick={executeTransfer}>
        Execute transfer
      </button>
      <button type="button" onClick={executeCalls}>
        Execute calls
      </button>
      <button type="button" onClick={signOversizedBatch}>
        Sign oversized batch
      </button>
      <button type="button" onClick={deploy}>
        Deploy
      </button>
      <label htmlFor="verifier">Verifying contract</label>
      <input
        id="verifier"
        value={verifier}
        onChange={(event) => setVerifier(event.target.value)}
      />
      <label htmlFor="spender">Spender</label>
      <input
        id="spender"
        value={spender}
        onChange={(event) => setSpender(event.target.value)}
      />
      <button type="button" onClick={signPermit}>
        Sign permit
      </button>
      <button type="button" onClick={signRawOperation}>
        Sign raw operation
      </button>
    </main>
  );
}

async function main() {
  const rpcUrl = new URLSearchParams(location.search).get("rpc");
  if (!rpcUrl) throw new Error("Open the dapp with ?rpc=<url>");
  const client = await createThruputClient({ cluster: localnet({ rpcUrl }) });
  createRoot(document.getElementById("root")!).render(
    <QueryClientProvider client={new QueryClient()}>
      <WalletProvider client={client}>
        <App />
      </WalletProvider>
    </QueryClientProvider>,
  );
}

main().catch((error: unknown) => {
  document.body.textContent = `Dapp failed: ${String(error)}`;
});
