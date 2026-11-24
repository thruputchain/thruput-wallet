import type { CoreThruputClient } from "@thruputchain/client";
import {
  parseWalletCapabilities,
  parseWalletSession,
} from "@thruputchain/client/provider";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Browser } from "wxt/browser";
import { fakeBrowser } from "wxt/testing/fake-browser";
import {
  PORT_NAME,
  type ChangeMessage,
  type PortReply,
  type PortRequest,
} from "@/shared/bridge";
import { createAccounts } from "./accounts";
import { createApprovals } from "./approvals";
import { createConnections } from "./connections";
import { createNetworks } from "./networks";
import { createProvider, trustedOrigin } from "./provider";
import { createSession } from "./session";
import { createSettings } from "./settings";
import { createStore } from "./store";

const PHRASE =
  "bench hurt jump file august wise shallow faculty impulse spring exact slush thunder author capable act festival slice deposit sauce coconut afford frown better";
const HASH = "DFizVugYrvktaiKivvCx2P1ApArLuyYmH6vN3HN7FcNT";
const ORIGIN = "https://app.example";

beforeEach(() => fakeBrowser.reset());

/** The background modules, with a fake RPC and a fake approval window. */
async function start() {
  const store = createStore();
  const settings = createSettings(store);
  const session = createSession({ store, settings });
  const accounts = createAccounts({ store, session, iterations: 1_000 });
  const networks = createNetworks({
    store,
    session,
    connect: async () => ({
      client: {} as CoreThruputClient,
      networkHash: HASH,
      readNetworkHash: async () => HASH,
    }),
  });
  const connections = createConnections({ store });
  const opened: string[] = [];
  const approvals = createApprovals({
    openWindow: async (url) => {
      opened.push(new URL(url).searchParams.get("id")!);
      return opened.length;
    },
    closeWindow: async () => {},
  });
  const events: string[] = [];
  const sendChange = vi.fn(async (_tabId: number, message: ChangeMessage) => {
    events.push(`change:${message.session.accounts.length}`);
    return true;
  });
  const provider = createProvider({
    store,
    session,
    accounts,
    networks,
    connections,
    approvals,
    sendChange,
    changeTimeoutMs: 50,
  });
  await store.load();
  await accounts.create(PHRASE, "correct horse");
  await accounts.addAccount();
  return {
    session,
    accounts,
    networks,
    connections,
    approvals,
    provider,
    opened,
    events,
    sendChange,
  };
}

type Setup = Awaited<ReturnType<typeof start>>;

/** A fake runtime port from a page's content script. */
function openPort(
  provider: Setup["provider"],
  events: string[],
  sender: Partial<Browser.runtime.MessageSender> = {},
  hello: { documentId?: string; restored?: boolean } = {},
) {
  const onMessage: ((message: PortRequest) => void)[] = [];
  const onDisconnect: (() => void)[] = [];
  const replies: PortReply[] = [];
  const port = {
    name: PORT_NAME,
    sender: {
      frameId: 0,
      url: `${ORIGIN}/page`,
      origin: ORIGIN,
      tab: { id: 7 },
      ...sender,
    },
    postMessage: (reply: PortReply) => {
      replies.push(reply);
      events.push(`reply:${reply.id.slice(0, 1)}`);
    },
    disconnect: vi.fn(),
    onMessage: {
      addListener: (fn: (m: PortRequest) => void) => onMessage.push(fn),
    },
    onDisconnect: { addListener: (fn: () => void) => onDisconnect.push(fn) },
  } as unknown as Browser.runtime.Port;
  provider.onConnect(port);
  const send = (message: PortRequest) => onMessage.forEach((fn) => fn(message));
  send({
    type: "hello",
    documentId: hello.documentId ?? crypto.randomUUID(),
    restored: hello.restored ?? false,
  });
  let counter = 0;
  return {
    port,
    close: () => onDisconnect.forEach((fn) => fn()),
    /** Send a request without waiting. */
    send,
    replies,
    /** Send a request and wait for its reply. */
    async request(request: unknown): Promise<PortReply> {
      const id = `${++counter}${crypto.randomUUID().slice(1)}`;
      send({ type: "request", id, request });
      await vi.waitFor(() => {
        if (!replies.some((reply) => reply.id === id)) throw new Error("wait");
      });
      return replies.find((reply) => reply.id === id)!;
    },
  };
}

describe("trustedOrigin", () => {
  it.each([
    [{ frameId: 0, url: "https://a.example/x" }, "https://a.example"],
    [
      {
        frameId: 0,
        url: "http://localhost:3000/",
        origin: "http://localhost:3000",
      },
      "http://localhost:3000",
    ],
    [{ frameId: 1, url: "https://a.example/" }, null],
    [{ frameId: 0, url: "file:///etc/passwd" }, null],
    [{ frameId: 0, url: "chrome-extension://abc/popup.html" }, null],
    [
      { frameId: 0, url: "https://a.example/", origin: "https://b.example" },
      null,
    ],
    [{ frameId: 0 }, null],
    [undefined, null],
  ])("reads %j as %s", (sender, origin) => {
    expect(trustedOrigin(sender as Browser.runtime.MessageSender)).toBe(origin);
  });
});

describe("provider", () => {
  it("refuses ports from frames and other schemes", async () => {
    const { provider, events } = await start();
    const { port } = openPort(provider, events, { frameId: 2 });
    expect(port.disconnect).toHaveBeenCalled();
  });

  it("returns an empty session to a site that is not connected", async () => {
    const { provider, events } = await start();
    const page = openPort(provider, events);
    const { result } = await page.request({ method: "getSession" });
    expect(parseWalletSession(result)).toEqual({
      networkHash: HASH,
      accounts: [],
    });
  });

  it("connects the accounts the user picks, and sends the change before the reply", async () => {
    const setup = await start();
    const { provider, approvals, accounts, opened, events } = setup;
    const page = openPort(provider, events);
    await page.request({ method: "getSession" });
    events.length = 0;

    const replying = page.request({ method: "connect" });
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    const second = accounts.list()[1]!;
    approvals.approve(opened[0]!, [second.id]);
    const { result } = await replying;

    const session = parseWalletSession(result);
    expect(session.accounts).toEqual([
      { address: second.address, publicKey: second.publicKey, nonce: "0" },
    ]);
    expect(events.map((event) => event.split(":")[0])).toEqual([
      "change",
      "reply",
    ]);
  });

  it("returns no accounts while locked, and keeps the connection", async () => {
    const setup = await start();
    const page = openPort(setup.provider, setup.events);
    const connecting = page.request({ method: "connect" });
    await vi.waitFor(() => expect(setup.opened).toHaveLength(1));
    setup.approvals.approve(setup.opened[0]!, [setup.accounts.list()[0]!.id]);
    await connecting;

    await setup.session.lock();
    expect((await page.request({ method: "getSession" })).result).toMatchObject(
      {
        accounts: [],
      },
    );
    await setup.accounts.unlock("correct horse");
    expect(
      parseWalletSession((await page.request({ method: "getSession" })).result)
        .accounts,
    ).toHaveLength(1);
  });

  it("hides hidden accounts from sites", async () => {
    const setup = await start();
    const [first, second] = setup.accounts.list();
    await setup.connections.grant("futurenet", ORIGIN, [
      first!.address,
      second!.address,
    ]);
    await setup.accounts.setHidden(second!.id, true);
    const page = openPort(setup.provider, setup.events);
    const session = parseWalletSession(
      (await page.request({ method: "getSession" })).result,
    );
    expect(session.accounts.map((account) => account.address)).toEqual([
      first!.address,
    ]);
  });

  it("disconnects a site, sends the change first, and ends its waiting request", async () => {
    const setup = await start();
    const [first] = setup.accounts.list();
    await setup.connections.grant("futurenet", ORIGIN, [first!.address]);
    const page = openPort(setup.provider, setup.events);
    await page.request({ method: "getSession" });
    const waiting = page.request({ method: "connect" });
    await vi.waitFor(() => expect(setup.opened).toHaveLength(1));
    setup.events.length = 0;

    const { result } = await page.request({ method: "disconnect" });
    expect(result).toBeNull();
    expect((await waiting).error).toMatchObject({ code: 4001 });
    expect(setup.events.filter((e) => e.startsWith("change"))).toEqual([
      "change:0",
    ]);
    expect(setup.connections.list("futurenet")).toEqual([]);
  });

  it("reports capabilities only for a connected account on the current network", async () => {
    const setup = await start();
    const [first, second] = setup.accounts.list();
    await setup.connections.grant("futurenet", ORIGIN, [first!.address]);
    const page = openPort(setup.provider, setup.events);

    const ok = await page.request({
      method: "getCapabilities",
      params: { account: first!.address, networkHash: HASH },
    });
    expect(parseWalletCapabilities(ok.result)).toEqual({
      account: first!.address,
      networkHash: HASH,
      // Batches need signing, which is not available yet.
      atomicBatch: null,
    });
    const notConnected = await page.request({
      method: "getCapabilities",
      params: { account: second!.address, networkHash: HASH },
    });
    expect(notConnected.error).toMatchObject({ code: 4100 });
    const wrongNetwork = await page.request({
      method: "getCapabilities",
      params: {
        account: first!.address,
        networkHash: "11111111111111111111111111111111",
      },
    });
    expect(wrongNetwork.error).toMatchObject({ code: 4901 });
  });

  it.each([
    [{ method: "nope" }, 4200],
    [{ method: "getSession", params: {} }, -32602],
    [
      {
        method: "signTransaction",
        params: { account: "x", networkHash: "y", transaction: "0x00" },
      },
      -32602,
    ],
  ])("answers %j with error %i", async (request, code) => {
    const setup = await start();
    const page = openPort(setup.provider, setup.events);
    expect((await page.request(request)).error).toMatchObject({ code });
  });

  it("ends a document's request when its port closes", async () => {
    const setup = await start();
    const page = openPort(setup.provider, setup.events);
    const waiting = page.request({ method: "connect" });
    await vi.waitFor(() => expect(setup.opened).toHaveLength(1));
    page.close();
    expect(() => setup.approvals.view(setup.opened[0]!)).toThrow();
    void waiting;
  });

  it("sends changes only when a session changes, and forgets pages that are gone", async () => {
    const setup = await start();
    const page = openPort(setup.provider, setup.events);
    await page.request({ method: "getSession" });

    await setup.provider.publish();
    expect(setup.sendChange).not.toHaveBeenCalled();

    setup.sendChange.mockResolvedValueOnce(false);
    await setup.session.lock();
    await setup.accounts.unlock("correct horse");
    await setup.connections.grant("futurenet", ORIGIN, [
      setup.accounts.list()[0]!.address,
    ]);
    await setup.provider.publish();
    await setup.provider.publish();
    expect(setup.sendChange).toHaveBeenCalledOnce();
  });

  it("fails a connect when the wallet locks between approval and reply", async () => {
    const setup = await start();
    const page = openPort(setup.provider, setup.events);
    const grant = setup.connections.grant;
    vi.spyOn(setup.connections, "grant").mockImplementation(async (...args) => {
      await grant(...args);
      await setup.session.lock();
    });
    const replying = page.request({ method: "connect" });
    await vi.waitFor(() => expect(setup.opened).toHaveLength(1));
    setup.approvals.approve(setup.opened[0]!, [setup.accounts.list()[0]!.id]);
    expect((await replying).error).toMatchObject({ code: 4100 });
  });

  it("connects each chosen account once", async () => {
    const setup = await start();
    const page = openPort(setup.provider, setup.events);
    const replying = page.request({ method: "connect" });
    await vi.waitFor(() => expect(setup.opened).toHaveLength(1));
    const { id } = setup.accounts.list()[0]!;
    setup.approvals.approve(setup.opened[0]!, [id, id]);
    expect(parseWalletSession((await replying).result).accounts).toHaveLength(
      1,
    );
  });

  it("refuses unknown and hidden accounts in an approval", async () => {
    const setup = await start();
    const page = openPort(setup.provider, setup.events);
    const replying = page.request({ method: "connect" });
    await vi.waitFor(() => expect(setup.opened).toHaveLength(1));
    setup.approvals.approve(setup.opened[0]!, ["not-an-account"]);
    expect((await replying).error).toMatchObject({ code: 4100 });
    expect(setup.connections.list("futurenet")).toEqual([]);
  });

  it("keeps a page that is slow to take a change, and sends it again later", async () => {
    const setup = await start();
    const page = openPort(setup.provider, setup.events);
    await page.request({ method: "getSession" });
    setup.sendChange.mockImplementationOnce(() => new Promise(() => {}));

    await setup.connections.grant("futurenet", ORIGIN, [
      setup.accounts.list()[0]!.address,
    ]);
    await setup.provider.publish();
    await setup.provider.publish();
    expect(setup.sendChange).toHaveBeenCalledTimes(2);
  });

  it("sends a page back from the back-forward cache the session it missed", async () => {
    const setup = await start();
    const documentId = crypto.randomUUID();
    const page = openPort(setup.provider, setup.events, {}, { documentId });
    await page.request({ method: "getSession" });
    page.close();

    await setup.connections.grant("futurenet", ORIGIN, [
      setup.accounts.list()[0]!.address,
    ]);
    setup.sendChange.mockResolvedValueOnce(false); // The cached page cannot answer.
    await setup.provider.publish();
    setup.sendChange.mockClear();

    openPort(setup.provider, setup.events, {}, { documentId, restored: true });
    await vi.waitFor(() => expect(setup.sendChange).toHaveBeenCalledOnce());
    expect(setup.sendChange.mock.calls[0]![1].session.accounts).toHaveLength(1);
  });

  it("does not open an approval for a page that closed before its request ran", async () => {
    const store = createStore();
    const settings = createSettings(store);
    const session = createSession({ store, settings });
    const accounts = createAccounts({ store, session, iterations: 1_000 });
    const networks = createNetworks({
      store,
      session,
      connect: async () => ({
        client: {} as CoreThruputClient,
        networkHash: HASH,
        readNetworkHash: async () => HASH,
      }),
    });
    const connections = createConnections({ store });
    const openWindow = vi.fn(async () => 1);
    const approvals = createApprovals({
      openWindow,
      closeWindow: async () => {},
    });
    let load!: () => void;
    const loaded = new Promise<void>((resolve) => (load = resolve));
    const provider = createProvider({
      store,
      session,
      accounts,
      networks,
      connections,
      approvals,
      ready: () => loaded,
      sendChange: async () => true,
    });
    await store.load();

    const page = openPort(provider, []);
    page.send({
      type: "request",
      id: crypto.randomUUID(),
      request: { method: "connect" },
    });
    page.close();
    load();
    await vi.waitFor(() => expect(page.replies).toHaveLength(1));
    expect(page.replies[0]!.error).toMatchObject({ code: 4900 });
    expect(openWindow).not.toHaveBeenCalled();
  });
});
