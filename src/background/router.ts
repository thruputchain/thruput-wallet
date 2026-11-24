import * as v from "valibot";
import { browser, type Browser } from "wxt/browser";
import { serializeError, WalletError } from "@/shared/errors";
import {
  operations,
  PASSIVE_OPERATIONS,
  READ_OPERATIONS,
  type CheckedInput,
  type Operation,
  type OperationOutputs,
  type UiRequest,
  type UiResponse,
} from "@/shared/messages";

export type Handlers = {
  [O in Operation]: (input: CheckedInput<O>) => Promise<OperationOutputs[O]>;
};

export interface RouterOptions {
  handlers: Handlers;
  /** Runs before each trusted request that counts as user activity. */
  beforeHandle?: () => Promise<void>;
  /** Runs after each operation that can change the state succeeds. */
  afterChange?: () => void;
}

/** Only the wallet's own pages may call operations. Content scripts may not. */
export function isTrustedSender(
  sender: Browser.runtime.MessageSender,
): boolean {
  return (
    sender.id === browser.runtime.id &&
    typeof sender.url === "string" &&
    sender.url.startsWith(browser.runtime.getURL("/"))
  );
}

/** Check a UI request, run its handler, and build the reply. */
export function createRouter({
  handlers,
  beforeHandle,
  afterChange,
}: RouterOptions) {
  return async function route(
    request: UiRequest,
    sender: Browser.runtime.MessageSender,
  ): Promise<UiResponse> {
    try {
      if (!isTrustedSender(sender))
        throw new WalletError(
          "forbidden",
          "Only wallet pages can use this operation",
        );
      if (!Object.hasOwn(operations, request.op))
        throw new WalletError("unknownOperation", "Unknown wallet operation");
      const op = request.op;
      const parsed = v.safeParse(operations[op], request.input);
      if (!parsed.success)
        throw new WalletError("invalidInput", "Invalid input");
      try {
        if (!PASSIVE_OPERATIONS.has(op)) await beforeHandle?.();
      } catch (error) {
        // Recording activity is best effort. It must never block an
        // operation, for example a lock.
        console.warn("Wallet activity update failed", error);
      }
      const handler = handlers[op] as (input: unknown) => Promise<unknown>;
      const value = await handler(parsed.output);
      if (!READ_OPERATIONS.has(op)) afterChange?.();
      return { ok: true, value };
    } catch (error) {
      if (!(error instanceof WalletError))
        console.error("Wallet operation failed", error);
      return { ok: false, error: serializeError(error) };
    }
  };
}
