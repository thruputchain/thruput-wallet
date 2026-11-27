import { useQuery } from "@tanstack/react-query";
import { callWallet } from "@/shared/wallet";
import { useLoadedState } from "./wallet";

/**
 * What the selected account holds on the selected network. Data shows only
 * when it is for the network and account that the page shows.
 */
export function usePortfolio() {
  const state = useLoadedState();
  const account = state.accounts.find(
    (entry) => entry.id === state.selectedAccountId,
  );
  const query = useQuery({
    queryKey: [
      "wallet",
      "portfolio",
      state.network.id,
      state.network.networkHash,
      account?.address,
    ],
    queryFn: () => callWallet("getPortfolio"),
    refetchInterval: 15_000,
  });
  // Show balances only for the network and account that the page shows.
  const matches =
    query.data?.account === account?.address &&
    query.data?.networkId === state.network.id &&
    query.data?.networkHash === state.network.networkHash;
  return { ...query, data: matches ? query.data : undefined };
}
