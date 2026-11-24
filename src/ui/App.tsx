import { QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "./components/Button";
import { Notice } from "./components/Notice";
import { Main } from "./screens/Main";
import { Onboarding } from "./screens/onboarding/Onboarding";
import { Unlock } from "./screens/Unlock";
import {
  createQueryClient,
  errorMessage,
  useWalletEvents,
  useWalletState,
} from "./wallet";

/** Whether this page is the full-tab view (`?view=tab`) rather than the popup. */
export const inTab = new URLSearchParams(location.search).get("view") === "tab";

/** The popup and the full-tab view. */
export function App() {
  const [queryClient] = useState(createQueryClient);
  return (
    <QueryClientProvider client={queryClient}>
      <div
        className={`isolate flex flex-col ${inTab ? "mx-auto min-h-dvh max-w-md border-x border-line" : "min-h-[600px]"}`}
      >
        <Screens inTab={inTab} />
      </div>
    </QueryClientProvider>
  );
}

function Screens({ inTab }: { inTab: boolean }) {
  useWalletEvents();
  const state = useWalletState();

  if (state.isPending)
    return (
      <main className="p-4">
        <p className="text-sm/5 text-muted-foreground" role="status">
          Loading…
        </p>
      </main>
    );
  if (!state.data)
    return (
      <main className="grid gap-3 p-4">
        <Notice tone="error">{errorMessage(state.error)}</Notice>
        <div>
          <Button onClick={() => void state.refetch()}>Try again</Button>
        </div>
      </main>
    );
  // A failed refetch keeps the last state, so open forms survive it.
  const refetchError = state.isError ? (
    <Notice tone="error">{errorMessage(state.error)}</Notice>
  ) : null;
  if (!state.data.hasVault)
    return (
      <main className="grid gap-4 p-4">
        {refetchError}
        <Onboarding inTab={inTab} />
      </main>
    );
  if (state.data.locked)
    return (
      <main className="grid gap-4 p-4">
        {refetchError}
        <Unlock />
      </main>
    );
  return (
    <>
      {refetchError && <div className="p-4 pb-0">{refetchError}</div>}
      <Main inTab={inTab} />
    </>
  );
}
