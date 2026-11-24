/** Stable error codes that cross the boundary between the background and UI pages. */
export type WalletErrorCode =
  | "locked"
  | "stale"
  | "invalidInput"
  | "forbidden"
  | "unknownOperation"
  | "unavailable"
  | "networkChanged"
  | "wrongPassword"
  | "internal";

/** An expected wallet failure. Its code and message are safe to show in the UI. */
export class WalletError extends Error {
  override readonly name = "WalletError";

  constructor(
    readonly code: WalletErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** The plain form of a {@link WalletError}, which can pass through extension messaging. */
export interface SerializedError {
  code: WalletErrorCode;
  message: string;
}

/**
 * Convert any thrown value for a reply. Unexpected errors become `internal`
 * with a generic message, so that internal details stay in the background.
 */
export function serializeError(error: unknown): SerializedError {
  if (error instanceof WalletError)
    return { code: error.code, message: error.message };
  return { code: "internal", message: "Something went wrong in the wallet" };
}

export function deserializeError(error: SerializedError): WalletError {
  return new WalletError(error.code, error.message);
}
