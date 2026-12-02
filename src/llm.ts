import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { UsageStats } from "./types.ts";

const API_URL = "https://api.cheaperinference.com/v1/chat/completions";
const ENV_PATH = join(homedir(), ".config", "agent-swarms", "env");

/** Known $/1M token pricing from api.cheaperinference.com/v1/models */
const PRICING: Record<string, { in: number; out: number }> = {
  "beam-free": { in: 0, out: 0 },
  "qwen3.7-flash": { in: 0.0195, out: 0.0845 },
  "deepseek-v4.1-flash": { in: 0.007, out: 0.34 },
  "glm-5.3-flash": { in: 0.0281, out: 0.0565 },
  "gpt-oss-20b": { in: 0.0275, out: 0.1235 },
};

let cachedKey: string | null = null;

export function getApiKey(): string {
  if (cachedKey) return cachedKey;
  if (process.env.CHEAPER_INFERENCE_API_KEY) {
    cachedKey = process.env.CHEAPER_INFERENCE_API_KEY.trim();
    return cachedKey;
  }
  if (existsSync(ENV_PATH)) {
    for (const line of readFileSync(ENV_PATH, "utf8").split(/\r?\n/)) {
      const m = line.match(/^CHEAPER_INFERENCE_API_KEY=(.+)$/);
      if (m) {
        cachedKey = m[1]!.trim().replace(/^["']|["']$/g, "");
        return cachedKey;
      }
    }
  }
  throw new Error(`Missing CHEAPER_INFERENCE_API_KEY (env or ${ENV_PATH})`);
}

interface CatalogModel {
  id: string;
  is_free: boolean;
  type: string;
  supported_endpoints: string[];
}

export async function getFreeChatModelIds(): Promise<string[]> {
  const response = await fetch("https://api.cheaperinference.com/v1/models?free=true&type=text", {
    headers: { authorization: `Bearer ${getApiKey()}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Cheaper Inference model catalog returned HTTP ${response.status}`);
  const { data } = await response.json() as { data: CatalogModel[] };
  const ids = data.filter(model => model.is_free === true && model.type === "text"
    && model.supported_endpoints?.includes("/v1/chat/completions")).map(model => model.id);
  for (const id of ids) PRICING[id] = { in: 0, out: 0 };
  return ids;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface CallResult {
  text: string;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  ms: number;
}

export class UsageTracker {
  calls = 0;
  promptTokens = 0;
  completionTokens = 0;
  costUsd = 0;
  private started = performance.now();

  record(res: CallResult): void {
    this.calls++;
    this.promptTokens += res.promptTokens;
    this.completionTokens += res.completionTokens;
    this.costUsd += res.costUsd;
  }

  snapshot(): UsageStats {
    return {
      calls: this.calls,
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      costUsd: this.costUsd,
      wallMs: Math.round(performance.now() - this.started),
    };
  }
}

export async function chat(opts: {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  tracker?: UsageTracker;
}): Promise<CallResult> {
  const key = getApiKey();
  const started = performance.now();
  let lastErr: unknown;

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const bodyPayload: Record<string, unknown> = {
        model: opts.model,
        messages: opts.messages,
        temperature: opts.temperature ?? 0.4,
        max_tokens: opts.maxTokens ?? 16_384,
      };
      if (/beam|deepseek-v4|r1|thinking/i.test(opts.model)) {
        bodyPayload.reasoning = { effort: "high" };
      }

      const res = await fetch(API_URL, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(bodyPayload),
        signal: AbortSignal.timeout(180_000),
      });

      if (res.status >= 500 || res.status === 429) {
        lastErr = new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
        await Bun.sleep(600 * (attempt + 1));
        continue;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
      }

      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const text = (data.choices?.[0]?.message?.content ?? "").trim();
      const promptTokens = data.usage?.prompt_tokens ?? 0;
      const completionTokens = data.usage?.completion_tokens ?? 0;
      const price = PRICING[opts.model] ?? { in: 0.05, out: 0.15 };
      const costUsd = (promptTokens * price.in + completionTokens * price.out) / 1_000_000;

      const result: CallResult = {
        text,
        promptTokens,
        completionTokens,
        costUsd,
        ms: Math.round(performance.now() - started),
      };
      opts.tracker?.record(result);
      return result;
    } catch (e) {
      lastErr = e;
      if (attempt < 2) await Bun.sleep(500 * (attempt + 1));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}
