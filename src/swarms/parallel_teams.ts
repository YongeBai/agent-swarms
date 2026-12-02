import { UsageTracker, chat } from "../llm.ts";
import type { Swarm, SwarmConfig, SwarmResult, SwarmTask } from "../types.ts";

/**
 * Parallel Small Teams + Verifier Tournament (arXiv:2611.09798 + Fork-and-Flush idea-basin escape).
 * Splits compute into K=3 independent small teams running in parallel:
 *   - Each team gets a distinct strategy/framing seed to escape shared idea basins.
 *   - Inside each team: Solver -> Peer Critic/Refiner (with programmatic verifier feedback if available!).
 *   - Finally, an Independent Verifier Tournament picks the winning team's output.
 */
export const parallelTeamsSwarm: Swarm = {
  name: "parallel-teams",
  description: "Parallel Small Teams + Verifier Tournament (3 diverse 2-agent teams in parallel + tournament selection)",

  async run(task: SwarmTask, cfg: SwarmConfig): Promise<SwarmResult> {
    const tracker = new UsageTracker();
    const trace: string[] = [];

    const teamSeeds = [
      {
        id: "team-A-formal",
        temp: 0.25,
        framing:
          "Approach this from first principles with formal invariants, exact math/types, and explicit boundary-case proofs.",
      },
      {
        id: "team-B-adversarial",
        temp: 0.5,
        framing:
          "Approach this adversarially: first list the trickiest failure modes and counterexamples, then construct a solution designed to defeat every one of them.",
      },
      {
        id: "team-C-pragmatic",
        temp: 0.7,
        framing:
          "Approach this cleanly and systematically: decompose the problem into minimal independent parts, verify each part, and assemble a crisp final solution.",
      },
      {
        id: "team-D-optimizer",
        temp: 0.85,
        framing:
          "Approach this like a performance & systems specialist: optimize aggressively for latency, edge-case completeness, and zero wasted work.",
      },
    ];

    const teamOutputs = await Promise.all(
      teamSeeds.map(async (team) => {
        // Step 1: Team Solver drafts
        const draft = await chat({
          model: cfg.workerModel,
          temperature: team.temp,
          tracker,
          messages: [
            {
              role: "system",
              content: `You are Solver on ${team.id}. ${team.framing} Follow all output format instructions strictly.`,
            },
            { role: "user", content: task.prompt },
          ],
        });

        let bestText = draft.text;
        let bestScore = -1;
        let lastFeedback = "";

        if (task.verify) {
          const v = await task.verify(bestText);
          bestScore = v.score;
          lastFeedback = v.feedback;
          if (v.passed) {
            trace.push(`${team.id}: passed on draft (score=${v.score.toFixed(2)})`);
            return { teamId: team.id, output: bestText, score: v.score };
          }
        }

        // Steps 2 & 3: Up to 2 refinement/optimization rounds inside each team
        const rounds = task.verify ? 2 : 2;
        for (let r = 1; r <= rounds; r++) {
          const role =
            r === 1
              ? `You are the Critic & Refiner on ${team.id}. Audit the draft for bugs, missed constraints, or weak reasoning, and output a complete, corrected solution in the exact required format.`
              : `You are the Senior Optimizer on ${team.id}. Push this solution from good to airtight: fix any remaining verifier feedback, eliminate subtle edge cases, and output the final polished solution in the exact required format.`;
          const feedbackBlock = lastFeedback ? `\n\nAUTOMATED VERIFIER FEEDBACK:\n${lastFeedback}` : "";
          const refined = await chat({
            model: cfg.workerModel,
            temperature: 0.2,
            tracker,
            messages: [
              { role: "system", content: role },
              { role: "user", content: `TASK:\n${task.prompt}\n\nCURRENT SOLUTION:\n${bestText}${feedbackBlock}` },
            ],
          });

          if (task.verify) {
            const vNext = await task.verify(refined.text);
            if (vNext.score >= bestScore) {
              bestText = refined.text;
              bestScore = vNext.score;
              lastFeedback = vNext.feedback;
            }
            if (vNext.passed) {
              trace.push(`${team.id}: passed on round ${r} (score=${vNext.score.toFixed(2)})`);
              return { teamId: team.id, output: bestText, score: bestScore };
            }
          } else {
            bestText = refined.text;
          }
        }

        trace.push(`${team.id}: finished (score=${bestScore.toFixed(2)}, ${bestText.length} chars)`);
        return { teamId: team.id, output: bestText, score: bestScore };
      })
    );

    // Tournament selection
    if (task.verify) {
      teamOutputs.sort((a, b) => b.score - a.score);
      const winner = teamOutputs[0]!;
      trace.push(`tournament-winner: ${winner.teamId} (score=${winner.score.toFixed(2)})`);
      return { swarm: this.name, taskId: task.id, output: winner.output, usage: tracker.snapshot(), trace };
    }

    const entries = teamOutputs
      .map((t, i) => `=== TEAM ${i + 1} (${t.teamId}) ===\n${t.output.slice(0, 6000)}`)
      .join("\n\n");
    const judge = await chat({
      model: cfg.verifierModel ?? cfg.workerModel,
      temperature: 0,
      maxTokens: 6000,
      tracker,
      messages: [
        {
          role: "system",
          content:
            "You are a strict Tournament Verifier. Pick the single strongest, most accurate, most complete team output. Reply with ONLY the winning team number (1, 2, 3, or 4) on the first line, followed by a brief reason.",
        },
        { role: "user", content: `TASK:\n${task.prompt}\n\n${entries}` },
      ],
    });
    const m = judge.text.match(/\b([1-4])\b/);
    const idx = m ? Number(m[1]) - 1 : 0;
    const winner = teamOutputs[idx] ?? teamOutputs[0]!;
    trace.push(`tournament-winner: ${winner.teamId}`);
    return { swarm: this.name, taskId: task.id, output: winner.output, usage: tracker.snapshot(), trace };
  },
};
