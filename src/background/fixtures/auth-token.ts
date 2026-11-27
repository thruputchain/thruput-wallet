import { XdrWriter } from "@thruputchain/protocol";
import type { AuthTokenNode } from "../auth-tokens";

/** Encode an auth token node as the protocol does, for tests. */
export function encodeAuthTokenNode(node: AuthTokenNode): Uint8Array {
  const writer = new XdrWriter();
  const write = ({ consumer, payload, children }: AuthTokenNode) => {
    writer.writeFixedOpaque(consumer, 32);
    writer.writeVarOpaque(payload, 1024);
    writer.writeUint32(BigInt(children.length));
    children.forEach(write);
  };
  write(node);
  return writer.finish();
}
