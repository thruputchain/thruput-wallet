import {
  QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";
import { browser } from "wxt/browser";
import { WalletError } from "@/shared/errors";
import {
  isWalletEvent,
  type Operation,
  type OperationInput,
  type OperationOutputs,
  type WalletState,
} from "@/shared/messages";
import { callWallet } from "@/shared/wallet";
import { displayAddress } from "./format";

export const stateKey = ["wallet", "state"] as const;

export function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      // The background is local: a failed call is an answer, not a blip.
      // Calls never wait for the browser to be online, so that a lock and
      // the state refresh after one still work offline.
      queries: {
        retry: false,
        refetchOnWindowFocus: true,
        networkMode: "always",
      },
      // Some results are secrets, such as an exported phrase. Do not keep
      // them in the cache after the screen that asked for them closes.
      mutations: { retry: false, gcTime: 0, networkMode: "always" },
    },
  });
}

/** The wallet state. Every screen reads it from here. */
export function useWalletState() {
  return useQuery({
    queryKey: stateKey,
    queryFn: () => callWallet("getState"),
  });
}

/** The wallet state on screens that render only when it has loaded. */
export function useLoadedState(): WalletState {
  const { data } = useWalletState();
  if (!data) throw new Error("Wallet state is not loaded");
  return data;
}

/** The selected account, or undefined when the wallet has none. */
export function useSelectedAccount() {
  const { accounts, selectedAccountId } = useLoadedState();
  return accounts.find((entry) => entry.id === selectedAccountId);
}

/** Show a base58 address in the user's address form (Stellar mode). */
export function useShowAddress(): (base58: string) => string {
  const { stellarMode } = useLoadedState();
  return (base58) => displayAddress(base58, stellarMode);
}

/** Read the state again when the background says it changed. */
export function useWalletEvents() {
  const queryClient = useQueryClient();
  useEffect(() => {
    const listener = (message: unknown) => {
      // Any change can change any wallet query: the state, connected
      // sites, network status.
      if (isWalletEvent(message))
        void queryClient.invalidateQueries({ queryKey: ["wallet"] });
    };
    browser.runtime.onMessage.addListener(listener);
    return () => browser.runtime.onMessage.removeListener(listener);
  }, [queryClient]);
}

/**
 * Run a wallet operation. Operations that return the wallet state update the
 * state cache directly; others refresh it.
 */
export function useWalletAction<O extends Operation>(op: O) {
  const queryClient = useQueryClient();
  return useMutation<OperationOutputs[O], WalletError, OperationInput<O>>({
    mutationFn: (input) =>
      (
        callWallet as (
          op: O,
          input: OperationInput<O>,
        ) => Promise<OperationOutputs[O]>
      )(op, input),
    onSuccess: (result) => {
      if (isWalletState(result)) queryClient.setQueryData(stateKey, result);
      else void queryClient.invalidateQueries({ queryKey: stateKey });
    },
  });
}

function isWalletState(value: unknown): value is WalletState {
  return (
    typeof value === "object" &&
    value !== null &&
    "hasVault" in value &&
    "locked" in value
  );
}

/**
 * Split an error for a password form: a wrong password belongs under the
 * password field; anything else belongs in a notice.
 */
export function splitPasswordError(error: unknown): {
  field?: string;
  notice?: string;
} {
  if (!error) return {};
  if (error instanceof WalletError && error.code === "wrongPassword")
    return { field: error.message };
  return { notice: errorMessage(error) };
}

/** A message for an error, safe to show. */
export function errorMessage(error: unknown): string {
  if (error instanceof WalletError) return error.message;
  return "Something went wrong. Try again.";
}
