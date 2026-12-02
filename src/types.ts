export interface UsageStats {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  wallMs: number;
}

export interface SwarmTask {
  id: string;
  name: string;
  prompt: string;
  /** Optional programmatic verifier that a swarm's Verifier role can invoke (e.g. unit tests or constraint checker). */
  verify?: (candidate: string) => Promise<{ passed: boolean; score: number; feedback: string }>;
  /** Optional partitionable documents/slices for information-asymmetric swarms. */
  documents?: Array<{ id: string; title: string; content: string }>;
}

export interface SwarmConfig {
  workerModel: string;
  plannerModel?: string;
  verifierModel?: string;
}

export interface SwarmResult {
  swarm: string;
  taskId: string;
  output: string;
  usage: UsageStats;
  trace: string[];
}

export interface Swarm {
  name: string;
  description: string;
  run(task: SwarmTask, cfg: SwarmConfig): Promise<SwarmResult>;
}

export interface EvalTask extends SwarmTask {
  category: string;
  evaluate: (output: string) => Promise<{ score: number; maxScore: number; details: string }>;
}

/** Lightweight channel-scoped message board (inspired by HF Msgboard / SwarmChat). */
export class MsgBoard {
  private channels = new Map<string, Array<{ author: string; text: string }>>();

  post(channel: string, author: string, text: string): void {
    const list = this.channels.get(channel) ?? [];
    list.push({ author, text: text.trim() });
    this.channels.set(channel, list);
  }

  read(channel: string, maxChars = 12000): string {
    const list = this.channels.get(channel) ?? [];
    if (list.length === 0) return "(no messages yet)";
    const formatted = list.map((m) => `[${m.author}]: ${m.text}`).join("\n\n");
    return formatted.length > maxChars ? formatted.slice(-maxChars) : formatted;
  }

  summary(): string {
    const parts: string[] = [];
    for (const [ch, msgs] of this.channels.entries()) {
      parts.push(`### #${ch}\n` + msgs.map((m) => `- **${m.author}**: ${m.text}`).join("\n"));
    }
    return parts.join("\n\n");
  }
}
