import { XdrReader } from "@thruputchain/protocol";

/** The protocol's limits on an auth token (`hogd/protocol/auth_token.x`). */
export const MAX_PAYLOAD_BYTES = 256;
const MAX_CHILD_NODES = 4;
/**
 * The protocol's default depth is 4, but a network can raise it
 * (`max_auth_token_depth`). This is only a safety cap for decoding.
 */
const MAX_DEPTH = 16;

/**
 * One node of an auth token: the contract that may consume it, its payload,
 * and the child nodes that the consumer gets when it consumes it.
 */
export interface AuthTokenNode {
  consumer: Uint8Array;
  payload: Uint8Array;
  children: AuthTokenNode[];
}

/**
 * Decode an XDR `AuthTokenNode`, as `DefaultWallet.execute` takes it in
 * `mints`. Throws on malformed or trailing bytes. The protocol package has
 * no codec for it yet (GH-758).
 *
 * ```text
 * struct AuthTokenNode {
 *   ContractAddress consumer_address;
 *   opaque payload<256>;
 *   AuthTokenNode child_nodes<4>;
 * };
 * ```
 */
export function decodeAuthTokenNode(bytes: Uint8Array): AuthTokenNode {
  const reader = new XdrReader(bytes);
  const node = readNode(reader, 1);
  if (reader.remaining !== 0)
    throw new Error("Trailing bytes after the auth token");
  return node;
}

function readNode(reader: XdrReader, depth: number): AuthTokenNode {
  if (depth > MAX_DEPTH) throw new Error("The auth token nests too deeply");
  const consumer = reader.readFixedOpaque(32);
  const payload = reader.readVarOpaque(MAX_PAYLOAD_BYTES);
  const count = Number(reader.readUint32());
  if (count > MAX_CHILD_NODES)
    throw new Error("The auth token has too many child nodes");
  const children = Array.from({ length: count }, () =>
    readNode(reader, depth + 1),
  );
  return { consumer, payload, children };
}
