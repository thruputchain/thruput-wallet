import {
  addressFromBase58,
  buildNamedCodecs,
  ContractTypeKind,
  resolveCodec,
} from "@thruputchain/client";
import {
  ERC20PermitSpec,
  thruput_erc20_permit_if,
} from "@thruputchain/client/contracts";
import {
  authTokenPayload,
  NATIVE_TOKEN_ADDRESS,
  serializeCxs,
  type AuthTokenNode,
} from "@thruputchain/protocol";

/**
 * A grant that lets the account spend `amount` of its own native tokens with
 * `transferFromSigned`. The payload is the spec's `PermitGrant`, encoded as
 * the token contract reads it.
 */
export function nativePermit(address: string, amount: bigint): AuthTokenNode {
  const method = ERC20PermitSpec.interfaces
    .flatMap((iface) => iface.methods)
    .find((entry) => entry.name === "transfer_from_signed");
  const grant = method?.args.find((arg) => arg.name === "grant")?.ty;
  if (grant?.v !== ContractTypeKind.SignedToken)
    throw new Error("ERC20Permit has no grant argument");
  const payloadType = grant.signed_token_payload;
  if (payloadType.v === ContractTypeKind.Opaque)
    throw new Error("The grant has no payload type");
  const grantPayload: thruput_erc20_permit_if.v0_1.PermitGrant = {
    spender: addressFromBase58(address),
    amount,
  };
  const payload = serializeCxs(
    grantPayload,
    resolveCodec(payloadType, buildNamedCodecs(ERC20PermitSpec.type_defs)),
  );
  return {
    consumer_address: NATIVE_TOKEN_ADDRESS,
    payload: authTokenPayload(payload),
    child_nodes: [],
  };
}
