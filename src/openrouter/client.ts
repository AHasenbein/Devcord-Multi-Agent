/**
 * Thin OpenRouter client (OpenAI-compatible Chat Completions).
 * Wire your agents/orchestrator to this class — swap providers by changing this module.
 */

export type ChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type ChatCompletionParams = {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  /** Override global OPENROUTER_TIMEOUT_MS for this request (e.g. long codegen). */
  timeoutMs?: number;
};

export type ChatCompletionResult = {
  content: string;
  raw: unknown;
  /** First choice finish_reason when present (e.g. stop, length). */
  finishReason?: string | null;
};

export class OpenRouterClient {
  constructor(private readonly apiKey: string | undefined) {}

  isConfigured(): boolean {
    return Boolean(this.apiKey?.trim());
  }

  async chatCompletion(params: ChatCompletionParams): Promise<ChatCompletionResult> {
    const key = this.apiKey?.trim();
    if (!key) {
      throw new Error("OPENROUTER_API_KEY is not set.");
    }

    const globalTimeout = Number.parseInt(process.env.OPENROUTER_TIMEOUT_MS ?? "25000", 10);
    const timeoutMs = params.timeoutMs ?? (Number.isFinite(globalTimeout) ? globalTimeout : 25_000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let res: Response;
    try {
      res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          // Optional but recommended by OpenRouter for rankings/attribution:
          "HTTP-Referer": "https://github.com/devcord-multi-agent",
          "X-Title": "Devcord Multi-Agent",
        },
        body: JSON.stringify({
          model: params.model,
          messages: params.messages,
          temperature: params.temperature ?? 0.2,
          ...(params.maxTokens !== undefined ? { max_tokens: params.maxTokens } : {}),
        }),
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        throw new Error(`OpenRouter timeout after ${timeoutMs}ms (set OPENROUTER_TIMEOUT_MS or pass timeoutMs)`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`OpenRouter error ${res.status}: ${text}`);
    }

    const raw: unknown = await res.json();
    const content = extractAssistantContent(raw);
    const finishReason = extractFinishReason(raw);
    if (!content.trim() && finishReason === "length") {
      console.warn("[openrouter] empty assistant content with finish_reason=length — raise max_tokens or clip less aggressively");
    }
    return { content, raw, finishReason };
  }
}

/**
 * OpenRouter / OpenAI-compatible responses may return `content` as a string **or**
 * as an array of parts (e.g. `[{ type: "text", text: "..." }]`). Treat both as text.
 */
function normalizeMessageContent(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === null || value === undefined) {
    return "";
  }
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === "string") {
          return part;
        }
        if (!part || typeof part !== "object") {
          return "";
        }
        const p = part as Record<string, unknown>;
        if (typeof p.text === "string") {
          return p.text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

function extractFinishReason(json: unknown): string | null {
  if (!json || typeof json !== "object") {
    return null;
  }
  const choices = (json as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return null;
  }
  const first = choices[0];
  if (!first || typeof first !== "object") {
    return null;
  }
  const fr = (first as { finish_reason?: unknown }).finish_reason;
  return typeof fr === "string" ? fr : null;
}

function extractAssistantContent(json: unknown): string {
  if (!json || typeof json !== "object") {
    return "";
  }
  const choices = (json as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return "";
  }
  const first = choices[0];
  if (!first || typeof first !== "object") {
    return "";
  }
  const message = (first as { message?: unknown }).message;
  if (!message || typeof message !== "object") {
    return "";
  }
  const content = (message as { content?: unknown }).content;
  return normalizeMessageContent(content);
}
