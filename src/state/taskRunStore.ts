import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";

export type TaskPhase = "queued" | "dev_planning" | "qa_review" | "manager_wrapup" | "done";

export type TaskRun = {
  threadId: string;
  ownerUserId: string;
  taskDescription: string;
  phase: TaskPhase;
  paused: boolean;
  cancelled: boolean;
  createdAt: number;
  updatedAt: number;
  stepCount: number;
  workspacePath?: string;
  lastError?: string;
};

const taskRunSchema: z.ZodType<TaskRun> = z.object({
  threadId: z.string(),
  ownerUserId: z.string(),
  taskDescription: z.string(),
  phase: z.enum(["queued", "dev_planning", "qa_review", "manager_wrapup", "done"]),
  paused: z.boolean(),
  cancelled: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
  stepCount: z.number(),
  workspacePath: z.string().optional(),
  lastError: z.string().optional(),
});

const persistedSchema = z.object({
  version: z.literal(1),
  runs: z.record(taskRunSchema),
});

const DEFAULT_PATH = "./task-runs.json";

export class TaskRunStore {
  private readonly byThreadId = new Map<string, TaskRun>();

  private constructor(
    private readonly path: string,
    runs: Record<string, TaskRun>,
  ) {
    for (const [threadId, run] of Object.entries(runs)) {
      this.byThreadId.set(threadId, run);
    }
  }

  static async open(
    path: string = process.env.TASK_RUN_FILE_PATH ?? DEFAULT_PATH,
  ): Promise<TaskRunStore> {
    const absolute = resolve(path);
    try {
      const raw = await readFile(absolute, "utf8");
      const parsed = persistedSchema.parse(JSON.parse(raw) as unknown);
      return new TaskRunStore(absolute, parsed.runs);
    } catch (err: unknown) {
      const code =
        typeof err === "object" && err && "code" in err
          ? (err as NodeJS.ErrnoException).code
          : undefined;
      if (code === "ENOENT") {
        return new TaskRunStore(absolute, {});
      }
      throw err;
    }
  }

  start(threadId: string, ownerUserId: string, taskDescription: string): TaskRun {
    const now = Date.now();
    const run: TaskRun = {
      threadId,
      ownerUserId,
      taskDescription,
      phase: "queued",
      paused: false,
      cancelled: false,
      createdAt: now,
      updatedAt: now,
      stepCount: 0,
    };
    this.byThreadId.set(threadId, run);
    return run;
  }

  get(threadId: string): TaskRun | undefined {
    return this.byThreadId.get(threadId);
  }

  /** In-flight runs (for Q&A / status): not cancelled and not finished. */
  listActiveRuns(): TaskRun[] {
    return [...this.byThreadId.values()].filter((r) => !r.cancelled && r.phase !== "done");
  }

  /** Finished runs (for Q&A “what did we build last”), newest by last update first. */
  listRecentCompletedRuns(limit: number): TaskRun[] {
    if (limit <= 0) {
      return [];
    }
    const done = [...this.byThreadId.values()].filter((r) => !r.cancelled && r.phase === "done");
    done.sort((a, b) => b.updatedAt - a.updatedAt);
    return done.slice(0, limit);
  }

  setWorkspace(threadId: string, workspacePath: string): void {
    const run = this.get(threadId);
    if (!run) {
      return;
    }
    run.workspacePath = workspacePath;
    run.updatedAt = Date.now();
  }

  setPhase(threadId: string, phase: TaskPhase): void {
    const run = this.get(threadId);
    if (!run) {
      return;
    }
    run.phase = phase;
    run.stepCount += 1;
    run.updatedAt = Date.now();
  }

  /** Set phase without bumping step budget (e.g. reopen for @mention follow-up). */
  setPhaseQuiet(threadId: string, phase: TaskPhase): void {
    const run = this.get(threadId);
    if (!run) {
      return;
    }
    run.phase = phase;
    run.updatedAt = Date.now();
  }

  addStepCount(threadId: string, delta: number): void {
    const run = this.get(threadId);
    if (!run || delta <= 0) {
      return;
    }
    run.stepCount += delta;
    run.updatedAt = Date.now();
  }

  pause(threadId: string): boolean {
    const run = this.get(threadId);
    if (!run || run.cancelled) {
      return false;
    }
    run.paused = true;
    run.updatedAt = Date.now();
    return true;
  }

  resume(threadId: string): boolean {
    const run = this.get(threadId);
    if (!run || run.cancelled) {
      return false;
    }
    run.paused = false;
    run.updatedAt = Date.now();
    return true;
  }

  cancel(threadId: string, reason?: string): boolean {
    const run = this.get(threadId);
    if (!run) {
      return false;
    }
    run.cancelled = true;
    if (reason) {
      run.lastError = reason;
    }
    run.updatedAt = Date.now();
    return true;
  }

  markError(threadId: string, detail: string): void {
    const run = this.get(threadId);
    if (!run) {
      return;
    }
    run.lastError = detail;
    run.updatedAt = Date.now();
  }

  async persist(): Promise<void> {
    const runs: Record<string, TaskRun> = {};
    for (const [threadId, run] of this.byThreadId.entries()) {
      runs[threadId] = run;
    }
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, `${JSON.stringify({ version: 1, runs }, null, 2)}\n`, "utf8");
  }
}
