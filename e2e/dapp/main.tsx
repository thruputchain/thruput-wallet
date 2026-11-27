import {
  addressFromBase58,
  createThruputClient,
  gasAmount,
  localnet,
} from "@thruputchain/client";
import { ERC20 } from "@thruputchain/client/contracts";
import type { SignTransactionResult } from "@thruputchain/client/provider";
import { NATIVE_TOKEN_ADDRESS } from "@thruputchain/protocol";
import {
  useBalance,
  useWallet,
  useWalletClient,
  WalletProvider,
} from "@thruputchain/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { createRoot } from "react-dom/client";

/** A transfer of one base unit of the native token to the account itself. */
function selfTransfer(address: string) {
  return ERC20.v0_1.transfer.call({
    address: NATIVE_TOKEN_ADDRESS,
    gasLimit: gasAmount(500_000n),
    args: { receiver: addressFromBase58(address), amount: 1n },
  }).invocation;
}

/**
 * The wallet's numeric provider code. The SDK adapter keeps it in
 * `context.providerCode`; the raw provider throws it as `code`.
 */
function errorCode(error: unknown): string {
  const { code, context } = error as {
    code?: unknown;
    context?: { providerCode?: number };
  };
  return String(context?.providerCode ?? code ?? error);
}

/**
 * A test dapp for the end-to-end tests. It uses `@thruputchain/react` the way
 * an app would. `?rpc=` is the RPC URL of the test node. Elements that tests
 * read have a `data-testid`.
 *
 * It signs through the SDK adapter, which verifies each result, and submits
 * through the raw provider, so a test can send the same bytes twice.
 */
function App() {
  const wallet = useWallet();
  const walletClient = useWalletClient();
  const balance = useBalance();
  const [signed, setSigned] = useState<SignTransactionResult | null>(null);
  const [result, setResult] = useState("");

  function run(task: () => Promise<string>) {
    setResult("waiting");
    task().then(setResult, (error: unknown) =>
      setResult(`error ${errorCode(error)}`),
    );
  }

  const sign = (calls: number) =>
    run(async () => {
      if (!walletClient || !wallet.address) throw new Error("Not connected");
      const transfers = Array.from({ length: calls }, () =>
        selfTransfer(wallet.address!),
      );
      const transaction =
        calls === 1
          ? await walletClient.prepareExecution({
              invocation: transfers[0]!,
              gasLimit: gasAmount(1_000_000n),
            })
          : await walletClient.prepareBatchExecution({
              invocations: transfers,
              gasLimit: gasAmount(BigInt(calls) * 1_000_000n),
            });
      setSigned(await walletClient.signTransaction(transaction));
      return "signed";
    });

  const submit = () =>
    run(async () => {
      if (!wallet.provider || !wallet.address || !signed)
        throw new Error("Sign first");
      const reply = (await wallet.provider.request({
        method: "submitTransaction",
        params: {
          account: wallet.address,
          networkHash: wallet.networkHash,
          signedTransaction: signed.signedTransaction,
        },
      })) as { hash: string };
      return `submitted ${reply.hash}`;
    });

  return (
    <main>
      <h1>Test dapp</h1>
      <p data-testid="providers">
        {wallet.providers.map((provider) => provider.info.id).join(",")}
      </p>
      <p data-testid="status">{wallet.status}</p>
      <p data-testid="address">{wallet.address ?? ""}</p>
      <p data-testid="balance">{balance.data?.rawBalance.toString() ?? ""}</p>
      <p data-testid="error">{wallet.error?.message ?? ""}</p>
      <p data-testid="result">{result}</p>
      <p data-testid="hash">{signed?.hash ?? ""}</p>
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
