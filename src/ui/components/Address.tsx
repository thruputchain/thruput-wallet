import { CheckIcon, Square2StackIcon } from "@heroicons/react/16/solid";
import { useEffect, useState } from "react";
import { shorten } from "../format";
import { useShowAddress } from "../wallet";
import { Button, IconButton } from "./Button";

/** Copy text, and report success for a moment. */
export function useCopy() {
  const [result, setResult] = useState<"copied" | "failed">();
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(undefined), 1500);
    return () => clearTimeout(timer);
  }, [result]);
  return {
    result,
    copy: (text: string) =>
      navigator.clipboard.writeText(text).then(
        () => setResult("copied"),
        () => setResult("failed"),
      ),
  };
}

/**
 * A button that copies text. The result is announced once, from a status
 * region outside the button: a button's own content is not announced.
 */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const { result, copy } = useCopy();
  const status =
    result === "copied" ? "Copied" : result === "failed" ? "Copy failed" : "";
  return (
    <>
      <IconButton label={label} onClick={() => void copy(text)}>
        {result === "copied" ? (
          <CheckIcon className="size-4 fill-success" />
        ) : (
          <Square2StackIcon className="size-4 fill-current" />
        )}
      </IconButton>
      <span className="sr-only" role="status">
        {status}
      </span>
    </>
  );
}

/**
 * An account address in the user's form: a short form with copy, and the full
 * value on request.
 */
export function Address({ address }: { address: string }) {
  const show = useShowAddress();
  const text = show(address);
  const [full, setFull] = useState(false);
  return (
    <div className="grid gap-1">
      <div className="flex items-center gap-1">
        <p
          className={`min-w-0 font-mono text-sm/5 text-foreground ${full ? "break-all" : "truncate"}`}
        >
          {full ? text : shorten(text)}
        </p>
        <CopyButton text={text} label="Copy address" />
      </div>
      <div>
        <Button
          variant="ghost"
          size="sm"
          className="-ml-2.5"
          onClick={() => setFull(!full)}
        >
          {full ? "Show less" : "Show full address"}
        </Button>
      </div>
    </div>
  );
}
