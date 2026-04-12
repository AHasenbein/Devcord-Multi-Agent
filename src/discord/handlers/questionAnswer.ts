import { join } from "node:path";
import { ChannelType, type GuildTextBasedChannel, type Message } from "discord.js";
import type { AppConfig } from "../../config/appConfig.js";
import { resolveModelForBot } from "../../config/botsManifest.js";
import { detectHighComputeIntent } from "../../config/highCompute.js";
import { qaMaxOutputTokens, qaOpenRouterTimeoutMs } from "../../config/pipelineBudgets.js";
import type { BotRegistry, RegisteredBot } from "../botRegistry.js";
import type { ChatMessage, OpenRouterClient } from "../../openrouter/client.js";
import type { LabSessionStore } from "../../state/labSessionStore.js";
import type { TaskRunStore } from "../../state/taskRunStore.js";
import type { ThreadStateStore } from "../../state/threadState.js";
import type { ToolRunner } from "../../tools/toolRunner.js";
import { sendAsBot } from "../taskThreadMessaging.js";
import type { MessageCreateOptions } from "discord.js";
import { clipText as clip } from "../../util/clipText.js";

const HISTORY_LIMIT = 10;
const MAX_DISCORD_CHARS = 1900;

/** Prevents double-replies if `MessageCreate` is registered more than once (e.g. hot reload + old process). */
const qaMessageDedupe = new Set<string>();

export type QuestionAnswerServices = {
  openRouter: OpenRouterClient;
  registry: BotRegistry;
  taskRuns: TaskRunStore;
  threadState: ThreadStateStore;
  toolRunner: ToolRunner;
  labSessions: LabSessionStore;
};

const SYSTEM_PROMPT_BASE = [
  "You are the Q&A bot for an engineering pod on Discord.",
  "Answer clearly in 2–5 short sentences unless the user explicitly asks for more depth, a list, or items on separate lines.",
  "A LIVE CONTEXT block is appended to your instructions on every message — it lists real bot identities and current task-run state from this host. Trust it for questions about which bot is which, whether SWE/Dev is busy, and what task text is associated with a run.",
  "SWE / Lead SWE / Dev-Bot refer to the same bot (manifest id usually `dev`). Lead-Bot / Manager is the manager bot. You are the QA bot.",
  "When THIS THREAD RUNTIME DETAIL is present, you are answering about that specific task thread — use it for frameworks (package.json), phase, workspace path, and TASK.md. If absent, you may still summarize from the global active-run list.",
  "RECENT COMPLETED PROJECTS (when present) lists finished tasks from this host, newest by last update first — use it for “what did we build last”, “what was the last project”, or what a past deliverable does. The first entry is the most recently completed work in saved state. Excerpts (TASK.md, README, index.html, and **source file excerpts** such as .js/.ts linked from the page or common entry paths) are read from disk on this host; treat them as factual.",
  "For “how does it work” / implementation questions about a past project, **base your answer on those excerpts** — summarize or quote what they show. If no source excerpt covers the detail, say the LIVE CONTEXT doesn’t include that file rather than guessing.",
  "If RECENT COMPLETED PROJECTS is absent, says none recorded, or a workspace is unreadable, say you don’t have that persisted state — do not invent product features, stacks, or prior projects.",
  "If the user asks the Manager to confirm something, say they should ask **Lead-Bot** in the **lab channel** (see LIVE CONTEXT for the channel id): Lead-Bot reads that channel; **Lead SWE** (dev bot) is who posts in **task threads** for builds and follow-ups.",
  "If LIVE CONTEXT shows no active runs, say no in-flight task appears in saved state (or the process just started) — recent completed projects may still be listed separately.",
  "Do not claim you read files or repositories beyond what LIVE CONTEXT provides.",
  "The ORCHESTRATION block explains host paths, tool-runner mode, and what each task **phase** means — use it for “what step are we on?” and why npm or preview might not run.",
  "When LAB SESSIONS (planning in lab channel) is present, it reflects saved lab-channel planner state (draft specs, awaiting a reply from Lead-Bot) — distinct from task-thread **TaskRun** rows.",
  "If LIVE CONTEXT shows **noop** tool mode or **paused** runs, explain those constraints instead of assuming commands ran.",
  "Within each line use normal English spacing (one space between words; space after punctuation before the next sentence — never run-ons like Texasis). When the user asks for items on different lines, a numbered list, or bullets, put each item on its own line.",
].join(" ");

/** When Q&A delegates to Lead SWE for programming questions in the dedicated Q&A channel. */
const DELEGATED_DEV_QA_SYSTEM = [
  "You are Lead SWE (SWE / Dev bot). You are answering in the pod’s Q&A text channel.",
  "The QA bot has already told the user they are looping you in — your message is the technical answer only.",
  "The user’s question is programming or computer science (code, algorithms, data structures, debugging, languages, APIs, tools).",
  "Answer ONLY the question in the user message below. Do not answer unrelated topics (e.g. do not dump prior examples like BST unless this question asks for them).",
  "Answer directly. Use fenced markdown code blocks when showing code. Be concise unless the question needs depth. If they ask for one item per line or a list, put each item on its own line.",
  "The LIVE CONTEXT block may list active tasks, RECENT COMPLETED PROJECTS (TASK.md, HTML, and **implementation file excerpts** from this host), and dependency hints. For questions about how the code works, answer from those excerpts; do not hand-wave to “the JavaScript file” if excerpts are present.",
].join(" ");

/** QA handoff line before Lead SWE answers. Override with QA_DELEGATE_HANDOFF using `{mention}` for the dev bot user id. */
function buildDelegateHandoffContent(devUserId: string | undefined): string {
  const tpl = process.env.QA_DELEGATE_HANDOFF?.trim();
  if (tpl && devUserId) {
    return tpl.replaceAll("{mention}", `<@${devUserId}>`).slice(0, 1900);
  }
  if (devUserId) {
    return `That's a programming question — let's ask **Lead SWE** <@${devUserId}> to answer it below.`;
  }
  return "That's a programming question — **Lead SWE** will reply next with the technical answer.";
}

function buildOrchestrationSection(services: QuestionAnswerServices): string {
  const root = services.toolRunner.getRoot();
  const mode = services.toolRunner.getMode();
  const modeHelp =
    mode === "noop"
      ? "Codegen may still write files, but **shell** steps (npm install, build, preview) are skipped unless you set allowlist."
      : "Allowlisted npm/npx/node/git may run under CODE_WORK_ROOT for installs and local preview.";
  return [
    `CODE_WORK_ROOT: \`${root}\``,
    `TOOLRUNNER_EXEC_MODE: **${mode}** — ${modeHelp}`,
    "Typical **task thread** pipeline: **dev_planning** (plan embed) → **qa_review** (QA embed) → Lead SWE **codegen** (JSON + optional commands) → local preview when allowlisted → **manager_wrapup** (handoff) → **done**.",
    "Roles: **Lead-Bot** (manager) handles **lab text channel** planning; **Lead SWE** (dev) posts implementation steps inside **task threads**; **!task** in the lab channel (command bot) starts a new thread and pipeline.",
    "Task-run **phase** glossary (from persisted task-runs):",
    "- **queued**: run row created; pipeline is starting.",
    "- **dev_planning**: Step 1 — implementation plan being generated in the thread.",
    "- **qa_review**: Step 2 posted; Step 3 codegen / preview may still be running before handoff (phase stays here until wrap-up).",
    "- **manager_wrapup**: Step 4 — handoff summary.",
    "- **done**: terminal complete. **paused** / **cancelled** are flags on the run (see active list).",
  ].join("\n");
}

function parseQaLabSessionsMax(): number {
  const n = Number.parseInt(process.env.QA_LAB_SESSIONS_MAX ?? "8", 10);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 30) : 8;
}

function parseQaReadmeExcerptChars(): number {
  const n = Number.parseInt(process.env.QA_README_EXCERPT_CHARS ?? "700", 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 10_000) : 700;
}

function buildLabSessionsSection(
  services: QuestionAnswerServices,
  guildId: string,
  labChannelId: string,
): string | undefined {
  const sessions = services.labSessions.listByLabChannel(guildId, labChannelId);
  if (sessions.length === 0) {
    return undefined;
  }
  const planning = sessions.filter((s) => s.phase === "planning").length;
  const active = sessions.filter((s) => s.phase === "active").length;
  const max = parseQaLabSessionsMax();
  const lines: string[] = [
    `Planning vs active: **${planning}** planning, **${active}** active (lab-sessions store on this host).`,
  ];
  for (const s of sessions.slice(0, max)) {
    const draft = clip(s.draftSpec, 120);
    lines.push(
      `- \`${s.sessionId}\` **${s.phase}** awaitingPlanningReply=${Boolean(s.awaitingPlanningReply)} activeThread=\`${s.activeThreadId ?? "—"}\` — ${draft || "(empty draft)"}`,
    );
  }
  if (sessions.length > max) {
    lines.push(`…and ${sessions.length - max} more session(s) not listed.`);
  }
  return lines.join("\n");
}

function taskPhaseExplanation(phase: string): string {
  switch (phase) {
    case "queued":
      return "Run is queued — the pipeline is starting.";
    case "dev_planning":
      return "Step 1/4: dev plan step — LLM drafting the implementation plan in this thread.";
    case "qa_review":
      return "Step 2/4 done or Step 3 in progress — QA review exists; codegen / preview may still be running before the handoff.";
    case "manager_wrapup":
      return "Step 4/4 — generating the handoff summary.";
    case "done":
      return "Run finished (or marked done).";
    default:
      return "Unknown phase label.";
  }
}

type LiveContextBlockOptions = {
  threadRuntimeDetail?: string;
  channelRunSnapshots?: string;
  recentCompletedDigest?: string;
  guildId?: string;
};

function buildLiveContextBlock(
  config: AppConfig,
  services: QuestionAnswerServices,
  opts: LiveContextBlockOptions = {},
): string {
  const { threadRuntimeDetail, channelRunSnapshots, recentCompletedDigest, guildId } = opts;
  const lines: string[] = [];
  lines.push(`Lab / task channel id: \`${config.env.TASK_CHANNEL_ID}\` (use !task and Manager planning here).`);
  lines.push("");
  lines.push("---");
  lines.push("ORCHESTRATION (this host — how the pod runs here):");
  lines.push(buildOrchestrationSection(services));
  lines.push("Bots (from manifest; tags are current if connected):");
  for (const { definition, client } of services.registry.listBots()) {
    const tag = client.user?.tag ?? "(client not ready)";
    lines.push(
      `- **${definition.displayName}** — manifest \`${definition.id}\`, Discord **${tag}**, roles: ${definition.roles.join(", ") || "—"}`,
    );
  }
  const active = services.taskRuns.listActiveRuns();
  if (active.length === 0) {
    lines.push("Active task runs (host persisted state): **none** — nothing in queued/dev_planning/qa_review/manager_wrapup that isn’t done or cancelled.");
  } else {
    lines.push(`Active task runs (${active.length}, from task-runs store on this host):`);
    const cap = 12;
    for (const run of active.slice(0, cap)) {
      const tr = services.threadState.getThread(run.threadId);
      const preview = clip(tr?.taskPreview ?? run.taskDescription, 220);
      const pause = run.paused ? "paused" : "running";
      lines.push(
        `- Thread \`${run.threadId}\`: phase **${run.phase}**, ${pause}, owner <@${run.ownerUserId}> — ${preview}`,
      );
    }
    if (active.length > cap) {
      lines.push(`…and ${active.length - cap} more (truncated).`);
    }
  }
  if (guildId) {
    const labSec = buildLabSessionsSection(services, guildId, config.env.TASK_CHANNEL_ID);
    if (labSec) {
      lines.push("");
      lines.push("---");
      lines.push("LAB SESSIONS (planning in lab channel — draft specs per user, from lab-sessions store):");
      lines.push(labSec);
    }
  }
  if (recentCompletedDigest?.trim()) {
    lines.push("");
    lines.push("---");
    lines.push("RECENT COMPLETED PROJECTS (newest first; authoritative for what was built on this host):");
    lines.push(recentCompletedDigest.trim());
  }
  if (channelRunSnapshots?.trim()) {
    lines.push("");
    lines.push("---");
    lines.push("ACTIVE RUN SNAPSHOTS (workspace hints for Q&A channel — up to a few in-flight runs):");
    lines.push(channelRunSnapshots.trim());
  }
  if (threadRuntimeDetail?.trim()) {
    lines.push("");
    lines.push("---");
    lines.push("THIS THREAD RUNTIME DETAIL (authoritative for the channel you are answering in):");
    lines.push(threadRuntimeDetail.trim());
  }
  return lines.join("\n");
}

/** Short lines for the global Q&A channel (multiple runs) — frameworks from package.json when present. */
async function buildActiveRunsChannelSnapshot(
  services: QuestionAnswerServices,
  maxRuns = 4,
): Promise<string | undefined> {
  const runs = services.taskRuns.listActiveRuns().slice(0, maxRuns);
  if (runs.length === 0) {
    return undefined;
  }
  const parts: string[] = [];
  for (const run of runs) {
    const tr = services.threadState.getThread(run.threadId);
    const head = `• \`${run.threadId}\` — **${run.phase}**${run.paused ? " (paused)" : ""} — ${clip(tr?.taskPreview ?? run.taskDescription, 160)}`;
    const lines: string[] = [head];
    const ws = run.workspacePath?.trim();
    if (ws) {
      try {
        const raw = await services.toolRunner.readText(`${ws}/package.json`);
        const parsed = JSON.parse(raw) as {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
        const names = Object.keys({ ...parsed.dependencies, ...parsed.devDependencies }).slice(0, 30);
        if (names.length > 0) {
          lines.push(`  package.json: ${names.join(", ")}`);
        }
      } catch {
        lines.push("  (no package.json yet)");
      }
    }
    parts.push(lines.join("\n"));
  }
  return parts.join("\n\n");
}

async function buildThreadRuntimeDetail(
  threadId: string,
  services: QuestionAnswerServices,
): Promise<string> {
  const lines: string[] = [];
  lines.push(`Thread id: \`${threadId}\``);
  const tr = services.threadState.getThread(threadId);
  if (tr) {
    lines.push(`Task preview: ${clip(tr.taskPreview, 900)}`);
    lines.push(`Participating bot ids: ${tr.participatingBotIds.join(", ") || "—"}`);
  } else {
    lines.push("Thread not in local thread-state store (unknown task metadata).");
  }

  const run = services.taskRuns.get(threadId);
  if (run) {
    lines.push(`Run phase: **${run.phase}** — ${taskPhaseExplanation(run.phase)}`);
    lines.push(`Pipeline step counter: **${run.stepCount}**`);
    lines.push(`Run last updated (host): ${new Date(run.updatedAt).toISOString()}`);
    lines.push(`Paused: ${run.paused ? "yes" : "no"}`);
    lines.push(`Cancelled: ${run.cancelled ? "yes" : "no"}`);
    lines.push(`Workspace path on host: \`${run.workspacePath ?? "(not set yet)"}\``);
    if (run.lastError) {
      lines.push(`Last error: ${clip(run.lastError, 400)}`);
    }
  } else {
    lines.push("No TaskRun row for this thread id yet.");
  }

  const ws = run?.workspacePath?.trim();
  if (ws) {
    try {
      const raw = await services.toolRunner.readText(`${ws}/package.json`);
      const parsed = JSON.parse(raw) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const deps = { ...parsed.dependencies, ...parsed.devDependencies };
      const names = Object.keys(deps);
      lines.push(
        `package.json — dependency names (${names.length}): ${names.slice(0, 50).join(", ") || "(none)"}`,
      );
    } catch {
      lines.push("No readable package.json in workspace (static site or not generated yet).");
    }
    try {
      const taskMd = await services.toolRunner.readText(`${ws}/TASK.md`);
      if (detectHighComputeIntent(taskMd)) {
        lines.push("TASK.md includes a **high compute** request (user asked for stronger/longer model work).");
      }
      lines.push(`TASK.md excerpt:\n${clip(taskMd, 2500)}`);
    } catch {
      lines.push("TASK.md missing or unreadable.");
    }
    try {
      const readme = await services.toolRunner.readText(join(ws, "README.md"));
      lines.push(`README.md excerpt:\n${clip(readme, parseQaReadmeExcerptChars())}`);
    } catch {
      /* optional */
    }

    let indexHtmlRaw: string | undefined;
    try {
      indexHtmlRaw = await services.toolRunner.readText(join(ws, "index.html"));
    } catch {
      indexHtmlRaw = undefined;
    }
    await appendWorkspaceImplementationExcerpts(services, ws, lines, {
      indexHtml: indexHtmlRaw,
      skipRelPaths: [],
    });
  }

  return lines.join("\n");
}

function parseRecentCompletedLimit(): number {
  const raw = process.env.QA_RECENT_COMPLETED_LIMIT?.trim();
  if (raw === "0") {
    return 0;
  }
  if (raw === undefined || raw === "") {
    return 3;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 50) : 3;
}

function parseProjectDigestMaxChars(): number {
  const raw = process.env.QA_PROJECT_DIGEST_MAX_CHARS?.trim();
  if (!raw) {
    return 8000;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 50_000) : 8000;
}

function parseImplScriptExcerptChars(): number {
  const raw = process.env.QA_IMPL_SCRIPT_EXCERPT_CHARS?.trim();
  if (!raw) {
    return 3500;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 20_000) : 3500;
}

function parseImplScriptMaxFiles(): number {
  const raw = process.env.QA_IMPL_SCRIPT_MAX_FILES?.trim();
  if (!raw) {
    return 5;
  }
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 12) : 5;
}

/** Common entry scripts when `<script src>` discovery misses (flat or src/ layout). */
const STATIC_IMPL_SCRIPT_CANDIDATES = [
  "script.js",
  "main.js",
  "app.js",
  "index.js",
  "src/index.js",
  "src/main.js",
  "src/app.js",
];

function normalizeHtmlScriptPath(src: string): string {
  const pathOnly = (src.split("?")[0] ?? src).split("#")[0] ?? src;
  let rel = pathOnly.trim().replace(/^\.\//, "");
  if (rel.startsWith("/")) {
    rel = rel.slice(1);
  }
  return rel;
}

/** Local script paths from `<script src="...">` (skips http(s), data, blob). */
function extractScriptSrcsFromHtml(html: string, max = 8): string[] {
  const out: string[] = [];
  const head = html.length > 200_000 ? html.slice(0, 200_000) : html;
  const re = /<script[^>]*\bsrc=["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(head)) !== null && out.length < max) {
    const src = m[1]?.trim();
    if (!src || /^https?:\/\//i.test(src) || src.startsWith("//")) {
      continue;
    }
    if (src.startsWith("data:") || src.startsWith("blob:")) {
      continue;
    }
    const rel = normalizeHtmlScriptPath(src);
    if (!/\.(js|mjs|cjs|jsx|tsx?)$/i.test(rel)) {
      continue;
    }
    if (!out.includes(rel)) {
      out.push(rel);
    }
  }
  return out;
}

async function appendWorkspaceImplementationExcerpts(
  services: QuestionAnswerServices,
  workspace: string,
  bodyLines: string[],
  options: { indexHtml?: string; skipRelPaths?: readonly string[] },
): Promise<void> {
  const perFile = parseImplScriptExcerptChars();
  const maxFiles = parseImplScriptMaxFiles();
  const skip = new Set(
    (options.skipRelPaths ?? []).map((p) => normalizeHtmlScriptPath(p.replace(/\\/g, "/"))),
  );

  const order: string[] = [];
  if (options.indexHtml) {
    for (const rel of extractScriptSrcsFromHtml(options.indexHtml)) {
      if (!skip.has(rel)) {
        order.push(rel);
      }
    }
  }
  for (const c of STATIC_IMPL_SCRIPT_CANDIDATES) {
    if (!skip.has(c) && !order.includes(c)) {
      order.push(c);
    }
  }

  let count = 0;
  for (const rel of order) {
    if (count >= maxFiles) {
      break;
    }
    if (skip.has(rel)) {
      continue;
    }
    try {
      const fullPath = join(workspace, rel);
      const raw = await services.toolRunner.readText(fullPath);
      bodyLines.push(`${rel} excerpt:\n${clip(raw, perFile)}`);
      skip.add(rel);
      count++;
    } catch {
      /* missing */
    }
  }
}

/**
 * Summarizes recently completed task runs and reads bounded excerpts from each workspace
 * (package.json, TASK.md, README, index.html or package "main", plus implementation scripts).
 */
async function buildRecentCompletedProjectsDigest(
  services: QuestionAnswerServices,
): Promise<string | undefined> {
  const limit = parseRecentCompletedLimit();
  if (limit === 0) {
    return undefined;
  }
  const totalCap = parseProjectDigestMaxChars();
  const runs = services.taskRuns.listRecentCompletedRuns(limit);
  if (runs.length === 0) {
    return clip(
      "No completed task runs in persisted state on this host (task-runs store), or none yet marked **done**.",
      totalCap,
    );
  }

  const blocks: string[] = [];
  for (const run of runs) {
    const tr = services.threadState.getThread(run.threadId);
    const preview = clip(tr?.taskPreview ?? run.taskDescription, 400);
    const header = `Completed run — thread \`${run.threadId}\` (last updated ${new Date(run.updatedAt).toISOString()})\nTask: ${preview}\nWorkspace: \`${run.workspacePath ?? "(not set)"}\``;
    const bodyLines: string[] = [header];

    const ws = run.workspacePath?.trim();
    if (!ws) {
      blocks.push(bodyLines.join("\n"));
      continue;
    }

    let indexHtmlRaw: string | undefined;
    const skipRelPaths: string[] = [];

    try {
      const rawPkg = await services.toolRunner.readText(join(ws, "package.json"));
      const pkg = JSON.parse(rawPkg) as {
        name?: string;
        description?: string;
        main?: string;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const depNames = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).slice(0, 25);
      bodyLines.push(
        `package.json — name: ${pkg.name ?? "(none)"}; description: ${clip(pkg.description ?? "(none)", 280)}`,
      );
      if (depNames.length > 0) {
        bodyLines.push(`package.json — dependencies (sample): ${depNames.join(", ")}`);
      }

      try {
        const taskMd = await services.toolRunner.readText(join(ws, "TASK.md"));
        bodyLines.push(`TASK.md excerpt:\n${clip(taskMd, 2200)}`);
      } catch {
        bodyLines.push("TASK.md: (missing or unreadable)");
      }

      try {
        const readme = await services.toolRunner.readText(join(ws, "README.md"));
        bodyLines.push(`README.md excerpt:\n${clip(readme, 1200)}`);
      } catch {
        /* optional */
      }

      let entryRead = false;
      try {
        indexHtmlRaw = await services.toolRunner.readText(join(ws, "index.html"));
        bodyLines.push(`index.html excerpt:\n${clip(indexHtmlRaw, 2000)}`);
        entryRead = true;
      } catch {
        /* no index.html */
      }
      if (!entryRead && pkg.main) {
        const mainRel = pkg.main.replace(/^\.\//, "");
        try {
          const mainPath = join(ws, mainRel);
          const entry = await services.toolRunner.readText(mainPath);
          bodyLines.push(`Entry (${pkg.main}) excerpt:\n${clip(entry, 2000)}`);
          skipRelPaths.push(mainRel);
        } catch {
          bodyLines.push(`Entry file (${pkg.main}): (missing or unreadable)`);
        }
      }

      await appendWorkspaceImplementationExcerpts(services, ws, bodyLines, {
        indexHtml: indexHtmlRaw,
        skipRelPaths,
      });
    } catch {
      try {
        const taskMd = await services.toolRunner.readText(join(ws, "TASK.md"));
        bodyLines.push(`TASK.md excerpt:\n${clip(taskMd, 2200)}`);
      } catch {
        bodyLines.push("TASK.md: (missing or unreadable)");
      }
      try {
        const readme = await services.toolRunner.readText(join(ws, "README.md"));
        bodyLines.push(`README.md excerpt:\n${clip(readme, 1200)}`);
      } catch {
        /* optional */
      }
      try {
        indexHtmlRaw = await services.toolRunner.readText(join(ws, "index.html"));
        bodyLines.push(`index.html excerpt (no package.json):\n${clip(indexHtmlRaw, 2000)}`);
      } catch {
        indexHtmlRaw = undefined;
        bodyLines.push("(no index.html — implementation excerpts may still come from script files below)");
      }

      await appendWorkspaceImplementationExcerpts(services, ws, bodyLines, {
        indexHtml: indexHtmlRaw,
        skipRelPaths: [],
      });
    }

    blocks.push(bodyLines.join("\n"));
  }

  return clip(blocks.join("\n\n---\n\n"), totalCap);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Discord message content max is 2000; split long answers into multiple posts. */
function chunkDiscordContent(text: string, max = 2000): string[] {
  if (text.length <= max) {
    return [text];
  }
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += max) {
    chunks.push(text.slice(i, i + max));
  }
  return chunks;
}

/**
 * Cheap gate: programming / CS questions go to the dev model in the Q&A channel.
 * Defaults to GENERAL on failure so the QA bot still answers.
 */
async function classifyProgrammingQuestionForDelegation(
  openRouter: OpenRouterClient,
  classifierModel: string,
  userLine: string,
): Promise<boolean> {
  try {
    const res = await openRouter.chatCompletion({
      model: classifierModel,
      temperature: 0,
      maxTokens: 8,
      timeoutMs: 30_000,
      messages: [
        {
          role: "system",
          content:
            "Reply with exactly one word. CODE if the user asks a programming, software engineering, or computer science question (code, algorithms, data structures, debugging, languages, frameworks, tools, complexity). GENERAL for everything else including bot roles, project status only, or non-technical chat.",
        },
        { role: "user", content: clip(userLine, 1500) },
      ],
    });
    const s = (res.content ?? "").trim().toUpperCase();
    return s.startsWith("CODE");
  } catch {
    return false;
  }
}

/**
 * Best-effort cleanup for small models that occasionally glue words / sentences.
 * Preserves newlines so lists and “one item per line” survive; only collapses horizontal whitespace per line.
 */
function normalizeAssistantSpacing(raw: string): string {
  let s = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  const collapseLine = (line: string): string =>
    line.replace(/[ \t\u00a0]+/g, " ").replace(/^\s+|\s+$/g, "");

  s = s
    .split("\n")
    .map((line) => collapseLine(line))
    .join("\n")
    .replace(/\n{5,}/g, "\n\n\n\n");

  // Common glued contractions from small / noisy models
  s = s.replace(/\bIdon['’]t\b/gi, "I don't");
  s = s.replace(/\bIwon['’]t\b/gi, "I won't");
  s = s.replace(/\bIcan['’]t\b/gi, "I can't");
  s = s.replace(/\bIcouldn['’]t\b/gi, "I couldn't");
  s = s.replace(/\bIdidn['’]t\b/gi, "I didn't");
  // Missing space after sentence punctuation: ".The" / "!You"
  s = s.replace(/([.!?])([A-Za-z])/g, "$1 $2");
  // Missing space after commas when glued to a letter: ",and"
  s = s.replace(/(,)([A-Za-z])/g, "$1 $2");
  // Missing space between a lowercase letter and a following capital (someRunOn splits)
  s = s.replace(/([a-z])([A-Z])/g, "$1 $2");
  // Common glue: "Texas is" rendered as "Texasis" (word + auxiliary) — only when it looks like Name+is.
  s = s.replace(/\b([A-Z][a-z]{4,})(is|are|was|were)\b/g, "$1 $2");

  s = s
    .split("\n")
    .map((line) => collapseLine(line))
    .join("\n")
    .trim();

  return s;
}

export type RunQuestionAnswerPipelineParams = {
  config: AppConfig;
  services: QuestionAnswerServices;
  qaBot: RegisteredBot;
  qaUserId: string;
  prompt: string;
  transcriptChannel: GuildTextBasedChannel;
  guildId: string;
  inQaChannel: boolean;
  inTrackedTaskThread: boolean;
  threadIdForDetail?: string;
  /** When set, user-facing replies use `message.reply` and delegated dev posts may thread. */
  sourceMessage?: Message;
  dedupeKey: string;
  /** Optional hook for voice TTS: receives the same user-visible answer text (delegation: dev answer). */
  onAnswerText?: (text: string) => Promise<void>;
  /**
   * Voice / STT path: do not post anything to the text channel — only the spoken question + LIVE CONTEXT
   * are sent to the model; user-visible output is via `onAnswerText` (e.g. TTS) only.
   */
  suppressQaTextOutput?: boolean;
};

/**
 * Shared Q&A OpenRouter path for text messages and voice transcripts.
 */
export async function runQuestionAnswerPipeline(params: RunQuestionAnswerPipelineParams): Promise<void> {
  const {
    config,
    services,
    qaBot,
    qaUserId,
    prompt,
    transcriptChannel,
    guildId,
    inQaChannel,
    inTrackedTaskThread,
    threadIdForDetail,
    sourceMessage,
    dedupeKey,
    onAnswerText,
    suppressQaTextOutput,
  } = params;

  const replyUser = async (text: string): Promise<void> => {
    if (suppressQaTextOutput) {
      return;
    }
    const clipped = clip(text, MAX_DISCORD_CHARS);
    if (sourceMessage) {
      await sourceMessage.reply(clipped);
    } else {
      await transcriptChannel.send(clipped);
    }
  };

  if (qaMessageDedupe.has(dedupeKey)) {
    console.warn("[qa] dedupe: skipping duplicate pipeline dispatch", { dedupeKey });
    return;
  }
  qaMessageDedupe.add(dedupeKey);
  if (qaMessageDedupe.size > 500) {
    qaMessageDedupe.clear();
  }

  try {
    if (!services.openRouter.isConfigured()) {
      if (suppressQaTextOutput) {
        console.warn("[qa] OpenRouter not configured (voice-only; not posting to channel)");
      } else {
        await replyUser(
          "**OpenRouter not configured** — set `OPENROUTER_API_KEY` in `.env` and restart the bot.",
        );
      }
      return;
    }

    const model = resolveModelForBot(qaBot.definition, process.env);
    console.log("[qa] calling OpenRouter", { model, dedupeKey, suppressQaTextOutput: Boolean(suppressQaTextOutput) });
    if (!suppressQaTextOutput) {
      await transcriptChannel.sendTyping();
    }

    let threadRuntimeDetail: string | undefined;
    if (inTrackedTaskThread && threadIdForDetail) {
      threadRuntimeDetail = await buildThreadRuntimeDetail(threadIdForDetail, services);
    }

    let channelRunSnapshots: string | undefined;
    if (inQaChannel && !inTrackedTaskThread) {
      channelRunSnapshots = await buildActiveRunsChannelSnapshot(services);
    }

    const recentCompletedDigest = await buildRecentCompletedProjectsDigest(services);

    const transcript: ChatMessage[] = [];
    if (!suppressQaTextOutput) {
      const recent = await transcriptChannel.messages.fetch({ limit: HISTORY_LIMIT });
      const ordered = [...recent.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);

      for (const m of ordered) {
        const text = m.content.trim();
        if (!text) {
          continue;
        }
        if (m.author.bot && m.author.id !== qaUserId) {
          continue;
        }
        const clippedMsg = clip(text, 2000);
        if (m.author.id === qaUserId) {
          transcript.push({ role: "assistant", content: clippedMsg });
        } else {
          transcript.push({
            role: "user",
            content: `${m.author.username}: ${clippedMsg}`,
          });
        }
      }
    }

    const live = buildLiveContextBlock(config, services, {
      threadRuntimeDetail,
      channelRunSnapshots,
      recentCompletedDigest,
      guildId,
    });
    const systemPrompt = clip(
      `${SYSTEM_PROMPT_BASE}\n\n---\nLIVE CONTEXT (authoritative for this host):\n${live}\n---`,
      14_000,
    );
    const messages: ChatMessage[] = suppressQaTextOutput
      ? [
          { role: "system", content: systemPrompt },
          { role: "user", content: clip(prompt, 8000) },
        ]
      : [{ role: "system", content: systemPrompt }, ...transcript];

    const delegateCodeEnabled =
      inQaChannel && !inTrackedTaskThread && process.env.QA_DELEGATE_CODE_QUESTIONS !== "0";
    const devBot = services.registry.getBot("dev");
    let delegateToDev = false;
    if (delegateCodeEnabled && devBot) {
      delegateToDev = await classifyProgrammingQuestionForDelegation(services.openRouter, model, prompt);
    }

    if (delegateToDev && devBot) {
      const devUserId = devBot.client.user?.id;
      if (!suppressQaTextOutput) {
        const handoff = buildDelegateHandoffContent(devUserId);
        if (sourceMessage) {
          await sourceMessage.reply({
            content: handoff,
            ...(devUserId ? { allowedMentions: { users: [devUserId] } } : {}),
          });
        } else {
          await transcriptChannel.send({
            content: handoff,
            ...(devUserId ? { allowedMentions: { users: [devUserId] } } : {}),
          });
        }
      }

      const devModel = resolveModelForBot(devBot.definition, process.env);
      const delegateMax = Math.min(
        4096,
        Math.max(256, Number.parseInt(process.env.QA_DELEGATE_MAX_TOKENS ?? "900", 10) || 900),
      );
      const devSystem = clip(
        `${DELEGATED_DEV_QA_SYSTEM}\n\n---\nLIVE CONTEXT (authoritative for this host):\n${live}\n---`,
        14_000,
      );
      const devMessages: ChatMessage[] = [
        { role: "system", content: devSystem },
        {
          role: "user",
          content: clip(`Answer this question only:\n\n${prompt}`, 6000),
        },
      ];
      const devRes = await services.openRouter.chatCompletion({
        model: devModel,
        messages: devMessages,
        temperature: 0.2,
        maxTokens: delegateMax,
        timeoutMs: qaOpenRouterTimeoutMs(),
      });
      const devText = devRes.content?.trim() ?? "";
      if (!devText) {
        console.warn("[qa] delegated dev model returned empty; falling back to QA", { dedupeKey });
      } else {
        const staggerMs = suppressQaTextOutput
          ? 0
          : Math.min(
              5000,
              Math.max(0, Number.parseInt(process.env.QA_DELEGATE_STAGGER_MS ?? "400", 10) || 400),
            );
        if (staggerMs > 0) {
          await delay(staggerMs);
        }
        const answer = normalizeAssistantSpacing(devText);
        if (!suppressQaTextOutput) {
          const chunks = chunkDiscordContent(clip(answer, 20_000));
          for (let i = 0; i < chunks.length; i++) {
            const opts: MessageCreateOptions = { content: chunks[i] };
            if (sourceMessage && i === 0) {
              opts.reply = { messageReference: sourceMessage };
            }
            await sendAsBot(services.registry, transcriptChannel.id, "dev", opts);
          }
        }
        console.log("[qa] handoff + dev reply (delegated)", {
          dedupeKey,
          devModel,
          answerLength: answer.length,
          staggerMs,
          voiceOnly: Boolean(suppressQaTextOutput),
        });
        if (onAnswerText) {
          await onAnswerText(answer);
        }
        return;
      }
    }

    const { content, raw } = await services.openRouter.chatCompletion({
      model,
      messages,
      temperature: 0.2,
      maxTokens: qaMaxOutputTokens(),
      timeoutMs: qaOpenRouterTimeoutMs(),
    });

    const stripped = content.trim();
    if (!stripped) {
      const firstChoice =
        raw &&
        typeof raw === "object" &&
        "choices" in raw &&
        Array.isArray((raw as { choices: unknown }).choices)
          ? (raw as { choices: Array<{ finish_reason?: string }> }).choices[0]
          : undefined;
      const finishReason = firstChoice?.finish_reason;
      console.warn("[qa] empty assistant content", { model, finishReason });
      if (!suppressQaTextOutput) {
        await replyUser(
          "No answer text returned — the model responded empty (often when overloaded or filtered). Try again in a few seconds, or ask a shorter question.",
        );
      }
      return;
    }

    const answer = clip(normalizeAssistantSpacing(stripped), MAX_DISCORD_CHARS);
    await replyUser(answer);
    if (onAnswerText) {
      await onAnswerText(answer);
    }
    console.log("[qa] replied", { dedupeKey, answerLength: answer.length, voiceOnly: Boolean(suppressQaTextOutput) });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error("[qa] OpenRouter or Discord reply failed", { dedupeKey, detail });
    if (!suppressQaTextOutput) {
      await replyUser(clip(`Q&A failed: ${detail}`, 2000));
    }
  } finally {
    qaMessageDedupe.delete(dedupeKey);
  }
}

export function createQuestionAnswerHandler(
  config: AppConfig,
  services: QuestionAnswerServices,
  qaBot: RegisteredBot,
): (message: Message) => Promise<void> {
  const qaChannelId = config.env.QUESTION_ANSWER_CHANNEL_ID;
  const enableTaskThreads = process.env.QA_TASK_THREADS !== "0";
  const threadPrefix = process.env.QA_THREAD_PREFIX ?? "?";

  if (!qaChannelId && !enableTaskThreads) {
    return async () => {};
  }

  const trace = process.env.QA_TRACE?.trim() === "1";

  return async (message: Message) => {
    // Must read after `client.login()` / `ready` — `user` is unset when handlers are registered.
    const qaUserId = qaBot.client.user?.id;

    if (trace && !message.author.bot && message.inGuild()) {
      console.log("[qa/trace] human guild message", {
        messageId: message.id,
        guildId: message.guildId,
        channelId: message.channelId,
        qaChannelId: qaChannelId ?? "(none)",
        contentLength: message.content.length,
      });
    }

    if (!qaUserId) {
      if (trace) {
        console.warn("[qa/trace] QA client user not ready yet; ignoring message", message.id);
      }
      return;
    }
    if (message.author.bot) {
      return;
    }
    if (!message.inGuild()) {
      return;
    }

    const inQaChannel = Boolean(qaChannelId && message.channelId === qaChannelId);
    const inTrackedTaskThread =
      enableTaskThreads &&
      message.channel.isThread() &&
      message.channel.parentId === config.env.TASK_CHANNEL_ID &&
      Boolean(services.threadState.getThread(message.channel.id));

    if (!inQaChannel && !inTrackedTaskThread) {
      return;
    }

    if (inTrackedTaskThread) {
      const mentioned = message.mentions.users.has(qaUserId);
      const prefixed =
        threadPrefix.length > 0 && message.content.trimStart().startsWith(threadPrefix);
      if (!mentioned && !prefixed) {
        return;
      }
    }

    if (!message.channel.isTextBased()) {
      return;
    }

    const preview = clip(message.content.replace(/\s+/g, " "), 120);
    console.log("[qa] message", {
      messageId: message.id,
      channelId: message.channelId,
      channelType: message.channel.type,
      inQaChannel,
      inTrackedTaskThread,
      authorId: message.author.id,
      authorTag: message.author.tag,
      contentLength: message.content.length,
      preview: preview || "(empty)",
    });

    if (inQaChannel && message.channel.type !== ChannelType.GuildText) {
      console.log("[qa] skip: Q&A channel must be a text channel", { channelType: message.channel.type });
      return;
    }

    let prompt = message.content.trim();
    const mentionRe = new RegExp(`<@!?${qaUserId}>`, "g");
    prompt = prompt.replace(mentionRe, "").replace(/\s+/g, " ").trim();
    if (inTrackedTaskThread && threadPrefix.length > 0 && prompt.startsWith(threadPrefix)) {
      prompt = prompt.slice(threadPrefix.length).trim();
    }
    if (!prompt) {
      if (inTrackedTaskThread && message.mentions.users.has(qaUserId)) {
        await message.reply({
          content:
            "Ask something specific — e.g. **?**what stack is this using? or add text after **@me**.",
        });
      } else {
        console.log(
          "[qa] skip: empty text after trim (often Message Content Intent off for this bot app)",
          { rawLength: message.content.length },
        );
      }
      return;
    }

    await runQuestionAnswerPipeline({
      config,
      services,
      qaBot,
      qaUserId,
      prompt,
      transcriptChannel: message.channel as GuildTextBasedChannel,
      guildId: message.guildId ?? "",
      inQaChannel,
      inTrackedTaskThread,
      threadIdForDetail: message.channel.isThread() ? message.channel.id : undefined,
      sourceMessage: message,
      dedupeKey: message.id,
    });
  };
}
