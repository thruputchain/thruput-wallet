import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";
import {
  APPROVAL_TIMEOUT_MS,
  createApprovals,
  MAX_APPROVALS,
  REJECTION_COOLDOWN_MS,
} from "./approvals";

const request = (origin = "https://app.example", documentId = "doc-1") => ({
  origin,
  documentId,
  networkId: "futurenet",
});

let nextWindow = 1;
const openWindow = vi.fn(async (_url: string) => nextWindow++);
const closeWindow = vi.fn(async () => {});

beforeEach(() => {
  fakeBrowser.reset();
  openWindow.mockClear();
  closeWindow.mockClear();
});
afterEach(() => vi.useRealTimers());

let time = 0;
function setup() {
  time = 1_000_000;
  return createApprovals({ openWindow, closeWindow, now: () => time });
}

/** The approval ID from the URL of the last window opened. */
const lastId = () =>
  new URL(openWindow.mock.calls.at(-1)![0]).searchParams.get("id")!;

describe("approvals", () => {
  it("opens a window whose URL carries only the approval ID", async () => {
    const approvals = setup();
    void approvals.requestConnect(request());
    await vi.waitFor(() => expect(openWindow).toHaveBeenCalledOnce());
    const url = new URL(openWindow.mock.calls[0]![0]);
    expect([...url.searchParams.keys()]).toEqual(["id"]);
    expect(approvals.view(lastId())).toMatchObject({
      kind: "connect",
      origin: "https://app.example",
    });
  });

  it("resolves with the chosen accounts, and closes the window", async () => {
    const approvals = setup();
    const decision = approvals.requestConnect(request());
    await vi.waitFor(() => expect(openWindow).toHaveBeenCalled());
    const windowId = await openWindow.mock.results.at(-1)!.value;
    approvals.approve(lastId(), ["a", "b"]);
    await expect(decision).resolves.toEqual(["a", "b"]);
    expect(closeWindow).toHaveBeenCalledWith(windowId);
    expect(() => approvals.view(lastId())).toThrow();
  });

  it.each([
    [
      "the user rejects",
      (a: ReturnType<typeof setup>, id: string) => a.reject(id),
    ],
    [
      "the page goes away",
      (a: ReturnType<typeof setup>) => a.endDocument("doc-1"),
    ],
    [
      "the wallet ends all requests",
      (a: ReturnType<typeof setup>) => a.endAll("locked"),
    ],
  ])("rejects with 4001 when %s", async (_name, end) => {
    const approvals = setup();
    const decision = approvals.requestConnect(request());
    await vi.waitFor(() => expect(openWindow).toHaveBeenCalled());
    end(approvals, lastId());
    await expect(decision).rejects.toMatchObject({ code: 4001 });
  });

  it("rejects when the user closes the window", async () => {
    const approvals = setup();
    const decision = approvals.requestConnect(request());
    await vi.waitFor(() => expect(openWindow).toHaveBeenCalled());
    const windowId = await openWindow.mock.results.at(-1)!.value;
    await fakeBrowser.windows.onRemoved.trigger(windowId);
    await expect(decision).rejects.toMatchObject({ code: 4001 });
  });

  it("rejects when the window closes before the wallet knows its ID", async () => {
    const approvals = setup();
    openWindow.mockImplementationOnce(async () => {
      const windowId = nextWindow++;
      await fakeBrowser.windows.onRemoved.trigger(windowId);
      return windowId;
    });
    await expect(approvals.requestConnect(request())).rejects.toMatchObject({
      code: 4001,
    });
  });

  it("rejects after the timeout", async () => {
    vi.useFakeTimers();
    const approvals = setup();
    const decision = approvals.requestConnect(request());
    const settled = expect(decision).rejects.toMatchObject({ code: 4001 });
    await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS);
    await settled;
  });

  it("allows one waiting request per site, and a few in total", async () => {
    const approvals = setup();
    void approvals.requestConnect(request()).catch(() => {});
    await expect(approvals.requestConnect(request())).rejects.toMatchObject({
      code: -32002,
    });
    for (let i = 1; i < MAX_APPROVALS; i++)
      void approvals
        .requestConnect(request(`https://app${i}.example`))
        .catch(() => {});
    await expect(
      approvals.requestConnect(request("https://more.example")),
    ).rejects.toMatchObject({ code: -32002 });
  });

  it("rejects when the window cannot open", async () => {
    openWindow.mockRejectedValueOnce(new Error("no windows"));
    const approvals = setup();
    await expect(approvals.requestConnect(request())).rejects.toMatchObject({
      code: 4001,
    });
  });

  it("stops a site from reopening the window after two rejections", async () => {
    const approvals = setup();
    for (let i = 0; i < 2; i++) {
      const decision = approvals.requestConnect(request());
      await vi.waitFor(() => expect(openWindow).toHaveBeenCalledTimes(i + 1));
      approvals.reject(lastId());
      await expect(decision).rejects.toMatchObject({ code: 4001 });
    }
    await expect(approvals.requestConnect(request())).rejects.toMatchObject({
      code: 4001,
    });
    expect(openWindow).toHaveBeenCalledTimes(2);

    time += REJECTION_COOLDOWN_MS;
    void approvals.requestConnect(request()).catch(() => {});
    await vi.waitFor(() => expect(openWindow).toHaveBeenCalledTimes(3));
  });

  it("closes a window that opens after its request ended", async () => {
    let open!: (id: number) => void;
    openWindow.mockImplementationOnce(
      () => new Promise<number>((resolve) => (open = resolve)),
    );
    const approvals = setup();
    const decision = approvals.requestConnect(request());
    approvals.endDocument("doc-1");
    open(42);
    await expect(decision).rejects.toMatchObject({ code: 4001 });
    await vi.waitFor(() => expect(closeWindow).toHaveBeenCalledWith(42));
  });

  it("counts timed-out requests toward the cooldown", async () => {
    vi.useFakeTimers();
    const approvals = setup();
    for (let i = 0; i < 2; i++) {
      const decision = approvals.requestConnect(request());
      const settled = expect(decision).rejects.toMatchObject({ code: 4001 });
      await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS);
      await settled;
    }
    await expect(approvals.requestConnect(request())).rejects.toMatchObject({
      code: 4001,
    });
  });

  it("shows a sign request, and resolves when the user approves", async () => {
    const approvals = setup();
    const transaction = {
      hash: "h",
      computeLimit: "1000",
      freeBalance: "5",
      expiryHeight: "9",
      blocksLeft: "5",
      preview: {
        action: "unknown" as const,
        calls: [],
        omitted: 0,
        deployment: null,
        attachedCode: [],
        grants: [],
        omittedGrants: 0,
        incompleteCalls: 0,
        truncated: false,
      },
    };
    const decision = approvals.requestSign({
      ...request(),
      account: "a",
      session: "session",
      transaction,
    });
    await vi.waitFor(() => expect(openWindow).toHaveBeenCalled());
    expect(approvals.view(lastId())).toEqual({
      id: lastId(),
      kind: "sign",
      origin: "https://app.example",
      networkId: "futurenet",
      account: "a",
      transaction,
    });
    approvals.approve(lastId(), []);
    await expect(decision).resolves.toBeUndefined();
  });

  it("ends only the requests that match", async () => {
    const approvals = setup();
    const kept = approvals.requestConnect(request("https://kept.example"));
    const ended = approvals.requestConnect(request("https://ended.example"));
    await vi.waitFor(() => expect(openWindow).toHaveBeenCalledTimes(2));
    approvals.endWhere(
      "changed",
      (view) => view.origin === "https://ended.example",
    );
    await expect(ended).rejects.toMatchObject({ code: 4001 });
    approvals.approve(
      new URL(openWindow.mock.calls[0]![0]).searchParams.get("id")!,
      ["x"],
    );
    await expect(kept).resolves.toEqual(["x"]);
  });
});
