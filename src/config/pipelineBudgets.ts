/** Defaults are ~2x prior baselines; override via env. */

export function pipelineQaMaxTokens(): number {
  const v = Number.parseInt(process.env.PIPELINE_QA_MAX_TOKENS ?? "2400", 10);
  return Number.isFinite(v) && v >= 256 ? Math.min(16_000, v) : 2400;
}

export function pipelineQaContentMaxChars(): number {
  const v = Number.parseInt(process.env.PIPELINE_QA_CONTENT_MAX_CHARS ?? "8000", 10);
  return Number.isFinite(v) && v >= 500 ? Math.min(20_000, v) : 8000;
}

export function pipelineHandoffMaxTokens(): number {
  const v = Number.parseInt(process.env.PIPELINE_HANDOFF_MAX_TOKENS ?? "440", 10);
  return Number.isFinite(v) && v >= 64 ? Math.min(8000, v) : 440;
}

export function pipelineHandoffContentMaxChars(): number {
  const v = Number.parseInt(process.env.PIPELINE_HANDOFF_CONTENT_MAX_CHARS ?? "2800", 10);
  return Number.isFinite(v) && v >= 200 ? Math.min(12_000, v) : 2800;
}

export function pipelineStepOpenRouterTimeoutMs(): number {
  const v = Number.parseInt(process.env.PIPELINE_STEP_OPENROUTER_TIMEOUT_MS ?? "90000", 10);
  return Number.isFinite(v) && v >= 5000 ? Math.min(600_000, v) : 90_000;
}

/** Main Q&A reply (non-delegated); default higher than legacy 512. */
export function qaMaxOutputTokens(): number {
  const v = Number.parseInt(process.env.QA_MAX_TOKENS ?? "1200", 10);
  return Number.isFinite(v) && v >= 256 ? Math.min(4096, v) : 1200;
}

/** OpenRouter timeout for Q&A completions (system + transcript can be large). */
export function qaOpenRouterTimeoutMs(): number {
  const raw = process.env.QA_OPENROUTER_TIMEOUT_MS?.trim();
  if (raw) {
    const v = Number.parseInt(raw, 10);
    if (Number.isFinite(v) && v >= 5000) {
      return Math.min(600_000, v);
    }
  }
  return pipelineStepOpenRouterTimeoutMs();
}
