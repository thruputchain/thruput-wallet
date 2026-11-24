import * as v from "valibot";
import type { SerializedError } from "./errors";

/** Auto-lock choices offered in settings, in minutes. */
export const AUTO_LOCK_MINUTES = [5, 15, 60, 240] as const;
export type AutoLockMinutes = (typeof AUTO_LOCK_MINUTES)[number];

/** What a UI page needs to know about the wallet to choose a screen. */
export interface WalletState {
  locked: boolean;
  autoLockMinutes: AutoLockMinutes;
}

/** The result of each operation. */
export interface OperationOutputs {
  getState: WalletState;
  lock: WalletState;
  setAutoLock: WalletState;
}

/**
 * Every operation that UI pages can ask the background to do, with the schema
 * that the background uses to check its input at run time. Each key must have
 * an entry in {@link OperationOutputs}, and each output must have a key here.
 */
export const operations = {
  getState: v.undefined(),
  lock: v.undefined(),
  setAutoLock: v.strictObject({
    minutes: v.picklist(AUTO_LOCK_MINUTES),
  }),
} satisfies Record<keyof OperationOutputs, v.GenericSchema>;

export type Operation = keyof typeof operations;

/** The input that a UI page sends for an operation. */
export type OperationInput<O extends Operation> = v.InferInput<
  (typeof operations)[O]
>;

/** The input that a handler receives after the background checks it. */
export type CheckedInput<O extends Operation> = v.InferOutput<
  (typeof operations)[O]
>;

const REQUEST_TYPE = "thruput-wallet/request";

export interface UiRequest<O extends Operation = Operation> {
  type: typeof REQUEST_TYPE;
  op: O;
  input: OperationInput<O>;
}

export type UiResponse<T = unknown> =
  { ok: true; value: T } | { ok: false; error: SerializedError };

export function createUiRequest<O extends Operation>(
  op: O,
  input: OperationInput<O>,
): UiRequest<O> {
  return { type: REQUEST_TYPE, op, input };
}

/** Whether a runtime message is a wallet UI request. It does not check the input. */
export function isUiRequest(message: unknown): message is UiRequest {
  return (
    typeof message === "object" &&
    message !== null &&
    (message as { type?: unknown }).type === REQUEST_TYPE
  );
}
