# Devcord Multi-Agent

Multi-bot “engineering pod” scaffold for Discord: manifest-driven bots, `!task` thread creation, and hooks for OpenRouter-backed agents.

## Quick start

1. Copy [`.env.example`](./.env.example) to `.env` and set at least `TASK_CHANNEL_ID` plus every `tokenEnvKey` from your bot manifest (see [`config/bots.example.json`](./config/bots.example.json)).
2. Optionally set `UPDATES_CHANNEL_ID` for manager summary posts in your main channel.
3. Optionally set `QUESTION_ANSWER_CHANNEL_ID` (and `QUESTION_ANSWER_BOT_ID`, default `qa`) so the QA bot answers every user message in that text channel via OpenRouter. Set `QA_TRACE=1` temporarily to print every human guild message the QA bot receives (noisy, useful for debugging).
4. Manager lab orchestration defaults: `LAB_MANAGER_BOT_ID=manager`, trigger mode `mention_or_phrase`, phrase prefix `hey manager`, status every 60s (`MANAGER_STATUS_INTERVAL_MS`) to `UPDATES_CHANNEL_ID` (or lab if unset/target=lab).
5. Phase 3 scaffold defaults: if `CODE_WORK_ROOT` is unset, task files go under **`~/Desktop/DevcordTasks`** (override with `CODE_WORK_ROOT`). Also `TOOLRUNNER_EXEC_MODE=noop`, `TASK_MAX_WALL_MS=300000`, `TASK_MAX_STEPS=40`.
6. Runtime control persistence files include `state.json`, `lab-sessions.json`, and `task-runs.json` (all local, gitignored by default).
7. Optionally copy the manifest to a new file and point `BOTS_MANIFEST_PATH` at it when you add more bots.
8. `npm install` then `npm run dev` (or `npm run build && npm start`).

Discord: enable **Message Content Intent** for each bot application that reads messages. If you use voice Q&A, also enable **Guild Voice States** on the QA bot application. Grant thread + send + history permissions in your task channel.

### Voice Q&A (optional, Mac host)

Set `QA_VOICE_ENABLED=1`, `QA_WHISPER_BIN`, and `QA_WHISPER_MODEL`. By default (`QA_VOICE_AUTO_JOIN` unset or not `0`), **any message you send in `QUESTION_ANSWER_CHANNEL_ID` while you are in a voice channel** makes the bot join that call (no `!qa-voice join` required). You can still use `!qa-voice` / `!qa-voice leave` in that same text channel (not in a thread). **FFmpeg** must be on `PATH` (for TTS encoding). Install a local **whisper.cpp**-compatible CLI and a **ggml** model; point env vars at them. The bot uses **Guild Voice States** intent and needs **Connect** + **Speak** (and **Use Voice Activity** if your server uses related permission checks) in the target voice channel. **TTS:** default on Mac is **`say`** (robotic). For **free, better-sounding** speech, install **[Piper](https://github.com/rhasspy/piper)** (local neural voices), set `QA_TTS_ENGINE=piper`, `QA_PIPER_BIN`, and `QA_PIPER_MODEL` to your `.onnx` voice file. Optional `QA_VOICE_MACOS_SAY_VOICE=Samantha` (or `Ava`, `Daniel`) improves `say` without Piper. Spoken answers use [`src/discord/voice/qaTts.ts`](./src/discord/voice/qaTts.ts).

**Latency** is mostly local Whisper STT + OpenRouter + TTS; use a smaller Whisper model (e.g. `base.en` vs `small`), a fast `OPENROUTER_MODEL_QA`, and Piper or `say` as above. Voice-only replies skip the delegated handoff **stagger** delay. Typed Q&A in the Q&A channel is unchanged; voice answers are not posted as text there.

OpenRouter: use **paid** models on your key to avoid free-pool **429** thrash (e.g. **`openai/gpt-4o-mini`** for Manager/QA, **`anthropic/claude-3.5-haiku`** for Dev in the example manifest). Avoid **`openrouter/free`** for production runs — it routes to rate-limited free endpoints. Override per bot with `OPENROUTER_MODEL_*`.

**Stretching ~\$5:** keep Q&A on a **small / mini / flash-lite** model, cap output tokens in `questionAnswer.ts`, keep history short (already last 10 messages), and put long codegen on **Dev** with a stronger model only when needed.

If the QA bot posts **twice**, you usually have **two bot processes** running (for example an old `npm run dev` plus a new one). Stop all of them, confirm only **one** terminal shows `[devcord] All bots logged in (pid=...)`, then start again. If you use `npm start`, run `npm run build` after changing code so `dist/` is not stale.

## Layout

- [`config/bots.example.json`](./config/bots.example.json) — bot roster (no secrets); exactly one bot must have `"handlesCommands": true`.
- [`src/discord/botRegistry.ts`](./src/discord/botRegistry.ts) — builds one `Client` per manifest entry.
- [`src/discord/handlers/messageCreate.ts`](./src/discord/handlers/messageCreate.ts) — `!task` routing and thread creation.
- [`src/discord/handlers/labManager.ts`](./src/discord/handlers/labManager.ts) — manager planning handler in lab channel and internal kickoff.
- [`src/discord/handlers/taskControl.ts`](./src/discord/handlers/taskControl.ts) — `!pause-task`, `!resume-task`, `!cancel-task` inside task threads.
- [`src/orchestrator/taskPipeline.ts`](./src/orchestrator/taskPipeline.ts) — extend for Dev → QA → Manager flows.
- [`src/orchestrator/startTaskFromLab.ts`](./src/orchestrator/startTaskFromLab.ts) — shared task thread creation (used by `!task` and manager kickoff).
- [`src/orchestrator/managerStatusScheduler.ts`](./src/orchestrator/managerStatusScheduler.ts) — periodic manager status summaries.
- [`src/tools/toolRunner.ts`](./src/tools/toolRunner.ts) — jailed workspace + command execution scaffold (`noop` or allowlisted mode).
- [`src/openrouter/client.ts`](./src/openrouter/client.ts) — OpenAI-compatible chat completions via OpenRouter.
