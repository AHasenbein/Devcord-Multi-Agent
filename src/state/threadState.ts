import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";

const threadRecordSchema = z.object({
  threadId: z.string(),
  guildId: z.string(),
  parentChannelId: z.string(),
  ownerId: z.string(),
  createdAt: z.string(),
  taskPreview: z.string(),
  participatingBotIds: z.array(z.string()),
});

const persistedSchema = z.object({
  version: z.literal(1),
  threads: z.record(threadRecordSchema),
});

export type ThreadRecord = z.infer<typeof threadRecordSchema>;

export type ThreadStateSnapshot = z.infer<typeof persistedSchema>;

const DEFAULT_STATE_PATH = "./state.json";

export class ThreadStateStore {
  private readonly path: string;
  private data: ThreadStateSnapshot;

  private constructor(path: string, data: ThreadStateSnapshot) {
    this.path = path;
    this.data = data;
  }

  static async open(
    path: string = process.env.STATE_FILE_PATH ?? DEFAULT_STATE_PATH,
  ): Promise<ThreadStateStore> {
    const absolute = resolve(path);
    try {
      const raw = await readFile(absolute, "utf8");
      const json: unknown = JSON.parse(raw);
      const data = persistedSchema.parse(json);
      return new ThreadStateStore(absolute, data);
    } catch (err: unknown) {
      const code = typeof err === "object" && err && "code" in err ? (err as NodeJS.ErrnoException).code : undefined;
      if (code === "ENOENT") {
        return new ThreadStateStore(absolute, { version: 1, threads: {} });
      }
      throw err;
    }
  }

  upsertThread(record: ThreadRecord): void {
    this.data.threads[record.threadId] = record;
  }

  getThread(threadId: string): ThreadRecord | undefined {
    return this.data.threads[threadId];
  }

  snapshot(): Readonly<ThreadStateSnapshot> {
    return this.data;
  }

  async persist(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const body = `${JSON.stringify(this.data, null, 2)}\n`;
    await writeFile(this.path, body, "utf8");
  }
}
