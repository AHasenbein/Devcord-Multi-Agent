import { spawn } from "node:child_process";
import { access, constants, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ToolRunner } from "./toolRunner.js";

const PREVIEW_STATE = ".devcord-preview.json";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/** Stable port per task thread to reduce collisions across concurrent tasks. */
export function portForThread(threadId: string): number {
  const base = Number.parseInt(process.env.DEV_PREVIEW_PORT_BASE ?? "41700", 10);
  const span = Number.parseInt(process.env.DEV_PREVIEW_PORT_SPAN ?? "800", 10);
  let h = 2166136261;
  for (let i = 0; i < threadId.length; i++) {
    h ^= threadId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return base + (Math.abs(h) % span);
}

export async function waitForHttpOk(url: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 4000);
      const res = await fetch(url, { signal: ac.signal, redirect: "follow" });
      clearTimeout(timer);
      if (res.ok || (res.status >= 200 && res.status < 500)) {
        return true;
      }
    } catch {
      // retry
    }
    await sleep(450);
  }
  return false;
}

export async function hasPackageJson(workspace: string): Promise<boolean> {
  return pathExists(join(workspace, "package.json"));
}

export async function hasBuildScript(workspace: string): Promise<boolean> {
  const pkgPath = join(workspace, "package.json");
  if (!(await pathExists(pkgPath))) {
    return false;
  }
  try {
    const raw = await readFile(pkgPath, "utf8");
    const pkg = JSON.parse(raw) as { scripts?: { build?: string } };
    return Boolean(pkg.scripts?.build);
  } catch {
    return false;
  }
}

export async function runNpmInstall(
  toolRunner: ToolRunner,
  workspace: string,
  timeoutMs: number,
): Promise<{ exitCode: number; skipped: boolean }> {
  const res = await toolRunner.exec("npm install", workspace, timeoutMs);
  return { exitCode: res.exitCode, skipped: res.skipped };
}

export async function runNpmBuildIfPresent(
  toolRunner: ToolRunner,
  workspace: string,
  timeoutMs: number,
): Promise<{ ran: boolean; exitCode: number; skipped: boolean }> {
  if (!(await hasBuildScript(workspace))) {
    return { ran: false, exitCode: 0, skipped: false };
  }
  const res = await toolRunner.exec("npm run build", workspace, timeoutMs);
  return { ran: true, exitCode: res.exitCode, skipped: res.skipped };
}

export type PreviewLaunchResult =
  | { ok: true; url: string; port: number; pid: number; serveDir: string }
  | { ok: false; reason: string };

/**
 * After install/build, starts background `npx serve` and waits for HTTP.
 */
export async function startLocalStaticServer(
  toolRunner: ToolRunner,
  workspace: string,
  threadId: string,
): Promise<PreviewLaunchResult> {
  if (toolRunner.getMode() === "noop") {
    return {
      ok: false,
      reason:
        "Preview not started (`TOOLRUNNER_EXEC_MODE=noop`). Set `TOOLRUNNER_EXEC_MODE=allowlist` on the machine running the bot.",
    };
  }

  const waitMs = Math.min(
    120_000,
    Math.max(5000, Number.parseInt(process.env.DEV_PREVIEW_HTTP_WAIT_MS ?? "45000", 10) || 45_000),
  );

  const serveDir = (await pathExists(join(workspace, "dist"))) ? "dist" : ".";
  const port = portForThread(threadId);
  const url = `http://127.0.0.1:${port}`;

  const child = spawn(
    "npx",
    ["--yes", "serve", serveDir, "-l", String(port), "-n"],
    {
      cwd: workspace,
      detached: true,
      stdio: "ignore",
    },
  );
  child.unref();

  if (child.pid === undefined) {
    return { ok: false, reason: "Failed to spawn preview process." };
  }

  const statePath = join(workspace, PREVIEW_STATE);
  await writeFile(
    statePath,
    `${JSON.stringify({ pid: child.pid, port, url, serveDir }, null, 2)}\n`,
    "utf8",
  );

  const ok = await waitForHttpOk(url, waitMs);
  if (!ok) {
    try {
      process.kill(child.pid, "SIGTERM");
    } catch {
      // ignore
    }
    await rm(statePath, { force: true });
    return {
      ok: false,
      reason: `Server did not respond at ${url} within ${waitMs}ms (port busy or serve failed).`,
    };
  }

  return { ok: true, url, port, pid: child.pid, serveDir };
}

export async function stopPreviewForWorkspace(workspace: string | undefined): Promise<void> {
  if (!workspace) {
    return;
  }
  const statePath = join(workspace, PREVIEW_STATE);
  try {
    const raw = await readFile(statePath, "utf8");
    const data = JSON.parse(raw) as { pid?: number };
    if (typeof data.pid === "number") {
      try {
        process.kill(data.pid, "SIGTERM");
      } catch {
        // already gone
      }
    }
    await rm(statePath, { force: true });
  } catch {
    // no state file
  }
}
