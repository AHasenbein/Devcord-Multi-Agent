import { Colors, EmbedBuilder } from "discord.js";
import type { AgentRunContext } from "../agents/types.js";
import { resolveDevModelForPipeline, resolveModelForBot } from "../config/botsManifest.js";
import { detectHighComputeIntent } from "../config/highCompute.js";
import {
  pipelineHandoffContentMaxChars,
  pipelineHandoffMaxTokens,
  pipelineQaContentMaxChars,
  pipelineQaMaxTokens,
  pipelineStepOpenRouterTimeoutMs,
} from "../config/pipelineBudgets.js";
import {
  manifestAuthorName,
  sendInTaskThread,
  sendTypingInTaskThread,
} from "../discord/taskThreadMessaging.js";
import {
  hasBuildScript,
  hasPackageJson,
  runNpmBuildIfPresent,
  runNpmInstall,
  startLocalStaticServer,
  stopPreviewForWorkspace,
} from "../tools/previewHost.js";
import { runDevCodegen } from "./devCodeLoop.js";
import { clipText as clip } from "../util/clipText.js";

function stepDelayMs(): number {
  return Math.min(
    5000,
    Math.max(0, Number.parseInt(process.env.STEP_DELAY_MS ?? "350", 10) || 350),
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitUntilRunnable(ctx: AgentRunContext, startedAt: number): Promise<"ok" | "cancelled" | "timeout"> {
  const parsedWall = Number(process.env.TASK_MAX_WALL_MS);
  const maxWallMs = Number.isFinite(parsedWall) && parsedWall > 0 ? parsedWall : 300_000;
  const run = ctx.taskRuns.get(ctx.taskThread.id);
  if (!run) {
    return "cancelled";
  }

  while (run.paused && !run.cancelled) {
    if (Date.now() - startedAt > maxWallMs) {
      return "timeout";
    }
    await sleep(400);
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
  contentMax = 1400,
  userContent?: string,
): Promise<string> {
  if (!ctx.openRouter.isConfigured()) {
    return "OpenRouter not configured. Using deterministic scaffold output for now.";
  }

  const res = await ctx.openRouter.chatCompletion({
    model,
    temperature: 0.2,
    maxTokens,
    timeoutMs: pipelineStepOpenRouterTimeoutMs(),
    messages: [
      {
        role: "system",
        content: roleInstruction,
      },
      {
        role: "user",
        content: userContent ?? `Task:\n${ctx.taskDescription}`,
      },
    ],
  });

  return clip(res.content || "No response content returned.", contentMax);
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
    const managerBotId = process.env.LAB_MANAGER_BOT_ID ?? "manager";

    const dev = ctx.registry.getBot("dev")?.definition;
    const qa = ctx.registry.getBot("qa")?.definition;
    const manager = ctx.registry.getBot(managerBotId)?.definition;

    const highCompute = detectHighComputeIntent(ctx.taskDescription);
    const devModel = resolveDevModelForPipeline(dev, process.env, highCompute);
    const qaModel = qa ? resolveModelForBot(qa, process.env) : "openai/gpt-4o-mini";
    const managerModel = manager ? resolveModelForBot(manager, process.env) : "openai/gpt-4o-mini";
    const devPlanMaxTokens = highCompute
      ? Math.min(
          4000,
          Math.max(
            400,
            Number.parseInt(process.env.DEV_PLAN_MAX_TOKENS_HIGH_COMPUTE ?? "900", 10) || 900,
          ),
        )
      : 300;

    try {
      await sendTypingInTaskThread(ctx.registry, ctx.taskThread.id, "dev");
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
        highCompute
          ? "You are Dev bot. The user asked for high compute: give a thorough implementation plan (5-8 bullets), risks, and the first coding milestone."
          : "You are Dev bot. Reply with a concise implementation plan in 3-6 bullets and include first coding milestone.",
        devPlanMaxTokens,
        highCompute ? 2500 : 1400,
      );
      await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Blurple)
            .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
            .setTitle("[Step 1/4] Dev plan")
            .setDescription(devPlan)
            .setFooter({
              text: `model=${devModel}${highCompute ? " · high compute" : ""}`,
            }),
        ],
      });

      await sleep(stepDelayMs());
      ctx.taskRuns.setPhase(ctx.taskThread.id, "qa_review");
      await ctx.taskRuns.persist();
      const gate2 = await waitUntilRunnable(ctx, startedAt);
      if (gate2 !== "ok") {
        await this.postTermination(ctx, gate2);
        return;
      }

      const qaUserPayload = [
        `Task:\n${ctx.taskDescription}`,
        `Dev implementation plan (Step 1 — review this against the task):\n${clip(devPlan, 6000)}`,
      ].join("\n\n");
      const qaReview = await maybeGenerate(
        ctx,
        qaModel,
        "You are QA bot. The block titled \"Dev implementation plan\" is the proposed approach. Review it against the task: concrete risks, improvements, and one test strategy. Reference the plan where relevant.",
        pipelineQaMaxTokens(),
        pipelineQaContentMaxChars(),
        qaUserPayload,
      );
      await sendInTaskThread(ctx.registry, ctx.taskThread.id, "qa", {
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Orange)
            .setAuthor({ name: manifestAuthorName(ctx.registry, "qa") })
            .setTitle("[Step 2/4] QA review")
            .setDescription(qaReview)
            .setFooter({ text: `model=${qaModel}` }),
        ],
      });

      await sleep(stepDelayMs());
      const gate3 = await waitUntilRunnable(ctx, startedAt);
      if (gate3 !== "ok") {
        await this.postTermination(ctx, gate3);
        return;
      }

      const codegen = await runDevCodegen(
        ctx,
        workspace,
        devModel,
        qaReview,
        () => waitUntilRunnable(ctx, startedAt),
        { highCompute },
      );
      if (codegen.aborted !== false) {
        await this.postTermination(ctx, codegen.aborted);
        return;
      }
      const { result: devResult } = codegen;
      const logExcerpt = clip(devResult.lastExecLog, 900);
      await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Blue)
            .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
            .setTitle("[Step 3/4] Dev codegen")
            .setDescription(
              devResult.filesWritten > 0 || devResult.commandsExecuted > 0
                ? `Wrote **${devResult.filesWritten}** file(s), ran **${devResult.commandsExecuted}** shell step(s), **${devResult.passesCompleted}** model pass(es).`
                : "Codegen finished with no files/commands this round (see thread messages above).",
            )
            .addFields(
              { name: "Workspace", value: `\`${workspace}\`` },
              { name: "Exec mode", value: ctx.toolRunner.getMode() },
              ...(logExcerpt
                ? [{ name: "Command log (trimmed)", value: logExcerpt }]
                : []),
            )
            .setFooter({
              text: `model=${devModel}${highCompute ? " · high compute" : ""}`,
            }),
        ],
      });

      const installTimeout = Math.min(
        600_000,
        Math.max(15_000, Number.parseInt(process.env.DEV_PREVIEW_INSTALL_TIMEOUT_MS ?? "300000", 10) || 300_000),
      );
      const buildTimeout = Math.min(
        600_000,
        Math.max(15_000, Number.parseInt(process.env.DEV_PREVIEW_BUILD_TIMEOUT_MS ?? "300000", 10) || 300_000),
      );

      if (ctx.toolRunner.getMode() === "noop") {
        await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.DarkButNotBlack)
              .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
              .setTitle("Local preview (skipped)")
              .setDescription(
                "Shell is in **noop** mode — no `npm install`, no local URL. Set **`TOOLRUNNER_EXEC_MODE=allowlist`** and restart the bot to enable installs and `http://127.0.0.1/...` preview on this machine.",
              ),
          ],
        });
      } else if (await hasPackageJson(workspace)) {
        await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Blurple)
              .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
              .setTitle("Local preview — npm install")
              .setDescription("Installing dependencies (can take a few minutes on first run)."),
          ],
        });
        const inst = await runNpmInstall(ctx.toolRunner, workspace, installTimeout);
        if (inst.exitCode !== 0 && !inst.skipped) {
          await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
            embeds: [
              new EmbedBuilder()
                .setColor(Colors.Orange)
                .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
                .setTitle("npm install")
                .setDescription(
                  `Install exited with code **${inst.exitCode}** — continuing if possible.`,
                ),
            ],
          });
        }
        if (await hasBuildScript(workspace)) {
          await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
            embeds: [
              new EmbedBuilder()
                .setColor(Colors.Blurple)
                .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
                .setTitle("Local preview — build")
                .setDescription("Running `npm run build` …"),
            ],
          });
          const build = await runNpmBuildIfPresent(ctx.toolRunner, workspace, buildTimeout);
          if (build.ran && build.exitCode !== 0 && !build.skipped) {
            await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
              embeds: [
                new EmbedBuilder()
                  .setColor(Colors.Orange)
                  .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
                  .setTitle("Build")
                  .setDescription(
                    `Build exited with code **${build.exitCode}** — serving whatever exists (e.g. static files).`,
                  ),
              ],
            });
          }
        }
        await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Green)
              .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
              .setTitle("Local preview — static server")
              .setDescription("Starting `npx serve` — next message will include the **127.0.0.1** URL."),
          ],
        });
        const preview = await startLocalStaticServer(ctx.toolRunner, workspace, ctx.taskThread.id);
        if (preview.ok) {
          await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
            embeds: [
              new EmbedBuilder()
                .setColor(Colors.Green)
                .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
                .setTitle("Open in your browser (this PC)")
                .setDescription(
                  `**${preview.url}**\nServing \`${preview.serveDir}\` from the bot’s workspace.\nOnly works on the machine running the bot (not from your phone on cellular).`,
                ),
            ],
          });
        } else {
          await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
            embeds: [
              new EmbedBuilder()
                .setColor(Colors.Red)
                .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
                .setTitle("Local preview failed")
                .setDescription(preview.reason),
            ],
          });
        }
      } else {
        await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Green)
              .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
              .setTitle("Local preview — static server")
              .setDescription(
                "No `package.json` — serving the workspace as static files (e.g. `index.html`).",
              ),
          ],
        });
        const preview = await startLocalStaticServer(ctx.toolRunner, workspace, ctx.taskThread.id);
        if (preview.ok) {
          await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
            embeds: [
              new EmbedBuilder()
                .setColor(Colors.Green)
                .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
                .setTitle("Open in your browser (this PC)")
                .setDescription(
                  `**${preview.url}**\nServing \`${preview.serveDir}\` from the bot’s workspace.`,
                ),
            ],
          });
        } else {
          await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
            embeds: [
              new EmbedBuilder()
                .setColor(Colors.Red)
                .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
                .setTitle("Local preview failed")
                .setDescription(preview.reason),
            ],
          });
        }
      }

      await sleep(stepDelayMs());
      ctx.taskRuns.setPhase(ctx.taskThread.id, "manager_wrapup");
      await ctx.taskRuns.persist();
      const gate4 = await waitUntilRunnable(ctx, startedAt);
      if (gate4 !== "ok") {
        await this.postTermination(ctx, gate4);
        return;
      }

      const handoffUserPayload = [
        `Task:\n${ctx.taskDescription}`,
        `Codegen: **${devResult.filesWritten}** file(s) written, **${devResult.commandsExecuted}** shell step(s), **${devResult.passesCompleted}** model pass(es).`,
        `Workspace: \`${workspace}\``,
        devResult.lastExecLog.trim()
          ? `Command log (trimmed):\n${clip(devResult.lastExecLog, 3500)}`
          : "(No shell output recorded.)",
      ].join("\n\n");
      const wrap = await maybeGenerate(
        ctx,
        managerModel,
        "You are Lead SWE. Summarize what was built, the current state of the project, and concrete next actions. Use the codegen stats and command log below — do not invent files or commands that are not reflected there.",
        pipelineHandoffMaxTokens(),
        pipelineHandoffContentMaxChars(),
        handoffUserPayload,
      );
      await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Gold)
            .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
            .setTitle("[Step 4/4] Handoff summary")
            .setDescription(wrap)
            .setFooter({ text: `model=${managerModel}` }),
        ],
      });

      ctx.taskRuns.setPhase(ctx.taskThread.id, "done");
      await ctx.taskRuns.persist();
      await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Green)
            .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
            .setTitle("Task run complete")
            .setDescription(
              "Status updates in this thread are paused until you ask for more work. **@Lead SWE** here for a follow-up, or use `!task` in the lab channel for a new project.",
            ),
        ],
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      ctx.taskRuns.markError(ctx.taskThread.id, detail);
      ctx.taskRuns.setPhaseQuiet(ctx.taskThread.id, "done");
      await ctx.taskRuns.persist();
      await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Red)
            .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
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
      await stopPreviewForWorkspace(ctx.taskRuns.get(threadId)?.workspacePath);
    }
    return ok;
  }

  /**
   * When the user @mentions Lead SWE in a task thread with a follow-up (feature / fix).
   */
  async applyFeatureRequest(ctx: AgentRunContext, featureText: string): Promise<void> {
    let run = ctx.taskRuns.get(ctx.taskThread.id);
    const threadRec = ctx.threadState.getThread(ctx.taskThread.id);
    if (!run && threadRec) {
      ctx.taskRuns.start(ctx.taskThread.id, threadRec.ownerId, threadRec.taskPreview);
      const workspace = await ctx.toolRunner.initTaskWorkspace(ctx.taskThread.id);
      ctx.taskRuns.setWorkspace(ctx.taskThread.id, workspace);
      await ctx.taskRuns.persist();
      run = ctx.taskRuns.get(ctx.taskThread.id);
    }

    if (!run || run.cancelled) {
      await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Red)
            .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
            .setTitle("Can't add a change")
            .setDescription("This task run isn't active or was cancelled."),
        ],
      });
      return;
    }

    const reopenStatusForFollowUp = run.phase === "done";
    if (reopenStatusForFollowUp) {
      ctx.taskRuns.setPhaseQuiet(ctx.taskThread.id, "dev_planning");
      await ctx.taskRuns.persist();
    }

    await sendTypingInTaskThread(ctx.registry, ctx.taskThread.id, "dev");

    const workspace =
      run.workspacePath ?? (await ctx.toolRunner.initTaskWorkspace(ctx.taskThread.id));
    ctx.taskRuns.setWorkspace(ctx.taskThread.id, workspace);
    await ctx.taskRuns.persist();

    const append = `\n\n## @Lead SWE follow-up (${new Date().toISOString()})\n${featureText}\n`;
    const taskMdPath = `${workspace}/TASK.md`;
    try {
      const prev = await ctx.toolRunner.readText(taskMdPath);
      await ctx.toolRunner.writeText(taskMdPath, prev + append);
    } catch {
      await ctx.toolRunner.writeText(
        taskMdPath,
        `# Task\n\n${ctx.taskDescription}${append}`,
      );
    }

    const dev = ctx.registry.getBot("dev")?.definition;
    const highCompute = detectHighComputeIntent(featureText);
    const devModel = resolveDevModelForPipeline(dev, process.env, highCompute);
    let featPasses = Math.min(
      3,
      Math.max(1, Number.parseInt(process.env.DEV_FEATURE_CODE_PASSES ?? "1", 10) || 1),
    );
    if (highCompute) {
      const hc = Number.parseInt(process.env.DEV_FEATURE_CODE_PASSES_HIGH_COMPUTE ?? "", 10);
      featPasses = Number.isFinite(hc) && hc >= 1
        ? Math.min(3, hc)
        : Math.min(3, Math.max(featPasses, 2));
    }

    const featureStart = Date.now();
    const codegen = await runDevCodegen(
      ctx,
      workspace,
      devModel,
      "Follow-up via @mention — minimal change; keep the rest working.",
      () => waitUntilRunnable(ctx, featureStart),
      { taskAugment: featureText, maxPasses: featPasses, highCompute },
    );

    if (codegen.aborted !== false) {
      if (reopenStatusForFollowUp) {
        ctx.taskRuns.setPhaseQuiet(ctx.taskThread.id, "done");
        await ctx.taskRuns.persist();
      }
      await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.DarkOrange)
            .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
            .setTitle("Follow-up pass stopped")
            .setDescription(
              codegen.aborted === "cancelled" ? "Task was cancelled." : "Timed out during this pass.",
            ),
        ],
      });
      return;
    }

    const r = codegen.result;
    const logExcerpt = clip(r.lastExecLog, 900);
    await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
      embeds: [
        new EmbedBuilder()
          .setColor(Colors.Blurple)
          .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
          .setTitle("@mention follow-up")
          .setDescription(
            `Passes **${r.passesCompleted}**, files **${r.filesWritten}**, shell steps **${r.commandsExecuted}**.`,
          )
          .addFields(
            ...(logExcerpt
              ? [{ name: "Command log (trimmed)", value: logExcerpt }]
              : []),
          ),
      ],
    });

    if (reopenStatusForFollowUp) {
      ctx.taskRuns.setPhaseQuiet(ctx.taskThread.id, "done");
      await ctx.taskRuns.persist();
      await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Green)
            .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
            .setTitle("Follow-up complete")
            .setDescription(
              "Status updates are paused again until the next **@Lead SWE** request.",
            ),
        ],
      });
    }
  }

  private async postTermination(ctx: AgentRunContext, reason: "cancelled" | "timeout"): Promise<void> {
    ctx.taskRuns.setPhaseQuiet(ctx.taskThread.id, "done");
    await ctx.taskRuns.persist();
    await sendInTaskThread(ctx.registry, ctx.taskThread.id, "dev", {
      embeds: [
        new EmbedBuilder()
          .setColor(reason === "cancelled" ? Colors.Red : Colors.DarkOrange)
          .setAuthor({ name: manifestAuthorName(ctx.registry, "dev") })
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
