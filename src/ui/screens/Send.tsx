import { useState, type FormEvent } from "react";
import type { PreparedSend, SendResult } from "@/shared/messages";
import { CopyButton } from "../components/Address";
import { Button } from "../components/Button";
import { Select, TextField } from "../components/Field";
import { Notice } from "../components/Notice";
import { Page } from "../components/Page";
import { TransactionReview } from "../components/TransactionReview";
import { addressPlaceholder } from "../format";
import { usePortfolio } from "../portfolio";
import {
  errorMessage,
  useLoadedState,
  useSelectedAccount,
  useShowAddress,
  useWalletAction,
} from "../wallet";

const NATIVE = "native";

interface Draft {
  token: string;
  recipient: string;
  amount: string;
}

/** Send the native token or a tracked token: enter, review, then send. */
export function Send({ onBack }: { onBack: () => void }) {
  const { network, selectedAccountId } = useLoadedState();
  const selection = `${network.id}:${network.networkHash}:${selectedAccountId}`;
  // A selection change resets an editable draft. Once the user sends, keep
  // the original review and its result until they leave or go back.
  const [submittedFrom, setSubmittedFrom] = useState<string | null>(null);
  return (
    <SendDraft
      key={submittedFrom ?? selection}
      onSubmit={() => setSubmittedFrom(selection)}
      onEdit={() => setSubmittedFrom(null)}
      onBack={onBack}
    />
  );
}

function SendDraft({
  onSubmit,
  onEdit,
  onBack,
}: {
  onSubmit: () => void;
  onEdit: () => void;
  onBack: () => void;
}) {
  // The draft lives here, so going back from the review keeps it.
  const [draft, setDraft] = useState<Draft>({
    token: NATIVE,
    recipient: "",
    amount: "",
  });
  const [prepared, setPrepared] = useState<PreparedSend | null>(null);
  if (prepared)
    return (
      <Review
        prepared={prepared}
        onBack={() => {
          onEdit();
          setPrepared(null);
        }}
        onSubmit={onSubmit}
        onDone={onBack}
      />
    );
  return (
    <SendForm
      draft={draft}
      onChange={setDraft}
      onBack={onBack}
      onPrepared={setPrepared}
    />
  );
}

function SendForm({
  draft,
  onChange,
  onBack,
  onPrepared,
}: {
  draft: Draft;
  onChange: (draft: Draft) => void;
  onBack: () => void;
  onPrepared: (prepared: PreparedSend) => void;
}) {
  const state = useLoadedState();
  const selected = useSelectedAccount();
  const prepare = useWalletAction("prepareSend");
  const portfolio = usePortfolio();
  const tokens = portfolio.data?.tokens ?? [];
  // A removed token must never turn an existing draft into a native transfer.
  const { token } = draft;
  const available =
    token === NATIVE || tokens.some((entry) => entry.address === token);
  const edit = (change: Partial<Draft>) => {
    prepare.reset();
    onChange({ ...draft, ...change });
  };

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!available) return;
    prepare.mutate(
      {
        token: token === NATIVE ? null : token,
        recipient: draft.recipient,
        amount: draft.amount,
      },
      { onSuccess: onPrepared },
    );
  }

  return (
    <Page
      title="Send"
      description={`From ${selected?.name ?? "this account"} on ${state.network.name}.`}
      onBack={onBack}
    >
      <form className="grid gap-4" onSubmit={submit}>
        <Select
          label="Token"
          name="token"
          value={token}
          onChange={(event) => edit({ token: event.target.value })}
        >
          {!available && (
            <option value={token} disabled>
              Token unavailable
            </option>
          )}
          <option value={NATIVE}>Native token</option>
          {tokens.map((entry) => (
            <option key={entry.address} value={entry.address}>
              {entry.symbol}
            </option>
          ))}
        </Select>
        <TextField
          label="To"
          name="recipient"
          spellCheck={false}
          autoCapitalize="none"
          placeholder={addressPlaceholder(state.stellarMode)}
          value={draft.recipient}
          onChange={(event) => edit({ recipient: event.target.value })}
        />
        <TextField
          label="Amount"
          name="amount"
          inputMode="decimal"
          autoComplete="off"
          placeholder="0.0"
          value={draft.amount}
          onChange={(event) => edit({ amount: event.target.value })}
        />
        {prepare.error && (
          <Notice tone="error">{errorMessage(prepare.error)}</Notice>
        )}
        <div>
          <Button
            type="submit"
            variant="primary"
            disabled={
              !available ||
              draft.recipient.trim() === "" ||
              draft.amount.trim() === "" ||
              prepare.isPending
            }
          >
            {prepare.isPending ? "Checking…" : "Review"}
          </Button>
        </div>
      </form>
    </Page>
  );
}

function Review({
  prepared,
  onBack,
  onSubmit,
  onDone,
}: {
  prepared: PreparedSend;
  onBack: () => void;
  onSubmit: () => void;
  onDone: () => void;
}) {
  const show = useShowAddress();
  const state = useLoadedState();
  const confirm = useWalletAction("confirmSend");
  if (confirm.isSuccess) return <Sent result={confirm.data} onDone={onDone} />;
  // The account that the transfer was prepared for, not the live selection.
  const account = state.accounts.find(
    (entry) => entry.address === prepared.account,
  );
  return (
    <Page
      title={`Send ${prepared.amount}`}
      description="Check the transfer before you send it."
      // While the wallet sends, leaving would not cancel the transfer.
      {...(!confirm.isPending && { onBack })}
    >
      <div className="grid gap-0.5 text-sm/5">
        <p className="text-muted-foreground">To</p>
        <p
          className="font-mono text-xs/4 break-all text-foreground"
          data-testid="send-recipient"
        >
          {show(prepared.recipient)}
        </p>
      </div>
      {prepared.token && (
        <div className="grid gap-0.5 text-sm/5">
          <p className="text-muted-foreground">Token contract</p>
          <p className="font-mono text-xs/4 break-all text-foreground">
            {show(prepared.token)}
          </p>
        </div>
      )}
      {prepared.notes.map((note) => (
        <Notice key={note}>{note}</Notice>
      ))}
      <TransactionReview
        transaction={prepared.transaction}
        account={{ name: account?.name, address: prepared.account }}
      />
      {confirm.error && (
        <Notice tone="error">{errorMessage(confirm.error)}</Notice>
      )}
      <div className="grid grid-cols-2 gap-3">
        <Button onClick={onBack} disabled={confirm.isPending}>
          Back
        </Button>
        <Button
          variant="primary"
          disabled={!confirm.isIdle}
          onClick={() => {
            onSubmit();
            confirm.mutate({ id: prepared.id });
          }}
        >
          {confirm.isPending ? "Sending…" : "Send"}
        </Button>
      </div>
    </Page>
  );
}

function Sent({ result, onDone }: { result: SendResult; onDone: () => void }) {
  return (
    <Page
      title={result.confirmed ? "Sent" : "Not confirmed"}
      description="The wallet tracks it in Activity until it commits."
    >
      {!result.confirmed && (
        <Notice tone="warning">
          The wallet could not tell whether the network received this transfer.
          Check it in Activity before you send again: it may still commit.
        </Notice>
      )}
      <div className="grid gap-0.5 text-sm/5">
        <p className="text-muted-foreground">Transaction hash</p>
        <div className="flex items-center gap-1">
          <p
            className="min-w-0 font-mono text-xs/4 break-all text-foreground"
            data-testid="sent-hash"
          >
            {result.hash}
          </p>
          <CopyButton text={result.hash} label="Copy transaction hash" />
        </div>
      </div>
      <div>
        <Button variant="primary" onClick={onDone}>
          Done
        </Button>
      </div>
    </Page>
  );
}
