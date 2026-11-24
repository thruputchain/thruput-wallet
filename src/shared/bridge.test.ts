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
