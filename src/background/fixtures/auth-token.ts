import {
  authTokenPayload,
  codec,
  contractAddress,
  XdrWriter,
  type AuthTokenNode,
} from "@thruputchain/protocol";

/** An auth token node in short form, for tests. */
export interface Grant {
  consumer: Uint8Array;
  payload: Uint8Array;
  children: Grant[];
}

/** Encode an auth token node with the protocol's codec, for tests. */
export function encodeAuthTokenNode(grant: Grant): Uint8Array {
  const toNode = ({ consumer, payload, children }: Grant): AuthTokenNode => ({
    consumer_address: contractAddress(consumer),
    payload: authTokenPayload(payload),
    child_nodes: children.map(toNode) as AuthTokenNode["child_nodes"],
  });
  const writer = new XdrWriter();
  codec.AuthTokenNode.encode(writer, toNode(grant));
  return writer.finish();
}
