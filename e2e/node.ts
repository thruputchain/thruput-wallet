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
      // The devnode reserves 15 GiB by default; CI runners have 7 GiB.
      "--ramdb-bytes",
      "1G",
    ],
    // Its own process group, so that a stop also reaches the devnode that
    // the CLI starts.
    { env, stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-child.pid!, name);
    } catch {
      // The group has already exited.
    }
  };
  // If the test process dies without cleanup, take the node with it.
  const onExit = () => signal("SIGKILL");
  process.once("exit", onExit);

  const stop = async () => {
    process.off("exit", onExit);
    if (child.exitCode === null && child.signalCode === null) {
      signal("SIGTERM");
      await exited(child, 10_000, () => signal("SIGKILL"));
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

/**
 * The node's first JSON line reports its RPC URL. If the node exits first,
 * the error includes everything it printed.
 */
function readRpcUrl(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    const output: string[] = [];
    const timer = setTimeout(
      () =>
        reject(
          new Error(`The node did not start within 60 s\n${output.join("\n")}`),
        ),
      60_000,
    );
    const lines = createInterface({ input: child.stdout! });
    // Keep the node's log too, for the error message; it is noisy otherwise.
    createInterface({ input: child.stderr! }).on("line", (line) => {
      output.push(line);
      if (output.length > 200) output.shift();
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      // Let the last lines arrive before the report.
      setTimeout(
        () =>
          reject(
            new Error(
              `The node exited with code ${code}\n${output.join("\n")}`,
            ),
          ),
        100,
      );
    });
    let reported = false;
    lines.on("line", (line) => {
      output.push(line);
      if (reported) return;
      reported = true;
      try {
        const report = JSON.parse(line) as {
          ok?: boolean;
          data?: { rpcUrl?: string };
        };
        if (report.ok !== true || !report.data?.rpcUrl) return;
        clearTimeout(timer);
        resolve(report.data.rpcUrl);
      } catch {
        // Not a JSON report; keep it for the error message.
      }
    });
  });
}

function exited(
  child: ChildProcess,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      onTimeout();
      resolve();
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
