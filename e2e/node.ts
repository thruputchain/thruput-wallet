import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

export interface LocalNode {
  rpcUrl: string;
  stop(): Promise<void>;
}

/**
 * Start an isolated local Thruput node on a free port, with the `thruput`
 * CLI on PATH. Its own XDG folders keep it apart from any other node that
 * runs for this user, such as a default `thruput node` on port 9545.
 */
export async function startNode(): Promise<LocalNode> {
  const devnode = execFileSync("thruput", ["toolchain", "which"], {
    encoding: "utf8",
  }).trim();
  const directory = mkdtempSync(join(tmpdir(), "thruput-wallet-e2e-"));
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: join(directory, "config"),
    XDG_CACHE_HOME: join(directory, "cache"),
    XDG_DATA_HOME: join(directory, "data"),
  };
  const child = spawn(
    "thruput",
    [
      "--json",
      "node",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--offline",
      "--hog-devnode-binary",
      devnode,
      "--data-dir",
      join(directory, "node"),
    ],
    { env, stdio: ["ignore", "pipe", "inherit"] },
  );

  const stop = async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await exited(child, 10_000);
    }
    rmSync(directory, { recursive: true, force: true });
  };

  try {
    const rpcUrl = await readRpcUrl(child);
    return { rpcUrl, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** The node's first JSON line reports its RPC URL. */
function readRpcUrl(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("The node did not start within 60 s")),
      60_000,
    );
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`The node exited with code ${code}`));
    });
    createInterface({ input: child.stdout! }).once("line", (line) => {
      clearTimeout(timer);
      try {
        const report = JSON.parse(line) as {
          ok?: boolean;
          data?: { rpcUrl?: string };
        };
        if (report.ok !== true || !report.data?.rpcUrl)
          throw new Error(`Unexpected node report: ${line}`);
        resolve(report.data.rpcUrl);
      } catch (error) {
        reject(error);
      }
    });
  });
}

function exited(child: ChildProcess, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
