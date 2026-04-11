import { Colors, EmbedBuilder } from "discord.js";
import type { AgentRunContext } from "../agents/types.js";
import { buildBehaviorsForManifest } from "../agents/pipelineBehaviors.js";
import { resolveModelForBot } from "../config/botsManifest.js";

/**
 * Coordinates multi-bot activity for a single user task.
 * Replace stub steps with real LLM calls + Discord reply flows.
 */
export class TaskPipeline {
  async onTaskCreated(ctx: AgentRunContext): Promise<void> {
    const behaviors = buildBehaviorsForManifest(ctx.registry.getManifest());

    for (const { client, definition } of ctx.registry.listBots()) {
      if (!definition.postThreadStub) {
        continue;
      }

      const persona = behaviors.get(definition.id)?.persona;
      const model = resolveModelForBot(definition, process.env);

      const embed = new EmbedBuilder()
        .setColor(Colors.Blurple)
        .setAuthor({ name: definition.displayName })
        .setTitle("Pod online")
        .setDescription(
          definition.handlesCommands
            ? "Task thread is live. Wire LLM calls in `TaskPipeline` to post real implementation plans here."
            : "Standing by in this thread. Scaffold stub — expand in `src/agents/` and `src/orchestrator/`.",
        )
        .setFooter({
          text: [persona ? `persona=${persona}` : null, `botId=${definition.id}`, `model=${model}`]
            .filter(Boolean)
            .join(" | "),
        });

      const channel = await client.channels.fetch(ctx.taskThread.id);
      if (!channel?.isThread()) {
        continue;
      }
      await channel.send({ embeds: [embed] });
    }
  }
}
