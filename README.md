# Devcord Multi-Agent

Multi-bot “engineering pod” scaffold for Discord: manifest-driven bots, `!task` thread creation, and hooks for OpenRouter-backed agents.

## Quick start

1. Copy [`.env.example`](./.env.example) to `.env` and set at least `TASK_CHANNEL_ID` plus every `tokenEnvKey` from your bot manifest (see [`config/bots.example.json`](./config/bots.example.json)).
2. Optionally set `UPDATES_CHANNEL_ID` for manager summary posts in your main channel.
3. Optionally set `QUESTION_ANSWER_CHANNEL_ID` (and `QUESTION_ANSWER_BOT_ID`, default `qa`) so the QA bot answers every user message in that text channel via OpenRouter. Set `QA_TRACE=1` temporarily to print every human guild message the QA bot receives (noisy, useful for debugging).
4. Optionally copy the manifest to a new file and point `BOTS_MANIFEST_PATH` at it when you add more bots.
5. `npm install` then `npm run dev` (or `npm run build && npm start`).

Discord: enable **Message Content Intent** for each bot application that reads messages. Grant thread + send + history permissions in your task channel.

OpenRouter: Dev/Manager defaults use **`openrouter/free`** so heavy work can use the free pool first. The QA bot defaults to **`openai/gpt-4o-mini`** (cheap paid, stable, avoids free-tier **429** thrash). Override with `OPENROUTER_MODEL_QA` (e.g. `google/gemini-2.5-flash-lite` for very low $/token on OpenRouter’s pricing page).

**Stretching ~\$5:** keep Q&A on a **small / mini / flash-lite** model, cap output tokens in `questionAnswer.ts`, keep history short (already last 10 messages), and put long codegen on **Dev** with a stronger model only when needed.

If the QA bot posts **twice**, you usually have **two bot processes** running (for example an old `npm run dev` plus a new one). Stop all of them, confirm only **one** terminal shows `[devcord] All bots logged in (pid=...)`, then start again. If you use `npm start`, run `npm run build` after changing code so `dist/` is not stale.

## Layout

- [`config/bots.example.json`](./config/bots.example.json) — bot roster (no secrets); exactly one bot must have `"handlesCommands": true`.
- [`src/discord/botRegistry.ts`](./src/discord/botRegistry.ts) — builds one `Client` per manifest entry.
- [`src/discord/handlers/messageCreate.ts`](./src/discord/handlers/messageCreate.ts) — `!task` routing and thread creation.
- [`src/orchestrator/taskPipeline.ts`](./src/orchestrator/taskPipeline.ts) — extend for Dev → QA → Manager flows.
- [`src/openrouter/client.ts`](./src/openrouter/client.ts) — OpenAI-compatible chat completions via OpenRouter.
