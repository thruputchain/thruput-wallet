import {
  NativeRpcErrorCode,
  sha256Hash,
  ThruputError,
  type NativeRpcErrorContext,
  type TransactionFacts,
} from "@thruputchain/client";

/**
 * SDK errors with the shapes that the SDK gives them, for tests. Their
 * contexts are checked against the SDK's types, so a change in the SDK shows
 * here as a type error.
 */

/** The node refused a transaction at `sendTransaction`. */
export function nodeRejected(
  message = "transaction rejected",
  transaction?: TransactionFacts,
) {
  const code = NativeRpcErrorCode.TransactionRejected;
  const data = { kind: "transactionRejected", admission: "rejected" } as const;
  return new ThruputError("nativeRpcError", message, {
    context: {
      code,
      rpcMessage: message,
      method: "sendTransaction",
      kind: data.kind,
      data,
      raw: { code, message, data },
    } satisfies NativeRpcErrorContext,
    ...(transaction && { transaction }),
  });
}

/** The node no longer keeps history from before `oldestIndexedBlockHeight`. */
export function historyUnavailable(
  method: string,
  oldestIndexedBlockHeight: bigint,
) {
  const code = NativeRpcErrorCode.HistoryUnavailable;
  const message = "history unavailable";
  const data = {
    kind: "historyUnavailable",
    oldestIndexedBlockHeight,
  } as const;
  return new ThruputError("nativeRpcError", message, {
    context: {
      code,
      rpcMessage: message,
      method,
      kind: data.kind,
      data,
      raw: { code, message, data },
    } satisfies NativeRpcErrorContext,
  });
}

/** A send that the client never dispatched: the bytes did not leave. */
export function notDispatched(hash: Uint8Array) {
  return new ThruputError("transactionNotSubmitted", "not sent", {
    transaction: {
      hash: sha256Hash(hash),
      outcome: "notSubmitted",
      reason: "notDispatched",
    },
  });
}
