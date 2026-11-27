import { describe, expect, it } from "vitest";
import { decodeAuthTokenNode, type AuthTokenNode } from "./auth-tokens";
import { encodeAuthTokenNode } from "./fixtures/auth-token";

const leaf = (fill: number, payload = [fill]): AuthTokenNode => ({
  consumer: new Uint8Array(32).fill(fill),
  payload: new Uint8Array(payload),
  children: [],
});

/** A chain of nodes, `depth` levels deep. */
const chain = (depth: number): AuthTokenNode =>
  Array.from({ length: depth - 1 }, (_, i) => i + 2).reduce<AuthTokenNode>(
    (child, i) => ({ ...leaf(i), children: [child] }),
    leaf(1),
  );

describe("decodeAuthTokenNode", () => {
  it("accepts the protocol's limits, and the deeper trees a network can allow", () => {
    const full = {
      ...leaf(1, Array(256).fill(7)),
      children: [2, 3, 4, 5].map((i) => leaf(i)),
    };
    expect(decodeAuthTokenNode(encodeAuthTokenNode(full))).toEqual(full);
    expect(decodeAuthTokenNode(encodeAuthTokenNode(chain(4)))).toEqual(
      chain(4),
    );
    expect(decodeAuthTokenNode(encodeAuthTokenNode(chain(16)))).toEqual(
      chain(16),
    );
  });

  it("reads a node and its children", () => {
    const node = { ...leaf(1, [1, 2, 3]), children: [leaf(2), leaf(3)] };
    expect(decodeAuthTokenNode(encodeAuthTokenNode(node))).toEqual(node);
  });

  it("reads the wire layout: address, padded opaque, child count", () => {
    const bytes = new Uint8Array([
      ...new Uint8Array(32).fill(9),
      0,
      0,
      0,
      1,
      7,
      0,
      0,
      0, // payload length 1, the byte, padding
      0,
      0,
      0,
      0, // no children
    ]);
    expect(decodeAuthTokenNode(bytes)).toEqual(leaf(9, [7]));
  });

  it.each([
    [
      "trailing bytes",
      new Uint8Array([...encodeAuthTokenNode(leaf(1)), 0, 0, 0, 0]),
    ],
    ["a short input", encodeAuthTokenNode(leaf(1)).slice(0, 20)],
    [
      "too many children",
      encodeAuthTokenNode({
        ...leaf(1),
        children: [1, 2, 3, 4, 5].map((i) => leaf(i)),
      }),
    ],
    ["too deep nesting", encodeAuthTokenNode(chain(17))],
    [
      "non-zero padding",
      new Uint8Array([
        ...new Uint8Array(32),
        0,
        0,
        0,
        1,
        7,
        0,
        0,
        1, // payload of 1 byte, padding not zero
        0,
        0,
        0,
        0,
      ]),
    ],
    [
      "a huge child count",
      new Uint8Array([...new Uint8Array(32), 0, 0, 0, 0, 255, 255, 255, 255]),
    ],
    [
      "a payload over 256 bytes",
      encodeAuthTokenNode(leaf(1, Array(257).fill(0))),
    ],
  ])("refuses %s", (_, bytes) => {
    expect(() => decodeAuthTokenNode(bytes)).toThrow();
  });
});
