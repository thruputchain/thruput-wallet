import { readFileSync } from "node:fs";
import {
  addressFromBase58,
  buildNamedCodecs,
  ContractTypeKind,
  createContractCodecContext,
  defineContractMethod,
  deriveEntrypointID,
  prepareContractDeployment,
  readContractArtifactSpec,
  resolveCodec,
  type ContractAddress,
  type ContractSpec,
} from "@thruputchain/client";
import {
  ERC20PermitSpec,
  thruput_erc20_permit_if,
} from "@thruputchain/client/contracts";
import {
  authTokenPayload,
  codec,
  NATIVE_TOKEN_ADDRESS,
  serialize,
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

/**
 * The permit wallet fixture, a `SignedOp` wallet, ready to deploy from
 * `deployer`, with its spec.
 */
export function permitWallet(deployer: ContractAddress) {
  const deployment = prepareContractDeployment({
    contract: readFileSync(
      new URL("./fixtures/permit_wallet.rv32a", import.meta.url),
    ),
    deployer,
  });
  const result = readContractArtifactSpec(
    serialize(deployment.contract, codec.Contract),
    deployment.contractHash,
  );
  if (result.kind !== "spec") throw new Error("The fixture has no spec");
  return { deployment, spec: result.spec };
}

/** A method of a spec, as a call descriptor. */
export function specMethod(
  spec: ContractSpec,
  interfaceName: string,
  name: string,
) {
  const iface = spec.interfaces.find((entry) => entry.name === interfaceName);
  const method = iface?.methods.find((entry) => entry.name === name);
  if (!iface || !method) throw new Error(`No ${interfaceName}.${name}`);
  return defineContractMethod({
    entrypoint: deriveEntrypointID(iface.name, iface.vers, name),
    args: method.args.map((arg) => ({
      abiName: arg.name,
      publicName: arg.name,
      type: arg.ty,
    })),
    returnType: method.return_type,
    throws: [],
    codecs: createContractCodecContext(spec.type_defs),
  });
}
