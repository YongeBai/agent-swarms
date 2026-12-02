import { UsageTracker, chat } from "../llm.ts";
import type { Swarm, SwarmConfig, SwarmResult, SwarmTask } from "../types.ts";

/**
 * Compute-Matched Best-of-N + Verifier baseline (per Gavin Leech's critique).
 * N=6 independent workers solve the task in parallel with varied temperatures,
 * then a Verifier (programmatic when available, else LLM judge) picks the best.
 */
export const baselineBonSwarm: Swarm = {
  name: "baseline-bon",
  description: "Compute-matched Best-of-N (6 independent parallel workers + verifier selection)",

  async run(task: SwarmTask, cfg: SwarmConfig): Promise<SwarmResult> {
    const tracker = new UsageTracker();
    const trace: string[] = [];
    const temps = [0.1, 0.2, 0.3, 0.4, 0.5, 0.55, 0.6, 0.65, 0.7, 0.8, 0.9, 1.0];

    const candidates = await Promise.all(
      temps.map(async (temp, idx) => {
        const res = await chat({
          model: cfg.workerModel,
          temperature: temp,
          tracker,
          messages: [
            {
              role: "system",
              content: "You are a precise, thorough problem solver. Follow all output format instructions strictly.",
            },
            { role: "user", content: task.prompt },
          ],
        });
        trace.push(`worker-${idx + 1} (t=${temp}): ${res.text.length} chars`);
        return res.text;
      })
    );

    // If a programmatic verifier exists, score all candidates objectively!
    if (task.verify) {
      const scored = await Promise.all(
        candidates.map(async (cand, idx) => ({
          idx,
          cand,
          v: await task.verify!(cand),
        }))
      );
      scored.sort((a, b) => b.v.score - a.v.score);
      const best = scored[0]!;
      trace.push(
        `programmatic-verifier: picked worker-${best.idx + 1} (score=${best.v.score.toFixed(2)}, passed=${best.v.passed})`
      );
      return { swarm: this.name, taskId: task.id, output: best.cand, usage: tracker.snapshot(), trace };
    }

    // Otherwise use an LLM Verifier to pick the best single candidate
    const numbered = candidates
      .map((c, i) => `=== CANDIDATE ${i + 1} ===\n${c.slice(0, 6000)}`)
      .join("\n\n");
    const verdict = await chat({
      model: cfg.verifierModel ?? cfg.workerModel,
      temperature: 0,
      maxTokens: 6000,
      tracker,
      messages: [
        {
          role: "system",
          content:
            "You are a strict independent verifier. Compare all 12 candidate solutions against the task requirements and reply with ONLY the winning candidate number (1-12) on the first line, followed by a 1-sentence reason.",
        },
        { role: "user", content: `TASK:\n${task.prompt}\n\n${numbered}` },
      ],
    });
    const pickMatch = verdict.text.match(/\b(1[0-2]|[1-9])\b/);
    const pickIdx = pickMatch ? Number(pickMatch[1]) - 1 : 0;
    trace.push(`llm-verifier: picked worker-${pickIdx + 1}`);
    return {
      swarm: this.name,
      taskId: task.id,
      output: candidates[pickIdx] ?? candidates[0]!,
      usage: tracker.snapshot(),
      trace,
    };
  },
};
