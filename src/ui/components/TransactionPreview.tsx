import type {
  CallPreview,
  GrantPreview,
  TransactionPreview as Preview,
} from "@/shared/messages";
import { collapses, COLLAPSE_CHARS, formatCount, shorten } from "../format";
import { useShowAddress } from "../wallet";
import { Notice } from "./Notice";

const SOURCES: Record<CallPreview["source"], string> = {
  spec: "On-chain spec",
  builtin: "Built-in",
  none: "Not decoded",
};

/**
 * What a transaction asks for: each call, and where its decoding comes from.
 * Decoding shows the request; it does not prove what a contract does.
 */
export function TransactionPreview({ preview }: { preview: Preview }) {
  const {
    action,
    calls,
    omitted,
    deployment,
    attachedCode,
    grants,
    omittedGrants,
  } = preview;
  return (
    <section aria-label="What this transaction does" className="grid gap-3">
      {action === "deploy" && deployment && (
        <div className="grid gap-1 rounded-lg bg-surface p-3 text-sm/5">
          <p className="font-medium text-foreground">Deploy a contract</p>
          <p className="text-muted-foreground">
            Funding{" "}
            <span className="text-foreground">{deployment.funding}</span>
          </p>
          <p className="text-muted-foreground">
            Code{" "}
            <span className="font-mono break-all text-foreground">
              {deployment.codeHash}
            </span>
          </p>
        </div>
      )}
      {action === "unknown" && (
        <Notice tone="warning">The wallet cannot read this transaction.</Notice>
      )}
      {grants.length > 0 && (
        <>
          <Notice tone="warning">
            This transaction grants authority in your account&apos;s name to the
            contracts below, and to the contracts they pass grants on to. Each
            can use its grant once, in this transaction, for what the
            grant&apos;s data allows, such as moving your tokens. Sign only if
            you trust this site.
          </Notice>
          <ol className="grid gap-2" aria-label="Grants">
            {grants.map((grant, index) => (
              <Grant key={index} grant={grant} label={`Grant ${index + 1}`} />
            ))}
          </ol>
          {omittedGrants > 0 && (
            <p className="text-sm/5 text-muted-foreground">
              {omittedGrants} more {omittedGrants === 1 ? "grant" : "grants"}{" "}
              not shown.
            </p>
          )}
        </>
      )}
      {calls.length > 0 && (
        <ol className="grid gap-2" aria-label="Calls">
          {calls.map((call, index) => (
            <Call key={index} call={call} />
          ))}
        </ol>
      )}
      {omitted > 0 && (
        <p className="text-sm/5 text-muted-foreground">
          {omitted} more {omitted === 1 ? "call" : "calls"} not shown.
        </p>
      )}
      {attachedCode.length > 0 && (
        <p className="text-sm/5 text-muted-foreground">
          Attaches contract code:{" "}
          {attachedCode.map((hash, index) => (
            <span key={index} className="font-mono text-foreground">
              {shorten(hash)}{" "}
            </span>
          ))}
        </p>
      )}
      {preview.truncated && (
        <p className="text-sm/5 text-muted-foreground">
          Some values are cut short or not shown.
        </p>
      )}
      <p className="text-xs/4 text-muted-foreground">
        Decoding shows what the transaction asks for. It does not prove what the
        contract does.
      </p>
    </section>
  );
}

function Call({ call }: { call: CallPreview }) {
  const show = useShowAddress();
  return (
    <li className="grid gap-2 rounded-lg bg-surface p-3 text-sm/5">
      <div className="flex items-baseline justify-between gap-3">
        <p className="min-w-0 font-medium break-words text-foreground">
          {call.method ?? "Unknown call"}
        </p>
        <p
          className={`shrink-0 text-xs/4 ${call.source === "none" ? "text-warning" : "text-muted-foreground"}`}
        >
          {SOURCES[call.source]}
        </p>
      </div>
      <div className="grid gap-0.5">
        <p className="text-xs/4 text-muted-foreground">
          Contract{call.contractName && ` · ${call.contractName}`}
        </p>
        <p className="font-mono text-xs/4 break-all text-foreground">
          {show(call.contract)}
        </p>
        <p className="text-xs/4 text-muted-foreground">
          Compute limit {formatCount(call.computeLimit)}
        </p>
      </div>
      {call.arguments.length > 0 && (
        <dl className="grid gap-1">
          {call.arguments.map((argument, index) => (
            <div key={index} className="grid gap-0.5">
              <dt className="text-xs/4 text-muted-foreground">
                {argument.name}
              </dt>
              <dd className="font-mono text-xs/4 break-all text-foreground">
                <Value text={argument.value} />
              </dd>
            </div>
          ))}
        </dl>
      )}
      {call.tokens.length > 0 && (
        <p className="text-xs/4 text-foreground">
          Gets {call.tokens.join(", ")}. A token from an earlier call can carry
          a grant above.
        </p>
      )}
      {call.raw?.unsupportedSchema !== undefined && (
        <p className="text-xs/4 text-warning">
          This wallet cannot read contract spec schema{" "}
          {call.raw.unsupportedSchema}.
        </p>
      )}
      {call.raw && (
        <dl className="grid gap-1 font-mono text-xs/4 break-all">
          <dt className="font-sans text-muted-foreground">Selector</dt>
          <dd className="text-foreground">{call.raw.selector}</dd>
          <dt className="font-sans text-muted-foreground">Calldata</dt>
          <dd className="text-foreground">
            <Value text={call.raw.calldata} />
          </dd>
        </dl>
      )}
    </li>
  );
}

function Grant({ grant, label }: { grant: GrantPreview; label: string }) {
  const show = useShowAddress();
  return (
    <li className="grid gap-1 rounded-lg bg-surface p-3 text-sm/5">
      <p className="font-medium text-foreground">{label}</p>
      {grant.consumer === null ? (
        <p className="text-xs/4 text-warning">
          The wallet cannot read this grant. Its raw data is below.
        </p>
      ) : (
        <>
          <p className="text-xs/4 text-muted-foreground">
            For contract{grant.consumerName && ` · ${grant.consumerName}`}
          </p>
          <p className="font-mono text-xs/4 break-all text-foreground">
            {show(grant.consumer)}
          </p>
        </>
      )}
      <p className="text-xs/4 text-muted-foreground">Data</p>
      <div className="font-mono text-xs/4 break-all text-foreground">
        <Value text={grant.payload} />
      </div>
      {grant.children.length > 0 && (
        <ol className="grid gap-2 pl-3" aria-label={`${label} passes on`}>
          {grant.children.map((child, index) => (
            <Grant key={index} grant={child} label={`${label}.${index + 1}`} />
          ))}
        </ol>
      )}
    </li>
  );
}

/**
 * A value in full. Only long raw hex shows collapsed, with its start and its
 * length: decoded text always shows whole, so that a long field cannot push
 * the ones after it out of sight. The whole value is always there to read,
 * because the wallet signs only what it shows in full.
 */
export function Value({ text }: { text: string }) {
  if (!collapses(text)) return text;
  return (
    <details>
      <summary className="cursor-pointer">
        {text.slice(0, COLLAPSE_CHARS)}…{" "}
        <span className="font-sans text-muted-foreground">
          (show all {formatCount(String(text.length))} characters)
        </span>
      </summary>
      {text}
    </details>
  );
}
