import { useState, type FormEvent } from "react";
import type { PreparedSend } from "@/shared/messages";
import { CopyButton } from "../components/Address";
import { Button } from "../components/Button";
import { Select, TextField } from "../components/Field";
import { Notice } from "../components/Notice";
import { Page } from "../components/Page";
import { TransactionReview } from "../components/TransactionReview";
import { usePortfolio } from "../portfolio";
import { errorMessage, useLoadedState, useWalletAction } from "../wallet";

const NATIVE = "native";

/** Send the native token or a tracked token: enter, review, then send. */
export function Send({ onBack }: { onBack: () => void }) {
  const [prepared, setPrepared] = useState<PreparedSend | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  if (sent) return <Sent hash={sent} onDone={onBack} />;
  if (prepared)
    return (
      <Review
        prepared={prepared}
        onBack={() => setPrepared(null)}
        onSent={setSent}
      />
    );
  return <SendForm onBack={onBack} onPrepared={setPrepared} />;
}

function SendForm({
  onBack,
  onPrepared,
}: {
  onBack: () => void;
  onPrepared: (prepared: PreparedSend) => void;
}) {
  const state = useLoadedState();
  const prepare = useWalletAction("prepareSend");
  const portfolio = usePortfolio();
  const [token, setToken] = useState(NATIVE);
  const [recipient, setRecipient] = useState("");
  const [amount, setAmount] = useState("");
  const edit = (change: () => void) => {
    prepare.reset();
    change();
  };

  function submit(event: FormEvent) {
    event.preventDefault();
    prepare.mutate(
      { token: token === NATIVE ? null : token, recipient, amount },
      { onSuccess: onPrepared },
    );
  }

  return (
    <Page
      title="Send"
      description={`From ${state.accounts.find((entry) => entry.id === state.selectedAccountId)?.name ?? "this account"} on ${state.network.name}.`}
      onBack={onBack}
    >
      <form className="grid gap-4" onSubmit={submit}>
        <Select
          label="Token"
          name="token"
          value={token}
          onChange={(event) => edit(() => setToken(event.target.value))}
        >
          <option value={NATIVE}>Native token</option>
          {portfolio.data?.tokens.map((entry) => (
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
          placeholder="Z…"
          value={recipient}
          onChange={(event) => edit(() => setRecipient(event.target.value))}
        />
        <TextField
          label="Amount"
          name="amount"
          inputMode="decimal"
          autoComplete="off"
          placeholder="0.0"
          value={amount}
          onChange={(event) => edit(() => setAmount(event.target.value))}
        />
        {prepare.error && (
          <Notice tone="error">{errorMessage(prepare.error)}</Notice>
        )}
        <div>
          <Button
            type="submit"
            variant="primary"
            disabled={
              recipient.trim() === "" ||
              amount.trim() === "" ||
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
  onSent,
}: {
  prepared: PreparedSend;
  onBack: () => void;
  onSent: (hash: string) => void;
}) {
  const state = useLoadedState();
  const confirm = useWalletAction("confirmSend");
  const account = state.accounts.find(
    (entry) => entry.id === state.selectedAccountId,
  );
  return (
    <Page
      title={`Send ${prepared.amount}`}
      description="Check the transfer before you send it."
      onBack={onBack}
    >
      <div className="grid gap-0.5 text-sm/5">
        <p className="text-muted-foreground">To</p>
        <p
          className="font-mono text-xs/4 break-all text-foreground"
          data-testid="send-recipient"
        >
          {prepared.recipient}
        </p>
      </div>
      {prepared.notes.map((note) => (
        <Notice key={note}>{note}</Notice>
      ))}
      {account && (
        <TransactionReview
          transaction={prepared.transaction}
          account={{ name: account.name, address: account.address }}
        />
      )}
      {confirm.error && (
        <Notice tone="error">{errorMessage(confirm.error)}</Notice>
      )}
      <div className="grid grid-cols-2 gap-3">
        <Button onClick={onBack} disabled={confirm.isPending}>
          Back
        </Button>
        <Button
          variant="primary"
          disabled={confirm.isPending}
          onClick={() =>
            confirm.mutate(
              { id: prepared.id },
              { onSuccess: ({ hash }) => onSent(hash) },
            )
          }
        >
          {confirm.isPending ? "Sending…" : "Send"}
        </Button>
      </div>
    </Page>
  );
}

function Sent({ hash, onDone }: { hash: string; onDone: () => void }) {
  return (
    <Page
      title="Sent"
      description="The wallet tracks it in Activity until it commits."
    >
      <div className="grid gap-0.5 text-sm/5">
        <p className="text-muted-foreground">Transaction hash</p>
        <div className="flex items-center gap-1">
          <p
            className="min-w-0 font-mono text-xs/4 break-all text-foreground"
            data-testid="sent-hash"
          >
            {hash}
          </p>
          <CopyButton text={hash} label="Copy transaction hash" />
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
