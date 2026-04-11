# Devcord Multi-Agent

Multi-bot “engineering pod” scaffold for Discord: manifest-driven bots, `!task` thread creation, and hooks for OpenRouter-backed agents.

## Quick start

1. Copy [`.env.example`](./.env.example) to `.env` and set at least `TASK_CHANNEL_ID` plus every `tokenEnvKey` from your bot manifest (see [`config/bots.example.json`](./config/bots.example.json)).
2. Optionally set `UPDATES_CHANNEL_ID` for manager summary posts in your main channel.
3. Optionally set `QUESTION_ANSWER_CHANNEL_ID` (and `QUESTION_ANSWER_BOT_ID`, default `qa`) so the QA bot answers every user message in that text channel via OpenRouter.
4. Optionally copy the manifest to a new file and point `BOTS_MANIFEST_PATH` at it when you add more bots.
5. `npm install` then `npm run dev` (or `npm run build && npm start`).

Discord: enable **Message Content Intent** for each bot application that reads messages. Grant thread + send + history permissions in your task channel.

## Layout

- [`config/bots.example.json`](./config/bots.example.json) — bot roster (no secrets); exactly one bot must have `"handlesCommands": true`.
- [`src/discord/botRegistry.ts`](./src/discord/botRegistry.ts) — builds one `Client` per manifest entry.
- [`src/discord/handlers/messageCreate.ts`](./src/discord/handlers/messageCreate.ts) — `!task` routing and thread creation.
- [`src/orchestrator/taskPipeline.ts`](./src/orchestrator/taskPipeline.ts) — extend for Dev → QA → Manager flows.
- [`src/openrouter/client.ts`](./src/openrouter/client.ts) — OpenAI-compatible chat completions via OpenRouter.
