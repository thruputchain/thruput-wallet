import { parseProviderRequest } from "@thruputchain/client/provider";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MAX_REQUEST_CHARS, PAGE_CHANNEL, readPageRequest } from "./bridge";

const id = "8f14e45f-ceea-467a-a8a3-6ddc3c8a1b0e";

describe("readPageRequest", () => {
  it("ignores messages that are not wallet requests", () => {
    expect(readPageRequest(null)).toBeNull();
    expect(readPageRequest({ channel: "other", id })).toBeNull();
    expect(
      readPageRequest({ channel: PAGE_CHANNEL, id: "not-a-uuid" }),
    ).toBeNull();
  });

  it("passes a valid request", () => {
    expect(
      readPageRequest({
        channel: PAGE_CHANNEL,
        id,
        request: { method: "getSession" },
      }),
    ).toEqual({ id, request: { method: "getSession" } });
  });

  it.each([
    [{ method: "nope" }, 4200],
    [{ method: "getSession", params: 1 }, -32602],
    [undefined, -32602],
    [{ method: "getSession", pad: "x".repeat(MAX_REQUEST_CHARS) }, -32602],
  ])("answers %j with error %i", (request, code) => {
    expect(
      readPageRequest({ channel: PAGE_CHANNEL, id, request }),
    ).toMatchObject({
      id,
      error: { code },
    });
  });
});

describe("readPageRequest, on any page message", () => {
  const request = fc.oneof(
    fc.anything(),
    fc.record(
      {
        method: fc.constantFrom(
          "getSession",
          "connect",
          "disconnect",
          "signTransaction",
          "submitTransaction",
          "__proto__",
          "constructor",
        ),
        params: fc.anything(),
      },
      { requiredKeys: ["method"] },
    ),
  );
  const message = fc.oneof(
    fc.anything(),
    fc.record({
      channel: fc.oneof(fc.constant(PAGE_CHANNEL), fc.string()),
      id: fc.oneof(fc.uuid(), fc.string()),
      request,
    }),
  );

  it("never throws, and answers only wallet requests", () => {
    fc.assert(
      fc.property(message, (data) => {
        const result = readPageRequest(data);
        const wallet =
          typeof data === "object" &&
          data !== null &&
          (data as { channel?: unknown }).channel === PAGE_CHANNEL &&
          /^[0-9a-f-]{36}$/.test(String((data as { id?: unknown }).id));
        expect(result === null).toBe(!wallet);
        if (result && "error" in result) {
          expect(typeof result.error.code).toBe("number");
          expect(typeof result.error.message).toBe("string");
        }
      }),
      { numRuns: 2_000 },
    );
  });

  it("passes only requests that the SDK parser accepts again", () => {
    fc.assert(
      fc.property(fc.uuid(), request, (id, value) => {
        const result = readPageRequest({
          channel: PAGE_CHANNEL,
          id,
          request: value,
        });
        if (result && "request" in result)
          expect(parseProviderRequest(result.request)).toEqual(result.request);
      }),
      { numRuns: 2_000 },
    );
  });
});
