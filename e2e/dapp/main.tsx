import { createThruputClient, localnet } from "@thruputchain/client";
import { useBalance, useWallet, WalletProvider } from "@thruputchain/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";

/**
 * A test dapp for the end-to-end tests. It uses `@thruputchain/react` the way
 * an app would. `?rpc=` is the RPC URL of the test node. Elements that tests
 * read have a `data-testid`.
 */
function App() {
  const wallet = useWallet();
  const balance = useBalance();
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
      <button type="button" onClick={() => void wallet.connect()}>
        Connect
      </button>
      <button type="button" onClick={() => void wallet.disconnect()}>
        Disconnect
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
