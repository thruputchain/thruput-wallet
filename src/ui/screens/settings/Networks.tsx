import { useState } from "react";
import type { WalletNetwork } from "@/shared/messages";
import { Button } from "../../components/Button";
import { TextField } from "../../components/Field";
import { Notice } from "../../components/Notice";
import { Page } from "../../components/Page";
import { errorMessage, useLoadedState, useWalletAction } from "../../wallet";
import type { Navigate } from "./Settings";

const KIND_LABELS: Record<WalletNetwork["kind"], string> = {
  futurenet: "Public test network",
  local: "Thruput node on this computer",
  custom: "Custom network",
};

export function Networks({ go, onBack }: { go: Navigate; onBack: () => void }) {
  const state = useLoadedState();
  const select = useWalletAction("selectNetwork");
  const remove = useWalletAction("removeNetwork");
  const [removing, setRemoving] = useState<string>();
  const error = select.error ?? remove.error;

  return (
    <Page
      title="Networks"
      description="The wallet checks each network's identity, and asks you before it uses a network that has reset."
      onBack={onBack}
    >
      {error && <Notice tone="error">{errorMessage(error)}</Notice>}
      <ul role="list" className="divide-y divide-line">
        {state.networks.map((network) => {
          const selected = network.id === state.network.id;
          return (
            <li key={network.id} className="grid gap-2 py-3">
              <div className="flex items-start justify-between gap-3">
                <div className="grid min-w-0 gap-0.5">
                  <p className="flex items-center gap-2 text-sm/5 font-medium text-foreground">
                    {network.name}
                    {selected && (
                      <span className="rounded-sm bg-surface px-1.5 text-xs/5 font-medium text-muted-foreground">
                        Selected
                      </span>
                    )}
                  </p>
                  <p className="text-sm/5 text-muted-foreground">
                    {KIND_LABELS[network.kind]}
                  </p>
                  <p className="truncate font-mono text-sm/5 text-muted-foreground">
                    {network.rpcUrl}
                  </p>
                </div>
              </div>
              <div className="flex gap-2">
                {!selected && (
                  <Button
                    size="sm"
                    disabled={select.isPending}
                    onClick={() => select.mutate({ id: network.id })}
                  >
                    Use this network
                  </Button>
                )}
                {network.kind === "custom" &&
                  (removing === network.id ? (
                    <>
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={remove.isPending}
                        onClick={() => remove.mutate({ id: network.id })}
                      >
                        Remove {network.name}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setRemoving(undefined)}
                      >
                        Cancel
                      </Button>
                    </>
                  ) : (
                    <Button size="sm" onClick={() => setRemoving(network.id)}>
                      Remove
                    </Button>
                  ))}
              </div>
            </li>
          );
        })}
      </ul>
      <div>
        <Button onClick={() => go({ name: "addNetwork" })}>
          Add a network
        </Button>
      </div>
    </Page>
  );
}

export function AddNetwork({ onDone }: { onDone: () => void }) {
  const preview = useWalletAction("previewNetwork");
  const add = useWalletAction("addNetwork");
  const [name, setName] = useState("");
  const [rpcUrl, setRpcUrl] = useState("");
  const [explorerUrl, setExplorerUrl] = useState("");
  const checked = preview.data;

  /** Change a field. Only a new RPC URL needs a new identity check. */
  function edit(update: () => void, rpcChanged = false) {
    update();
    if (rpcChanged) preview.reset();
    add.reset();
  }

  return (
    <Page
      title="Add a network"
      description="Use a Thruput node on this computer, or another network that you trust."
      onBack={onDone}
    >
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!checked) preview.mutate({ rpcUrl });
          else
            add.mutate(
              {
                name,
                rpcUrl: checked.rpcUrl,
                networkHash: checked.networkHash,
                ...(explorerUrl.trim() && { explorerUrl }),
              },
              { onSuccess: onDone },
            );
        }}
      >
        <TextField
          label="Name"
          name="name"
          maxLength={32}
          value={name}
          onChange={(event) => edit(() => setName(event.target.value))}
        />
        <TextField
          label="RPC URL"
          name="rpcUrl"
          inputMode="url"
          spellCheck={false}
          autoCapitalize="none"
          placeholder="https://"
          value={rpcUrl}
          onChange={(event) => edit(() => setRpcUrl(event.target.value), true)}
          hint="Use HTTPS. Plain HTTP works only for localhost."
          error={preview.error ? errorMessage(preview.error) : undefined}
        />
        <div>
          <Button
            size="sm"
            onClick={() => edit(() => setRpcUrl("http://127.0.0.1:9545"), true)}
          >
            Use a local node
          </Button>
        </div>
        <TextField
          label="Explorer URL"
          name="explorerUrl"
          inputMode="url"
          spellCheck={false}
          autoCapitalize="none"
          placeholder="Optional"
          value={explorerUrl}
          onChange={(event) => edit(() => setExplorerUrl(event.target.value))}
        />
        {checked && (
          <Notice>
            <p>
              Check that this is the network you expect. The wallet uses it only
              while it keeps this identity.
            </p>
            <dl className="grid gap-1">
              <dt className="font-medium">Network identity</dt>
              <dd className="font-mono text-xs/4 break-all">
                {checked.networkHash}
              </dd>
              <dt className="font-medium">Test token faucet</dt>
              <dd>
                {checked.capabilities.includes("airdrop")
                  ? "Available"
                  : "Not available"}
              </dd>
            </dl>
          </Notice>
        )}
        {add.error && <Notice tone="error">{errorMessage(add.error)}</Notice>}
        <Button
          type="submit"
          variant="primary"
          disabled={
            !name.trim() || !rpcUrl.trim() || preview.isPending || add.isPending
          }
        >
          {checked ? "Add network" : "Check network"}
        </Button>
      </form>
    </Page>
  );
}
