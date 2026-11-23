import { browser } from "wxt/browser";
import { deserializeError, WalletError } from "./errors";
import {
  createUiRequest,
  type Operation,
  type OperationInput,
  type OperationOutputs,
  type UiResponse,
} from "./messages";

type InputArgs<O extends Operation> =
  OperationInput<O> extends undefined ? [] : [input: OperationInput<O>];

/**
 * Ask the background to do an operation. UI pages use only this function to
 * talk to the background. It rejects with a {@link WalletError}.
 */
export async function callWallet<O extends Operation>(
  op: O,
  ...args: InputArgs<O>
): Promise<OperationOutputs[O]> {
  const input = args[0] as OperationInput<O>;
  const response = (await browser.runtime.sendMessage(
    createUiRequest(op, input),
  )) as UiResponse<OperationOutputs[O]> | undefined;
  if (!response)
    throw new WalletError(
      "unavailable",
      "The wallet background did not answer",
    );
  if (!response.ok) throw deserializeError(response.error);
  return response.value;
}
