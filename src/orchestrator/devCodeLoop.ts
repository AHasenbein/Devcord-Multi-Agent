import { join, normalize } from "node:path";
import { Colors, EmbedBuilder } from "discord.js";
import { z } from "zod";
import type { AgentRunContext } from "../agents/types.js";
import { manifestAuthorName, sendInTaskThread } from "../discord/taskThreadMessaging.js";
import type { ChatMessage } from "../openrouter/client.js";

const fileEntrySchema = z.object({
  path: z.string().min(1).max(2048),
  content: z.string().max(120_000),
});

const codegenPayloadSchema = z.object({
  files: z.array(fileEntrySchema).max(32),
  commands: z.array(z.string().max(4000)).max(10).optional(),
  summary: z.string().max(3500).optional(),
});

export type DevCodegenResult = {
  passesCompleted: number;
  filesWritten: number;
  commandsExecuted: number;
  lastExecLog: string;
};

/** Optional follow-up codegen (e.g. @Lead SWE feature ping). */
export type DevCodegenOptions = {
  /** Merged into the task prompt as an “addition / change” block. */
  taskAugment?: string;
  /** Cap codegen passes (default: use DEV_CODE_PASSES). */
  maxPasses?: number;
};

function clip(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) {
    return t;
  }
  return `${t.slice(0, max - 1)}…`;
}

function extractJsonObject(raw: string): string {
  let t = raw.trim();
  t = t.replace(/^```(?:json)?\s*/i, "");
  t = t.replace(/\s*```\s*$/i, "");
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start >= 0 && end > start) {
    return t.slice(start, end + 1);
  }
  return t;
}

function assertSafeRelativePath(rel: string): string {
  const n = normalize(rel.replace(/\\/g, "/")).replace(/^(\.\/)+/, "");
  if (!n || n.includes("..") || n.startsWith("/")) {
    throw new Error(`Unsafe or empty path: ${rel}`);
  }
  return n;
}

function readCodegenEnv(): {
  passes: number;
  maxTokens: number;
  execTimeoutMs: number;
} {
  const passes = Math.min(
    5,
    Math.max(1, Number.parseInt(process.env.DEV_CODE_PASSES ?? "2", 10) || 2),
  );
  const maxTokens = Math.min(
    16_000,
    Math.max(1024, Number.parseInt(process.env.DEV_CODE_MAX_TOKENS ?? "4096", 10) || 4096),
  );
  const execTimeoutMs = Math.min(
    600_000,
    Math.max(5000, Number.parseInt(process.env.DEV_EXEC_TIMEOUT_MS ?? "180000", 10) || 180_000),
  );
  return { passes, maxTokens, execTimeoutMs };
}

function buildSystemPrompt(isAugment: boolean): string {
  const base = [
    "You are the Lead SWE (Dev bot). You must output ONLY valid JSON (no markdown fences, no prose outside JSON).",
    "Schema:",
    '{"files":[{"path":"relative/path/from/workspace","content":"file contents"}],"commands":["optional shell commands"],"summary":"one short paragraph"}',
    "Paths must be relative to the task workspace, use forward slashes, no .. segments.",
    "Write complete, runnable code. Prefer small web demos: static HTML/CSS/JS, or a minimal package.json + Vite if appropriate.",
    "commands: optional. Only npm, npx, node, pnpm, yarn, or git (as allowlisted on the host). Keep commands non-interactive.",
    "If the task is trivial, a single index.html may be enough.",
    "For Vite/React: include package.json + vite.config + src; after npm run build the app serves from dist/ automatically.",
  ];
  if (isAugment) {
    base.push(
      "This run is a FOLLOW-UP: change only what’s needed for the new request; keep the rest of the project working.",
    );
  }
  return base.join(" ");
}

function buildUserMessage(input: {
  task: string;
  qaReview: string;
  passIndex: number;
  passTotal: number;
  priorFiles: string[];
  priorLog: string;
}): string {
  const parts = [
    `Task (pass ${input.passIndex + 1}/${input.passTotal}): ${input.task}`,
    `QA notes: ${input.qaReview || "(none)"}`,
  ];
  if (input.priorFiles.length > 0) {
    parts.push(`Files already written:\n${input.priorFiles.map((p) => `- ${p}`).join("\n")}`);
  }
  if (input.priorLog.trim()) {
    parts.push(`Previous command output (fix errors if any):\n${clip(input.priorLog, 6000)}`);
  }
  parts.push("Return JSON only.");
  return parts.join("\n\n");
}

async function callDevModel(
  ctx: AgentRunContext,
  model: string,
  messages: ChatMessage[],
  maxTokens: number,
): Promise<string> {
  if (!ctx.openRouter.isConfigured()) {
    return "";
  }
  const res = await ctx.openRouter.chatCompletion({
    model,
    temperature: 0.15,
    maxTokens,
    messages,
  });
  return res.content ?? "";
}

function fallbackStaticSite(task: string, workspace: string): z.infer<typeof codegenPayloadSchema> {
  const safe = task.replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return {
    files: [
      {
        path: "index.html",
        content: `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Task</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 720px; margin: 2rem auto; padding: 0 1rem; }
    h1 { color: #2563eb; }
  </style>
</head>
<body>
  <h1>Dev scaffold</h1>
  <p>OpenRouter is not configured — this is a static placeholder.</p>
  <p><strong>Task:</strong> ${safe}</p>
  <p>Workspace: ${workspace}</p>
</body>
</html>
`,
      },
    ],
    summary: "Wrote a static index.html placeholder (no OPENROUTER_API_KEY).",
  };
}

/**
 * Writes files under the task workspace and optionally runs allowlisted commands.
 */
export async function runDevCodegen(
  ctx: AgentRunContext,
  workspace: string,
  devModel: string,
  qaReview: string,
  isRunnable: () => Promise<"ok" | "cancelled" | "timeout">,
  options?: DevCodegenOptions,
): Promise<{ result: DevCodegenResult; aborted: "cancelled" | "timeout" | false }> {
  const env = readCodegenEnv();
  const passes =
    options?.maxPasses !== undefined
      ? Math.min(5, Math.max(1, options.maxPasses))
      : env.passes;
  const { maxTokens, execTimeoutMs } = env;
  const taskLine =
    options?.taskAugment !== undefined && options.taskAugment.trim() !== ""
      ? `${ctx.taskDescription}\n\n---\n**@mention addition / change:**\n${options.taskAugment.trim()}`
      : ctx.taskDescription;
  const written = new Set<string>();
  let lastLog = "";
  let filesWritten = 0;
  let commandsExecuted = 0;
  let passesCompleted = 0;

  for (let p = 0; p < passes; p++) {
    const gate = await isRunnable();
    if (gate !== "ok") {
      return {
        result: {
          passesCompleted,
          filesWritten,
          commandsExecuted,
          lastExecLog: lastLog,
        },
        aborted: gate,
      };
    }

    if (!ctx.openRouter.isConfigured()) {
      const fb = fallbackStaticSite(taskLine, workspace);
      await applyPayload(ctx, workspace, fb, execTimeoutMs, written, (fileDelta, cmdDelta) => {
        filesWritten += fileDelta;
        commandsExecuted += cmdDelta;
      });
      passesCompleted += 1;
      lastLog = "[fallback] static index.html (no API)";
      ctx.taskRuns.addStepCount(ctx.taskThread.id, passesCompleted);
      await ctx.taskRuns.persist();
      return {
        result: {
          passesCompleted,
          filesWritten,
          commandsExecuted,
          lastExecLog: lastLog,
        },
        aborted: false,
      };
    }

    const messages: ChatMessage[] = [
      { role: "system", content: buildSystemPrompt(Boolean(options?.taskAugment?.trim())) },
      {
        role: "user",
        content: buildUserMessage({
          task: taskLine,
          qaReview,
          passIndex: p,
          passTotal: passes,
          priorFiles: [...written],
          priorLog: lastLog,
        }),
      },
    ];

    const raw = await callDevModel(ctx, devModel, messages, maxTokens);
    if (!raw.trim()) {
      await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Red)
            .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
            .setTitle(`Codegen pass ${p + 1}`)
            .setDescription(clip(`Empty model response.`, 1900)),
        ],
      });
      break;
    }

    let parsed: z.infer<typeof codegenPayloadSchema> | undefined;
    try {
      const json = extractJsonObject(raw);
      parsed = codegenPayloadSchema.parse(JSON.parse(json) as unknown);
    } catch {
      const repair = await callDevModel(
        ctx,
        devModel,
        [
          { role: "system", content: "Return ONLY valid JSON matching the prior schema. No markdown." },
          {
            role: "user",
            content: `This was invalid or incomplete:\n${clip(raw, 8000)}\n\nFix and return JSON only.`,
          },
        ],
        Math.min(maxTokens, 8192),
      );
      try {
        const json = extractJsonObject(repair);
        parsed = codegenPayloadSchema.parse(JSON.parse(json) as unknown);
      } catch {
        await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Red)
              .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
              .setTitle(`Codegen pass ${p + 1} — parse error`)
              .setDescription(
                clip(`Could not parse model JSON. Raw (truncated):\n${clip(raw, 1200)}`, 3900),
              ),
          ],
        });
        break;
      }
    }

    if (!parsed) {
      break;
    }

    const applyResult = await applyPayload(ctx, workspace, parsed, execTimeoutMs, written, (fileDelta, cmdDelta) => {
      filesWritten += fileDelta;
      commandsExecuted += cmdDelta;
    });
    lastLog = applyResult.cmdLog;
    passesCompleted += 1;

    if (parsed.summary) {
      await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Blurple)
            .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
            .setTitle(`Codegen pass ${p + 1}/${passes}`)
            .setDescription(clip(parsed.summary, 3900)),
        ],
      });
    }
  }

  ctx.taskRuns.addStepCount(ctx.taskThread.id, passesCompleted);
  await ctx.taskRuns.persist();

  return {
    result: {
      passesCompleted,
      filesWritten,
      commandsExecuted,
      lastExecLog: lastLog,
    },
    aborted: false,
  };
}

async function applyPayload(
  ctx: AgentRunContext,
  workspace: string,
  payload: z.infer<typeof codegenPayloadSchema>,
  execTimeoutMs: number,
  written: Set<string>,
  onCounts: (filesDelta: number, commandsDelta: number) => void,
): Promise<{ cmdLog: string }> {
  let fw = 0;
  for (const f of payload.files) {
    const rel = assertSafeRelativePath(f.path);
    const abs = join(workspace, rel);
    await ctx.toolRunner.writeText(abs, f.content);
    written.add(rel);
    fw += 1;
  }
  onCounts(fw, 0);

  let cmdLog = "";
  let ce = 0;
  const cmds = payload.commands ?? [];
  for (const cmd of cmds) {
    const trimmed = cmd.trim();
    if (!trimmed) {
      continue;
    }
    const res = await ctx.toolRunner.exec(trimmed, workspace, execTimeoutMs);
    ce += 1;
    const piece = [
      `$ ${trimmed}`,
      res.skipped ? "(exec noop — set TOOLRUNNER_EXEC_MODE=allowlist to run)" : `exit=${res.exitCode}`,
      clip(res.stdout, 2500),
      clip(res.stderr, 2500),
    ].join("\n");
    cmdLog = cmdLog ? `${cmdLog}\n\n${piece}` : piece;
  }
  onCounts(0, ce);
  return { cmdLog };
}
