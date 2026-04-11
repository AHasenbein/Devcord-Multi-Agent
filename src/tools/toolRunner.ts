import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, relative, join, dirname } from "node:path";
import { spawn } from "node:child_process";

export type ExecMode = "noop" | "allowlist";

export type ExecResult = {
  command: string;
  cwd: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  skipped: boolean;
};

const ALLOWLIST = new Set(["npm", "npx", "node", "git", "pnpm", "yarn"]);

function assertInsideRoot(root: string, candidate: string): string {
  const abs = resolve(candidate);
  const rel = relative(root, abs);
  if (rel.startsWith("..") || rel.startsWith("/")) {
    throw new Error(`Path escapes CODE_WORK_ROOT: ${candidate}`);
  }
  return abs;
}

function firstToken(command: string): string {
  return command.trim().split(/\s+/)[0] ?? "";
}

export class ToolRunner {
  private readonly root: string;
  private readonly mode: ExecMode;

  constructor(root = process.env.CODE_WORK_ROOT ?? "./work", mode?: ExecMode) {
    this.root = resolve(root);
    this.mode = mode ?? ((process.env.TOOLRUNNER_EXEC_MODE as ExecMode | undefined) ?? "noop");
  }

  getRoot(): string {
    return this.root;
  }

  getMode(): ExecMode {
    return this.mode;
  }

  async initTaskWorkspace(taskId: string): Promise<string> {
    const workspace = assertInsideRoot(this.root, join(this.root, "tasks", taskId));
    await mkdir(workspace, { recursive: true });
    return workspace;
  }

  async writeText(path: string, content: string): Promise<void> {
    const abs = assertInsideRoot(this.root, path);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }

  async readText(path: string): Promise<string> {
    const abs = assertInsideRoot(this.root, path);
    return readFile(abs, "utf8");
  }

  async exec(command: string, cwd: string, timeoutMs = 30_000): Promise<ExecResult> {
    const safeCwd = assertInsideRoot(this.root, cwd);
    const bin = firstToken(command);

    if (this.mode === "noop") {
      return {
        command,
        cwd: safeCwd,
        exitCode: 0,
        stdout: "[toolrunner noop] command skipped",
        stderr: "",
        skipped: true,
      };
    }

    if (!ALLOWLIST.has(bin)) {
      throw new Error(`Command not allowlisted: ${bin}`);
    }

    return new Promise<ExecResult>((resolveResult, reject) => {
      const child = spawn(command, {
        cwd: safeCwd,
        shell: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
      });

      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new Error(`Command timeout after ${timeoutMs}ms: ${command}`));
      }, timeoutMs);

      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });

      child.on("exit", (code) => {
        clearTimeout(timer);
        resolveResult({
          command,
          cwd: safeCwd,
          exitCode: code ?? 1,
          stdout,
          stderr,
          skipped: false,
        });
      });
    });
  }
}
