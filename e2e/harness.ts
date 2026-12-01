import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize, sep } from "node:path";
import { createLocalScenario, type LocalScenario } from "@thruputchain/testkit";
import {
  createUiRequest,
  type Operation,
  type OperationInput,
  type OperationOutputs,
  type UiResponse,
  type WalletAccount,
} from "@/shared/messages";
import type { InputArgs } from "@/shared/wallet";
import { launch, type Page, type WalletBrowser } from "./browsers";

/**
 * Accounts outside the wallet that the tests use, each with a genesis
 * allocation of 100 native tokens. Account storage takes a small part. The seed makes them the same on every run.
 */
const ACTORS = {
  sender: { initialStorageTokens: 1_000_000_000n },
  issuer: { initialStorageTokens: 1_000_000_000n },
  recipient: { initialStorageTokens: 1_000_000_000n },
} as const;
export type ActorName = keyof typeof ACTORS;

/**
 * Start an isolated local node with testkit: its own folders and a free
 * port, so it never collides with a default `thruput node` on 9545. The
 * devnode reserves 15 GiB of RAM by default; CI runners have 7 GiB.
 */
function startNode(): Promise<LocalScenario<ActorName>> {
  return createLocalScenario({
    seed: "thruput-wallet-e2e",
    accounts: ACTORS,
    ramDatabaseBytes: 2 ** 30,
  });
}

const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
};

/** Serve the built test dapp on a free localhost port. */
export async function serveDapp(): Promise<{ url: string; close(): void }> {
  const root = join(import.meta.dirname, "dapp/dist");
  if (!existsSync(join(root, "index.html")))
    throw new Error("Build the dapp first: npm run e2e:build");
  const server: Server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    const file = normalize(join(root, path === "/" ? "index.html" : path));
    if (
      !file.startsWith(root + sep) ||
      !existsSync(file) ||
      !statSync(file).isFile()
    ) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      "content-type": TYPES[extname(file)] ?? "application/octet-stream",
    });
    createReadStream(file).pipe(response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/`, close: () => server.close() };
}

/** A value that `if (value)` accepts. */
type Truthy<T> = Exclude<T, null | undefined | false | "" | 0 | 0n>;

/** Wait until `check` returns a truthy value, and return it. */
export async function waitFor<T>(
  check: () => Promise<T>,
  what: string,
  {
    timeoutMs = 20_000,
    context,
  }: {
    timeoutMs?: number | undefined;
    /** Extra detail for the failure message, such as the page's text. */
    context?: () => Promise<string>;
  } = {},
): Promise<Truthy<T>> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value as Truthy<T>;
      last = value;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const detail = context ? await context().catch(String) : "";
  throw new Error(
    `Timed out waiting for ${what}; last: ${String(last)}${detail ? `\n${detail}` : ""}`,
  );
}

/**
 * Call a wallet operation from an extension page, as the UI does. The
 * operation's name types its input and output, from the message API. Throws
 * the wallet error message on failure.
 */
export async function callWallet<O extends Operation>(
  page: Page,
  op: O,
  ...args: InputArgs<O>
): Promise<OperationOutputs[O]> {
  const request = createUiRequest(op, args[0] as OperationInput<O>);
  const result = await page.evaluate<UiResponse<OperationOutputs[O]>>(
    `const api = globalThis.browser ?? globalThis.chrome;
     return api.runtime.sendMessage(${JSON.stringify(request)});`,
  );
  if (!result.ok)
    throw new Error(`${op}: ${result.error.code}: ${result.error.message}`);
  return result.value;
}

/** The wallet's password in every test. */
export const PASSWORD = "correct horse";

/** A local node, the test dapp and a browser with the wallet installed. */
export interface Environment {
  /** The local node, its client and the funded actors outside the wallet. */
  scenario: LocalScenario<ActorName>;
  browser: WalletBrowser;
  /** The wallet tab that the extension opens on install. */
  wallet: Page;
  /** The dapp URL for the local node. */
  dappUrl: string;
  /** Stop everything. Tries every step, even when one fails. */
  stop(): Promise<void>;
}

/** A browser with a set-up wallet, a local node and the test dapp. */
export interface WalletSetup extends Environment {
  /** The wallet's first account. */
  account: WalletAccount;
}

/**
 * Start a node, the dapp server and a browser with the wallet installed. The
 * wallet is new: onboarding shows in its tab.
 */
export async function startEnvironment(
  browserName: string,
): Promise<Environment> {
  const started = await Promise.allSettled([
    startNode(),
    serveDapp(),
    launch(browserName),
  ]);
  const [scenario, dapp, browser] = started.map((result) =>
    result.status === "fulfilled" ? result.value : undefined,
  ) as [
    LocalScenario<ActorName>?,
    Awaited<ReturnType<typeof serveDapp>>?,
    WalletBrowser?,
  ];
  const stop = async () => {
    const results = await Promise.allSettled([
      browser?.close(),
      Promise.resolve(dapp?.close()),
      scenario?.close(),
    ]);
    for (const result of results)
      if (result.status === "rejected") throw result.reason;
  };

  try {
    for (const result of started)
      if (result.status === "rejected") throw result.reason;
    return {
      scenario: scenario!,
      browser: browser!,
      wallet: await browser!.walletPage(),
      dappUrl: `${dapp!.url}?rpc=${encodeURIComponent(scenario!.local.rpcUrl)}`,
      stop,
    };
  } catch (error) {
    await stop().catch(() => undefined);
    throw error;
  }
}

/**
 * Start the environment, then set up the wallet with wallet operations: a
 * new wallet on the local node's network.
 */
export async function startWallet(browserName: string): Promise<WalletSetup> {
  const environment = await startEnvironment(browserName);
  try {
    const { wallet, scenario } = environment;
    const { mnemonic } = await callWallet(wallet, "generateMnemonic");
    await callWallet(wallet, "createWallet", { mnemonic, password: PASSWORD });
    const preview = await callWallet(wallet, "previewNetwork", {
      rpcUrl: scenario.local.rpcUrl,
    });
    const state = await callWallet(wallet, "addNetwork", {
      name: "E2E node",
      rpcUrl: preview.rpcUrl,
      networkHash: preview.networkHash,
    });
    return { ...environment, account: state.accounts[0]! };
  } catch (error) {
    await environment.stop().catch(() => undefined);
    throw error;
  }
}

/** Open the dapp, and wait until it finds the wallet. */
export async function openDapp({ browser, dappUrl }: WalletSetup) {
  const dapp = await browser.open(dappUrl);
  await waitFor(
    async () =>
      (await dapp.text("providers")).includes("network.thruput.wallet"),
    "the dapp to discover the wallet",
    { context: () => dapp.bodyText() },
  );
  return dapp;
}

/** Wait for the approval window, with text that shows it is ready. */
export async function waitForApproval(
  browser: WalletBrowser,
  text: string,
): Promise<Page> {
  const approval = await browser.waitForPage("approval.html");
  await waitFor(
    async () => (await approval.bodyText()).includes(text),
    `the approval window to show "${text}"`,
    { context: () => approval.bodyText() },
  );
  return approval;
}

/**
 * Click a button in the approval window, and wait until the window closes,
 * so that the next request never finds it.
 */
export async function decide(approval: Page, button: string) {
  await approval.click(button);
  await waitFor(() => approval.isClosed(), "the approval window to close");
}

/** Wait until a page shows this text. */
export function waitForBody(page: Page, text: string) {
  return waitFor(
    async () => (await page.bodyText()).includes(text),
    `the page to show "${text}"`,
    { context: () => page.bodyText() },
  );
}

/** Wait until a dapp element has the expected text. */
export function waitForText(
  page: Page,
  testId: string,
  expected: string,
  timeoutMs?: number,
) {
  return waitFor(
    async () => (await page.text(testId)) === expected,
    `${testId} to be "${expected}"`,
    { context: () => page.bodyText(), timeoutMs },
  );
}
