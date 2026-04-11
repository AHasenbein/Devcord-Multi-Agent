import { Colors, EmbedBuilder } from "discord.js";
import type { AgentRunContext } from "../agents/types.js";
import { resolveModelForBot } from "../config/botsManifest.js";

const STEP_DELAY_MS = 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clip(text: string, max = 1600): string {
  const t = text.trim();
  if (t.length <= max) {
    return t;
  }
  return `${t.slice(0, max - 1)}...`;
}

async function waitUntilRunnable(ctx: AgentRunContext, startedAt: number): Promise<"ok" | "cancelled" | "timeout"> {
  const maxWallMs = ctx.registry.getManifest() ? (process.env.TASK_MAX_WALL_MS ? Number(process.env.TASK_MAX_WALL_MS) : 300_000) : 300_000;
  const run = ctx.taskRuns.get(ctx.taskThread.id);
  if (!run) {
    return "cancelled";
  }

  while (run.paused && !run.cancelled) {
    if (Date.now() - startedAt > maxWallMs) {
      return "timeout";
    }
    await sleep(800);
  }

  if (run.cancelled) {
    return "cancelled";
  }
  if (Date.now() - startedAt > maxWallMs) {
    return "timeout";
  }
  return "ok";
}

async function maybeGenerate(
  ctx: AgentRunContext,
  model: string,
  roleInstruction: string,
  maxTokens: number,
): Promise<string> {
  if (!ctx.openRouter.isConfigured()) {
    return "OpenRouter not configured. Using deterministic scaffold output for now.";
  }

  const res = await ctx.openRouter.chatCompletion({
    model,
    temperature: 0.2,
    maxTokens,
    messages: [
      {
        role: "system",
        content: roleInstruction,
      },
      {
        role: "user",
        content: `Task: ${ctx.taskDescription}`,
      },
    ],
  });

  return clip(res.content || "No response content returned.", 1400);
}

/**
 * Phase 2-style structured thread workflow (bounded, observable, controllable).
 */
export class TaskPipeline {
  async onTaskCreated(ctx: AgentRunContext): Promise<void> {
    const startedAt = Date.now();
    const run = ctx.taskRuns.start(ctx.taskThread.id, ctx.taskThread.ownerId ?? "unknown", ctx.taskDescription);
    await ctx.taskRuns.persist();

    const workspace = await ctx.toolRunner.initTaskWorkspace(ctx.taskThread.id);
    ctx.taskRuns.setWorkspace(ctx.taskThread.id, workspace);
    await ctx.taskRuns.persist();
    await ctx.toolRunner.writeText(
      `${workspace}/TASK.md`,
      `# Task\n\n${ctx.taskDescription}\n\nCreated: ${new Date().toISOString()}\n`,
    );

    const stepLimit = Number.parseInt(process.env.TASK_MAX_STEPS ?? "40", 10);

    const dev = ctx.registry.getBot("dev")?.definition;
    const qa = ctx.registry.getBot("qa")?.definition;
    const manager = ctx.registry.getBot(process.env.LAB_MANAGER_BOT_ID ?? "manager")?.definition;

    const devModel = dev ? resolveModelForBot(dev, process.env) : "openrouter/free";
    const qaModel = qa ? resolveModelForBot(qa, process.env) : "openrouter/free";
    const managerModel = manager ? resolveModelForBot(manager, process.env) : "openrouter/free";

    try {
      if (run.stepCount > stepLimit) {
        throw new Error(`Task exceeded step budget (${stepLimit}) before start`);
      }

      ctx.taskRuns.setPhase(ctx.taskThread.id, "dev_planning");
      await ctx.taskRuns.persist();
      const gate1 = await waitUntilRunnable(ctx, startedAt);
      if (gate1 !== "ok") {
        await this.postTermination(ctx, gate1);
        return;
      }

      const devPlan = await maybeGenerate(
        ctx,
        devModel,
        "You are Dev bot. Reply with a concise implementation plan in 3-6 bullets and include first coding milestone.",
        300,
      );
      await ctx.taskThread.send({
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Blurple)
            .setAuthor({ name: "Lead SWE" })
            .setTitle("[Step 1/4] Dev plan")
            .setDescription(devPlan)
            .setFooter({ text: `model=${devModel}` }),
        ],
      });

      await sleep(STEP_DELAY_MS);
      ctx.taskRuns.setPhase(ctx.taskThread.id, "qa_review");
      await ctx.taskRuns.persist();
      const gate2 = await waitUntilRunnable(ctx, startedAt);
      if (gate2 !== "ok") {
        await this.postTermination(ctx, gate2);
        return;
      }

      const qaReview = await maybeGenerate(
        ctx,
        qaModel,
        "You are QA bot. Review the proposed implementation and return: risks, improvements, and one test strategy.",
        260,
      );
      await ctx.taskThread.send({
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Orange)
            .setAuthor({ name: "QA-BOT" })
            .setTitle("[Step 2/4] QA review")
            .setDescription(qaReview)
            .setFooter({ text: `model=${qaModel}` }),
        ],
      });

      await sleep(STEP_DELAY_MS);
      const gate3 = await waitUntilRunnable(ctx, startedAt);
      if (gate3 !== "ok") {
        await this.postTermination(ctx, gate3);
        return;
      }

      const toolResult = await ctx.toolRunner.exec("npm -v", workspace, 8_000);
      const devUpdate = toolResult.skipped
        ? "ToolRunner is in noop mode. Execution commands are scaffolded but not yet running real build commands."
        : `Tool check ran successfully (exit=${toolResult.exitCode}).`;
      await ctx.taskThread.send({
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Blue)
            .setAuthor({ name: "Lead SWE" })
            .setTitle("[Step 3/4] Dev execution update")
            .setDescription(devUpdate)
            .addFields(
              { name: "Workspace", value: `\`${workspace}\`` },
              { name: "Exec mode", value: ctx.toolRunner.getMode() },
            ),
        ],
      });

      await sleep(STEP_DELAY_MS);
      ctx.taskRuns.setPhase(ctx.taskThread.id, "manager_wrapup");
      await ctx.taskRuns.persist();
      const gate4 = await waitUntilRunnable(ctx, startedAt);
      if (gate4 !== "ok") {
        await this.postTermination(ctx, gate4);
        return;
      }

      const wrap = await maybeGenerate(
        ctx,
        managerModel,
        "You are Manager bot. Provide a short handoff summary with current state and next actions.",
        220,
      );
      await ctx.taskThread.send({
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Gold)
            .setAuthor({ name: "Lead-Bot" })
            .setTitle("[Step 4/4] Manager handoff")
            .setDescription(wrap)
            .setFooter({ text: `model=${managerModel}` }),
        ],
      });

      ctx.taskRuns.setPhase(ctx.taskThread.id, "done");
      await ctx.taskRuns.persist();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      ctx.taskRuns.markError(ctx.taskThread.id, detail);
      await ctx.taskRuns.persist();
      await ctx.taskThread.send({
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Red)
            .setTitle("Task pipeline error")
            .setDescription(clip(detail, 3500)),
        ],
      });
    }
  }

  async pause(threadId: string, _byUserId: string, ctx: AgentRunContext): Promise<boolean> {
    const ok = ctx.taskRuns.pause(threadId);
    if (ok) {
      await ctx.taskRuns.persist();
    }
    return ok;
  }

  async resume(threadId: string, _byUserId: string, ctx: AgentRunContext): Promise<boolean> {
    const ok = ctx.taskRuns.resume(threadId);
    if (ok) {
      await ctx.taskRuns.persist();
    }
    return ok;
  }

  async cancel(threadId: string, byUserId: string, reason: string, ctx: AgentRunContext): Promise<boolean> {
    if (!ctx.taskRuns.get(threadId)) {
      // If process restarted, reconstruct a minimal run record so controls still work.
      ctx.taskRuns.start(threadId, byUserId, ctx.taskDescription || "Recovered task run");
    }
    const ok = ctx.taskRuns.cancel(threadId, `${reason} (by ${byUserId})`);
    if (ok) {
      await ctx.taskRuns.persist();
    }
    return ok;
  }

  private async postTermination(ctx: AgentRunContext, reason: "cancelled" | "timeout"): Promise<void> {
    await ctx.taskThread.send({
      embeds: [
        new EmbedBuilder()
          .setColor(reason === "cancelled" ? Colors.Red : Colors.DarkOrange)
          .setTitle(reason === "cancelled" ? "Task cancelled" : "Task timed out")
          .setDescription(
            reason === "cancelled"
              ? "This task was cancelled via control command."
              : "Task exceeded wall-clock budget before completion.",
          ),
      ],
    });
  }
}
