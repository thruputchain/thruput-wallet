import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize, sep } from "node:path";
import type { Page } from "./browsers";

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

/** Wait until `check` returns a truthy value, and return it. */
export async function waitFor<T>(
  check: () => Promise<T>,
  what: string,
  {
    timeoutMs = 20_000,
    context,
  }: {
    timeoutMs?: number;
    /** Extra detail for the failure message, such as the page's text. */
    context?: () => Promise<string>;
  } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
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
 * Call a wallet operation from an extension page, as the UI does. Throws the
 * wallet error message on failure.
 */
export async function callWallet<T>(
  page: Page,
  op: string,
  input?: unknown,
): Promise<T> {
  const result = await page.evaluate<{
    ok: boolean;
    value: T;
    error?: { code: string; message: string };
  }>(
    `const api = globalThis.browser ?? globalThis.chrome;
     return api.runtime.sendMessage({
       type: "thruput-wallet/request",
       op: ${JSON.stringify(op)},
       input: ${JSON.stringify(input)},
     });`,
  );
  if (!result.ok)
    throw new Error(`${op}: ${result.error?.code}: ${result.error?.message}`);
  return result.value;
}
