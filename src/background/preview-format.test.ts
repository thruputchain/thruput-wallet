import { signedToken, toBase58 } from "@thruputchain/client";
import {
  ContractTypeDefKind,
  ContractTypeKind,
  ContractUnionCaseKind,
  type ContractSpec,
  type ContractType,
  type ContractTypeDef,
} from "@thruputchain/client/contract";
import { describe, expect, it } from "vitest";
import {
  createLimits,
  definitionsOf,
  formatValue,
  NAME_CHARS,
} from "./preview-format";

// Hand-built specs, in the shapes the client's decoder reads. Spec strings
// are branded; these are plain test values.
const id = (declared: string) =>
  ({
    crate_name: "test",
    major: "0.1",
    module_path: "test",
    declared,
  }) as never;
const param = (name: string): ContractType =>
  ({ v: ContractTypeKind.TypeParam, type_param: name }) as never;
const named = (name: string, args: ContractType[] = []): ContractType => ({
  v: ContractTypeKind.Named,
  named: { name: id(name), args },
});
const kind = (v: ContractTypeKind) => ({ v }) as ContractType;
const token = (payload: ContractType): ContractType => ({
  v: ContractTypeKind.SignedToken,
  signed_token_payload: payload,
});
const struct = (
  name: string,
  typeParams: string[],
  fields: [string, ContractType][],
): ContractTypeDef =>
  ({
    v: ContractTypeDefKind.TypeDefStruct,
    struct_def: {
      name: id(name),
      type_params: typeParams,
      fields: fields.map(([field, ty]) => ({ name: field, ty })),
    },
  }) as never;

const POINT = struct("Point", [], [["x", kind(ContractTypeKind.U32)]]);

function format(
  value: unknown,
  type: ContractType,
  typeDefs: ContractTypeDef[],
  limits = createLimits(),
) {
  const text = formatValue(value, type, {
    limits,
    definitions: definitionsOf({ type_defs: typeDefs } as ContractSpec),
    label: () => undefined,
    address: toBase58,
  });
  return { text, truncated: limits.truncated };
}

it("shows a long string in full within the preview budget", () => {
  const value = "x".repeat(5_000);
  expect(
    format(
      value,
      { v: ContractTypeKind.String, max_len: BigInt(value.length) },
      [],
    ),
  ).toEqual({
    text: `"${value}"`,
    truncated: false,
  });
});

describe("formatValue with generic types", () => {
  it("reads a generic union's cases with its type arguments", () => {
    const either: ContractTypeDef = {
      v: ContractTypeDefKind.TypeDefUnion,
      union_def: {
        name: id("Either"),
        type_params: ["L", "R"] as never,
        cases: [
          ["Left", "L"],
          ["Right", "R"],
        ].map(([name, ty], index) => ({
          name,
          discriminant: BigInt(index),
          case_type: {
            v: ContractUnionCaseKind.UnionCaseTuple,
            tuple: [param(ty!)],
          },
        })) as never,
      },
    };
    expect(
      format(
        { case: "Right", value: [{ x: 1 }] },
        named("Either", [kind(ContractTypeKind.U8), named("Point")]),
        [either, POINT],
      ).text,
    ).toBe("Right({ x: 1 })");
  });

  it("passes an outer type argument on, into encoded values and tokens", () => {
    const op = struct(
      "Op",
      ["T"],
      [
        ["body", { v: ContractTypeKind.Encoded, encoded_inner: param("T") }],
        ["tok", token(param("T"))],
      ],
    );
    const wrap = struct("Wrap", ["U"], [["op", named("Op", [param("U")])]]);
    expect(
      format(
        { op: { body: { x: 1 }, tok: signedToken() } },
        named("Wrap", [named("Point")]),
        [op, wrap, POINT],
      ).text,
    ).toBe("{ op: { body: { x: 1 }, tok: auth token (Point) } }");
  });

  it("reads vectors, options and tuples of a type parameter", () => {
    const holder = struct(
      "Holder",
      ["T"],
      [
        [
          "v",
          {
            v: ContractTypeKind.Vector,
            vector: {
              element: { v: ContractTypeKind.Option, option_inner: param("T") },
              max_len: 4,
            },
          } as never,
        ],
        [
          "tt",
          {
            v: ContractTypeKind.Tuple,
            tuple: [param("T"), kind(ContractTypeKind.U8)],
          },
        ],
      ],
    );
    expect(
      format(
        { v: [null, { x: 2 }], tt: [{ x: 3 }, 4] },
        named("Holder", [named("Point")]),
        [holder, POINT],
      ).text,
    ).toBe("{ v: [None, { x: 2 }], tt: [{ x: 3 }, 4] }");
  });

  it("shows an encoded value of a type it does not know as bytes", () => {
    expect(
      format(
        new Uint8Array([1, 2]),
        {
          v: ContractTypeKind.Encoded,
          encoded_inner: kind(ContractTypeKind.Opaque),
        },
        [],
      ).text,
    ).toBe("0x0102");
  });
});

describe("formatValue for auth tokens", () => {
  it.each([
    [kind(ContractTypeKind.U64), "auth token (u64)"],
    [kind(ContractTypeKind.Opaque), "auth token (unknown type)"],
    [
      {
        v: ContractTypeKind.Vector,
        vector: { element: named("Point"), max_len: 2 },
      },
      "auth token (Vec<Point>)",
    ],
    [
      {
        v: ContractTypeKind.AnyOf,
        any_of: [named("Point"), kind(ContractTypeKind.Address)],
      },
      "auth token (Point or address)",
    ],
  ] as [ContractType, string][])(
    "names the payload type: %#",
    (payload, text) => {
      expect(format(signedToken(), token(payload), [POINT]).text).toBe(text);
    },
  );

  it("records a cut when a payload type's name is too long to show", () => {
    const long = "P".repeat(80);
    const { text, truncated } = format(signedToken(), token(named(long)), [
      struct(long, [], []),
    ]);
    expect(text).toBe(`auth token (${"P".repeat(64)})`);
    expect(truncated).toBe(true);
  });

  it("records a cut when a payload type nests too deeply to show", () => {
    let payload = named("Point");
    for (let i = 0; i < 20; i++)
      payload = { v: ContractTypeKind.Option, option_inner: payload };
    const { text, truncated } = format(signedToken(), token(payload), [POINT]);
    expect(text).toContain("…");
    expect(truncated).toBe(true);
  });
});

describe("formatValue on a crafted spec", () => {
  it("stops a type name that grows exponentially at the budget", () => {
    // Each level passes its parameter 40 times to the next: the full name
    // would be 40^6 parts long.
    const wide = (inner: ContractType) =>
      named("Big", Array<ContractType>(40).fill(inner));
    const levels = Array.from({ length: 6 }, (_, k) =>
      struct(
        `L${k}`,
        ["T"],
        [
          k < 5
            ? ["next", named(`L${k + 1}`, [wide(param("T"))])]
            : ["tok", token(wide(param("T")))],
        ],
      ),
    );
    const big = struct(
      "Big",
      Array.from({ length: 40 }, (_, i) => `A${i}`),
      [],
    );
    let value: unknown = { tok: signedToken() };
    for (let k = 0; k < 5; k++) value = { next: value };
    const { text, truncated } = format(
      value,
      named("L0", [kind(ContractTypeKind.U8)]),
      [...levels, big],
      createLimits(10_000),
    );
    expect(text.length).toBeLessThanOrEqual(10_001);
    expect(truncated).toBe(true);
  });

  it("does not pay for every type parameter of each value", () => {
    const params = Array.from({ length: 20_000 }, (_, i) => `T${i}`);
    const many = struct("Many", params, []);
    const type: ContractType = {
      v: ContractTypeKind.Vector,
      vector: {
        element: named(
          "Many",
          Array<ContractType>(20_000).fill(kind(ContractTypeKind.U8)),
        ),
        max_len: 30_000,
      },
    } as never;
    const started = performance.now();
    format(Array<object>(30_000).fill({}), type, [many]);
    // Binding 20,000 parameters for each of 30,000 values took tens of seconds.
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("formatValue on a definition that could hide a value", () => {
  const union = (
    name: string,
    cases: [string, ContractType[] | null][],
  ): ContractTypeDef =>
    ({
      v: ContractTypeDefKind.TypeDefUnion,
      union_def: {
        name: id(name),
        type_params: [],
        cases: cases.map(([caseName, tuple], index) => ({
          name: caseName,
          discriminant: BigInt(index),
          case_type: tuple
            ? { v: ContractUnionCaseKind.UnionCaseTuple, tuple }
            : { v: ContractUnionCaseKind.UnionCaseVoid },
        })),
      },
    }) as never;

  it("records a cut for a struct that repeats a field name", () => {
    // The decoder keeps one "to": the preview would show it twice.
    const request = struct(
      "Req",
      [],
      [
        ["to", kind(ContractTypeKind.Address)],
        ["to", kind(ContractTypeKind.Address)],
      ],
    );
    const { truncated } = format({ to: new Uint8Array(32) }, named("Req"), [
      request,
    ]);
    expect(truncated).toBe(true);
  });

  it("records a cut for a union that repeats a case name", () => {
    const ping = union("Ping", [
      ["Ping", null],
      ["Ping", [kind(ContractTypeKind.U64)]],
    ]);
    const { truncated } = format({ case: "Ping", value: [5n] }, named("Ping"), [
      ping,
    ]);
    expect(truncated).toBe(true);
  });

  it("records a cut for a value under a case that holds none", () => {
    const ping = union("Ping", [["Ping", null]]);
    const { truncated } = format({ case: "Ping", value: [5n] }, named("Ping"), [
      ping,
    ]);
    expect(truncated).toBe(true);
  });

  it("does not cut a union whose case and value match", () => {
    const ping = union("Ping", [
      ["Ping", null],
      ["Pong", [kind(ContractTypeKind.U64)]],
    ]);
    expect(format({ case: "Ping" }, named("Ping"), [ping])).toEqual({
      text: "Ping",
      truncated: false,
    });
    expect(
      format({ case: "Pong", value: [5n] }, named("Ping"), [ping]),
    ).toEqual({ text: "Pong(5)", truncated: false });
  });
});

describe("formatValue for enums", () => {
  const enumDef = (variants: [string, bigint][]): ContractTypeDef =>
    ({
      v: ContractTypeDefKind.TypeDefEnum,
      enum_def: {
        name: id("Choice"),
        variants: variants.map(([name, value]) => ({ name, value })),
      },
    }) as never;
  const vote = struct("Vote", [], [["choice", named("Choice")]]);

  it("shows an enum value as its case name", () => {
    const choice = enumDef([
      ["Deny", 0n],
      ["Allow", 1n],
    ]);
    expect(format({ choice: 1n }, named("Vote"), [vote, choice])).toEqual({
      text: "{ choice: Allow }",
      truncated: false,
    });
  });

  it("records a cut for a value that the enum does not declare", () => {
    const choice = enumDef([["Deny", 0n]]);
    expect(format({ choice: 7n }, named("Vote"), [vote, choice])).toEqual({
      text: "{ choice: 7 }",
      truncated: true,
    });
  });

  it("records a cut for an enum that repeats a case name or value", () => {
    for (const variants of [
      [
        ["Allow", 0n],
        ["Allow", 1n],
      ],
      [
        ["Deny", 1n],
        ["Allow", 1n],
      ],
    ] as [string, bigint][][]) {
      const { truncated } = format({ choice: 1n }, named("Vote"), [
        vote,
        enumDef(variants),
      ]);
      expect(truncated).toBe(true);
    }
  });

  it(`shows a case name of ${NAME_CHARS} characters and cuts a longer one`, () => {
    for (const length of [NAME_CHARS, NAME_CHARS + 1]) {
      const name = "A".repeat(length);
      const result = format({ choice: 1n }, named("Vote"), [
        vote,
        enumDef([[name, 1n]]),
      ]);
      expect(result).toEqual({
        text: `{ choice: ${name.slice(0, NAME_CHARS)} }`,
        truncated: length > NAME_CHARS,
      });
    }
  });
});
