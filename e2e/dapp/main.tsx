import {
  addressFromBase58,
  createThruputClient,
  gasAmount,
  isThruputError,
  localnet,
  buildNamedCodecs,
  ContractTypeKind,
  parseUnits,
  prepareContractDeployment,
  resolveCodec,
  rv32Contract,
  signedToken,
  toBase58,
  walletGasLimit,
  type Invocation,
  type TransactionReceipt,
} from "@thruputchain/client";
import {
  DefaultWallet,
  ERC20,
  ERC20Permit,
  ERC20PermitSpec,
  thruput_erc20_permit_if,
} from "@thruputchain/client/contracts";
import {
  MAX_DEFAULT_WALLET_CALLS,
  parseSubmitTransactionResult,
  parseWalletProviderError,
  type SignTransactionResult,
} from "@thruputchain/client/provider";
import type { PendingWalletTransaction } from "@thruputchain/client/wallet";
import {
  authTokenPayload,
  codec,
  NATIVE_TOKEN_ADDRESS,
  serialize,
  serializeCxs,
  type AuthTokenNode,
} from "@thruputchain/protocol";
import {
  useBalance,
  useExecute,
  useWaitForTransactionReceipt,
  useWallet,
  useWalletClient,
  WalletProvider,
} from "@thruputchain/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { createRoot } from "react-dom/client";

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
 * A grant that lets the account spend `amount` of its own native tokens with
 * `transferFromSigned`. The payload is the spec's `PermitGrant`, encoded as
 * the token contract reads it.
 */
function nativePermit(address: string, amount: bigint): AuthTokenNode {
  const method = ERC20PermitSpec.interfaces
    .flatMap((iface) => iface.methods)
    .find((entry) => entry.name === "transfer_from_signed");
  const grant = method?.args.find((arg) => arg.name === "grant")?.ty;
  if (grant?.v !== ContractTypeKind.SignedToken)
    throw new Error("ERC20Permit has no grant argument");
  const payloadType = grant.signed_token_preimage.preimage_type;
  if (!payloadType) throw new Error("The grant has no payload type");
  const grantPayload: thruput_erc20_permit_if.v0_1.PermitGrant = {
    spender: addressFromBase58(address),
    amount,
  };
  const payload = serializeCxs(
    grantPayload,
    resolveCodec(payloadType, buildNamedCodecs(ERC20PermitSpec.type_defs)),
  );
  return {
    consumer_address: NATIVE_TOKEN_ADDRESS,
    payload: authTokenPayload(payload),
    child_nodes: [],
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
  const balance = useBalance();
  const execute = useExecute();
  const [signed, setSigned] = useState<SignTransactionResult | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const receipt = useWaitForTransactionReceipt({ hash: pending });
  const [result, setResult] = useState("");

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
