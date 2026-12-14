import { readFileSync } from "node:fs";
import {
  createContractCodecContext,
  defineContractMethod,
  deriveEntrypointID,
  prepareContractDeployment,
  readContractArtifactSpec,
  type ContractAddress,
  type ContractSpec,
} from "@thruputchain/client";
import { codec, serialize } from "@thruputchain/protocol";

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
