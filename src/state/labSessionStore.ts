import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";

const phaseSchema = z.enum(["planning", "active"]);

const labSessionSchema = z.object({
  sessionId: z.string(),
  guildId: z.string(),
  labChannelId: z.string(),
  ownerUserId: z.string(),
  phase: phaseSchema,
  draftSpec: z.string(),
  activeThreadId: z.string().optional(),
  updatedAt: z.string(),
  lastKickoffAt: z.string().optional(),
  lastStatusAt: z.string().optional(),
  lastStatusDigest: z.string().optional(),
  /** Lead-Bot asked a planning follow-up; next message in the lab channel from this user counts without "lead bot". */
  awaitingPlanningReply: z.boolean().optional(),
});

const persistedSchema = z.object({
  version: z.literal(1),
  sessions: z.record(labSessionSchema),
});

export type LabSession = z.infer<typeof labSessionSchema>;

const DEFAULT_PATH = "./lab-sessions.json";

export function buildLabSessionId(guildId: string, labChannelId: string, ownerUserId: string): string {
  return `${guildId}:${labChannelId}:${ownerUserId}`;
}

export class LabSessionStore {
  private constructor(
    private readonly path: string,
    private data: z.infer<typeof persistedSchema>,
  ) {}

  static async open(
    path: string = process.env.LAB_SESSION_FILE_PATH ?? DEFAULT_PATH,
  ): Promise<LabSessionStore> {
    const absolute = resolve(path);
    try {
      const raw = await readFile(absolute, "utf8");
      const parsed = persistedSchema.parse(JSON.parse(raw) as unknown);
      return new LabSessionStore(absolute, parsed);
    } catch (err: unknown) {
      const code = typeof err === "object" && err && "code" in err ? (err as NodeJS.ErrnoException).code : undefined;
      if (code === "ENOENT") {
        return new LabSessionStore(absolute, { version: 1, sessions: {} });
      }
      throw err;
    }
  }

  get(sessionId: string): LabSession | undefined {
    return this.data.sessions[sessionId];
  }

  getByOwner(guildId: string, labChannelId: string, ownerUserId: string): LabSession | undefined {
    return this.get(buildLabSessionId(guildId, labChannelId, ownerUserId));
  }

  upsert(session: LabSession): void {
    this.data.sessions[session.sessionId] = session;
  }

  upsertByOwner(
    guildId: string,
    labChannelId: string,
    ownerUserId: string,
    updater: (current: LabSession | undefined) => LabSession,
  ): LabSession {
    const sessionId = buildLabSessionId(guildId, labChannelId, ownerUserId);
    const next = updater(this.data.sessions[sessionId]);
    this.data.sessions[sessionId] = next;
    return next;
  }

  listActive(): LabSession[] {
    return Object.values(this.data.sessions).filter((s) => s.phase === "active");
  }

  listByLabChannel(guildId: string, labChannelId: string): LabSession[] {
    return Object.values(this.data.sessions).filter(
      (s) => s.guildId === guildId && s.labChannelId === labChannelId,
    );
  }

  async persist(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, `${JSON.stringify(this.data, null, 2)}\n`, "utf8");
  }
}
