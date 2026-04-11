import { Colors, EmbedBuilder, type Message } from "discord.js";
import type { AppConfig } from "../config/appConfig.js";
import { resolveModelForBot } from "../config/botsManifest.js";
import type { BotRegistry } from "../discord/botRegistry.js";
import { sendAsBot } from "../discord/taskThreadMessaging.js";
import type { OpenRouterClient } from "../openrouter/client.js";
import type { LabSessionStore, LabSession } from "../state/labSessionStore.js";
import type { TaskRunStore } from "../state/taskRunStore.js";

function clip(text: string, max = 1500): string {
  const t = text.trim();
  if (t.length <= max) {
    return t;
  }
  return `${t.slice(0, max - 1)}...`;
}

function buildDigest(messages: Message[]): string {
  return messages.map((m) => `${m.id}:${m.editedTimestamp ?? 0}`).join("|");
}

function chooseTargetChannelId(config: AppConfig, session: LabSession): string {
  const targetMode = config.env.MANAGER_STATUS_TARGET ?? "updates";
  if (targetMode === "updates" && config.env.UPDATES_CHANNEL_ID) {
    return config.env.UPDATES_CHANNEL_ID;
  }
  return session.labChannelId;
}

async function summarizeThread(
  openRouter: OpenRouterClient,
  model: string,
  messages: Message[],
): Promise<string> {
  const ordered = [...messages].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  const transcript = ordered
    .map((m) => `${m.author.username}: ${clip(m.content || "(non-text message)", 250)}`)
    .join("\n");

  const result = await openRouter.chatCompletion({
    model,
    temperature: 0.2,
    maxTokens: 180,
    messages: [
      {
        role: "system",
        content:
          "You are an engineering manager. Summarize progress in 2-3 concise bullets. Include current state and next step.",
      },
      {
        role: "user",
        content: `Recent thread activity:\n${transcript || "(none)"}`,
      },
    ],
  });

  return clip(result.content || "No major changes since last update.", 1200);
}

export class ManagerStatusScheduler {
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    private readonly registry: BotRegistry,
    private readonly config: AppConfig,
    private readonly sessions: LabSessionStore,
    private readonly openRouter: OpenRouterClient,
    private readonly taskRuns: TaskRunStore,
  ) {}

  start(): void {
    const intervalMs = this.config.env.MANAGER_STATUS_INTERVAL_MS;
    if (intervalMs <= 0) {
      console.log("[manager-status] disabled: MANAGER_STATUS_INTERVAL_MS <= 0");
      return;
    }

    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    this.timer.unref();

    console.log(`[manager-status] started interval=${intervalMs}ms`);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private async tick(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;

    try {
      const managerBotId = this.config.env.LAB_MANAGER_BOT_ID ?? "manager";
      const managerBot = this.registry.getBot(managerBotId);
      if (!managerBot) {
        return;
      }

      const managerClient = managerBot.client;
      const statusModel =
        this.config.env.OPENROUTER_MODEL_MANAGER_STATUS ||
        resolveModelForBot(managerBot.definition, process.env);

      const active = this.sessions.listActive().filter((s) => Boolean(s.activeThreadId));
      for (const session of active) {
        if (!session.activeThreadId) {
          continue;
        }

        const thread = await managerClient.channels.fetch(session.activeThreadId);
        if (!thread?.isThread()) {
          continue;
        }

        const run = this.taskRuns.get(session.activeThreadId);
        if (!run || run.cancelled || run.phase === "done") {
          continue;
        }

        const recent = await thread.messages.fetch({ limit: 10 });
        const list = [...recent.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
        const digest = buildDigest(list);
        if (session.lastStatusDigest === digest) {
          continue;
        }

        const targetChannelId = chooseTargetChannelId(this.config, session);
        const target = await managerClient.channels.fetch(targetChannelId);
        if (!target?.isTextBased() || !target.isSendable()) {
          continue;
        }

        let summary = "No major changes since last update.";
        if (this.openRouter.isConfigured()) {
          summary = await summarizeThread(this.openRouter, statusModel, list);
        }

        const embed = new EmbedBuilder()
          .setColor(Colors.Gold)
          .setTitle("Manager status update")
          .setDescription(summary)
          .addFields({ name: "Thread", value: `${thread}` })
          .setFooter({ text: `threadId=${thread.id}` })
          .setTimestamp(new Date());

        const payload = { embeds: [embed] };
        await sendAsBot(this.registry, thread.id, managerBotId, payload);
        if (target.id !== thread.id) {
          await sendAsBot(this.registry, target.id, managerBotId, payload);
        }

        this.sessions.upsert({
          ...session,
          updatedAt: new Date().toISOString(),
          lastStatusAt: new Date().toISOString(),
          lastStatusDigest: digest,
        });
      }

      await this.sessions.persist();
    } catch (err) {
      console.error("[manager-status] tick failed", err);
    } finally {
      this.running = false;
    }
  }
}
