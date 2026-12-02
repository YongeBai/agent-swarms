import { UsageTracker, chat } from "../llm.ts";
import type { Swarm, SwarmConfig, SwarmResult, SwarmTask } from "../types.ts";

/**
 * Hybrid Best-of-Breed Swarm ("Parallel Teams + Verified Leaderboard + Adaptive Librarian"):
 * Combines the empirical winners from our research & benchmarks:
 * 1. Adaptive Wave 0 (directed-research Librarian): When a task has >=4 partitioned documents,
 *    chunk them across parallel neutral explorers -> Librarian extracts cross-doc contradictions
 *    and patterns (eliminates attention dilution without adding overhead on coding/opt tasks).
 * 2. Parallel Small Teams (arXiv:2611.09798): 3 diverse teams (formal, adversarial, pragmatic)
 *    run in parallel to preserve multi-draw variance and escape shared "idea basins".
 * 3. Verified Leaderboard (signal-only Msgboard): After Round 1, only the top verified score +
 *    concrete verifier feedback (never noisy raw chat!) is shared so teams can fork breakthroughs
 *    in Round 2 (and early-exit immediately if Round 1 already hits the verifier target!).
 */
export const hybridBestSwarm: Swarm = {
  name: "hybrid-best",
  description: "Parallel Small Teams + Verified Leaderboard + Adaptive Directed-Librarian Wave 0",

  async run(task: SwarmTask, cfg: SwarmConfig): Promise<SwarmResult> {
    const tracker = new UsageTracker();
    const trace: string[] = [];

    let enrichedPrompt = task.prompt;

    // 1. Adaptive Wave 0: Information-Asymmetric Partition + Librarian for multi-doc research tasks
    if (task.documents && task.documents.length >= 4) {
      const chunkCount = Math.min(4, task.documents.length);
      const chunks: Array<typeof task.documents> = Array.from({ length: chunkCount }, () => []);
      task.documents.forEach((d, i) => chunks[i % chunkCount]!.push(d));

      const baseQ = task.prompt.split("--- DOCUMENTS ---")[0]!.trim();
      const wave0 = await Promise.all(
        chunks.map(async (docs, idx) => {
          const docBlock = docs.map((d) => `### [${d.id}] ${d.title}\n${d.content}`).join("\n\n");
          const res = await chat({
            model: cfg.workerModel,
            temperature: 0.2,
            tracker,
            messages: [
              {
                role: "system",
                content:
                  "You are a neutral forensic analyst. Extract EVERY exact figure, date, claim, entity, and anomaly from ONLY your assigned documents. Cite [doc_id] on every bullet.",
              },
              { role: "user", content: `QUESTION:\n${baseQ}\n\nASSIGNED DOCUMENTS:\n${docBlock}` },
            ],
          });
          trace.push(`wave0-shard-${idx + 1}: ${res.text.length} chars`);
          return res.text;
        })
      );

      const librarian = await chat({
        model: cfg.plannerModel ?? cfg.workerModel,
        temperature: 0.15,
        tracker,
        messages: [
          {
            role: "system",
            content:
              "You are the Research Librarian. Cross-reference all shard extracts and list: (1) EVERY quantitative contradiction between documents with exact numbers & [doc_id] citations, (2) causal chains spanning multiple documents, and (3) red herrings to ignore.",
          },
          { role: "user", content: `QUESTION:\n${baseQ}\n\nSHARD EXTRACTS:\n${wave0.join("\n\n---\n\n")}` },
        ],
      });
      trace.push(`wave0-librarian: ${librarian.text.length} chars`);
      enrichedPrompt = `${task.prompt}\n\n=== LIBRARIAN CROSS-REFERENCE BRIEF ===\n${librarian.text}`;
    }

    // 2. Parallel Small Teams (K=3 diverse strategies)
    const teams = [
      {
        id: "team-formal",
        temp: 0.2,
        seed: "Solve with strict mathematical/formal rigor, exact invariants, and zero hand-waving.",
      },
      {
        id: "team-adversarial",
        temp: 0.45,
        seed: "Think like a red-teamer/adversary: target edge cases, exploit chains, and hidden failure modes first.",
      },
      {
        id: "team-optimizer",
        temp: 0.65,
        seed: "Optimize aggressively for the highest possible measurable metric while strictly preserving correctness.",
      },
    ];

    // Round 1: Parallel independent drafts (fault-tolerant via Promise.allSettled!)
    const r1Settled = await Promise.allSettled(
      teams.map(async (t) => {
        const res = await chat({
          model: cfg.workerModel,
          temperature: t.temp,
          tracker,
          messages: [
            {
              role: "system",
              content: `You are ${t.id}. ${t.seed} Strictly follow all required output formats.`,
            },
            { role: "user", content: enrichedPrompt },
          ],
        });
        const v = task.verify ? await task.verify(res.text) : null;
        trace.push(`r1-${t.id}: ${v ? `score=${v.score.toFixed(1)} passed=${v.passed}` : `${res.text.length} chars`}`);
        return { team: t, output: res.text, score: v?.score ?? -1, passed: v?.passed ?? false, feedback: v?.feedback ?? "" };
      })
    );
    const r1 = r1Settled
      .filter((x): x is PromiseFulfilledResult<{ team: (typeof teams)[number]; output: string; score: number; passed: boolean; feedback: string }> => x.status === "fulfilled")
      .map((x) => x.value);
    if (r1.length === 0) {
      const firstErr = r1Settled.find((x): x is PromiseRejectedResult => x.status === "rejected")?.reason;
      throw new Error(`All Round 1 teams failed: ${firstErr instanceof Error ? firstErr.message : String(firstErr ?? "unknown")}`);
    }

    // Early exit if a team already passed the programmatic verifier target!
    if (task.verify) {
      r1.sort((a, b) => b.score - a.score);
      if (r1[0]!.passed) {
        trace.push(`early-exit: ${r1[0]!.team.id} passed in Round 1 (${r1[0]!.score.toFixed(1)}/10)`);
        return { swarm: this.name, taskId: task.id, output: r1[0]!.output, usage: tracker.snapshot(), trace };
      }

      // 3. Verified Leaderboard Broadcast -> Round 2 parallel refinement (fault-tolerant)
      const leader = r1[0]!;
      const r2Settled = await Promise.allSettled(
        r1.map(async (entry, idx) => {
          // Team 0 refines the leaderboard champion; Teams 1 & 2 either refine their own or fork the champion with a fresh angle
          const baseCode = idx === 0 || entry.score < leader.score - 2 ? leader.output : entry.output;
          const baseFeedback = idx === 0 || entry.score < leader.score - 2 ? leader.feedback : entry.feedback;
          const res = await chat({
            model: cfg.workerModel,
            temperature: 0.25 + idx * 0.15,
            tracker,
            messages: [
              {
                role: "system",
                content: `You are ${entry.team.id} in Round 2. Beat the current leaderboard score (${leader.score.toFixed(1)}/10) by fixing EVERY verifier failure and optimizing further. Output the complete corrected solution in the exact required format.`,
              },
              {
                role: "user",
                content: `TASK:\n${task.prompt}\n\nCURRENT BEST CANDIDATE (score ${leader.score.toFixed(1)}/10):\n${baseCode}\n\nVERIFIER FEEDBACK:\n${baseFeedback}`,
              },
            ],
          });
          const v = await task.verify!(res.text);
          trace.push(`r2-${entry.team.id}: score=${v.score.toFixed(1)} passed=${v.passed}`);
          return { teamId: entry.team.id, output: res.text, score: v.score };
        })
      );
      const r2 = r2Settled
        .filter((x): x is PromiseFulfilledResult<{ teamId: string; output: string; score: number }> => x.status === "fulfilled")
        .map((x) => x.value);

      const allCandidates = [
        ...r1.map((x) => ({ teamId: `r1-${x.team.id}`, output: x.output, score: x.score })),
        ...r2.map((x) => ({ teamId: `r2-${x.teamId}`, output: x.output, score: x.score })),
      ].sort((a, b) => b.score - a.score);

      const best = allCandidates[0]!;
      trace.push(`winner: ${best.teamId} (${best.score.toFixed(1)}/10)`);
      return { swarm: this.name, taskId: task.id, output: best.output, usage: tracker.snapshot(), trace };
    }

    // Non-programmatic task (deep research): synthesize the 3 diverse team briefs into one authoritative ledger
    const combined = r1.map((x) => `=== ${x.team.id} ===\n${x.output.slice(0, 3500)}`).join("\n\n");
    const synth = await chat({
      model: cfg.verifierModel ?? cfg.workerModel,
      temperature: 0.1,
      tracker,
      messages: [
        {
          role: "system",
          content:
            "You are the Lead Verifier & Editor. Merge the strongest verified findings from all 3 teams into one crisp, non-redundant final deliverable. Keep every exact number and [doc_id] citation; drop any unsupported speculation.",
        },
        { role: "user", content: `TASK:\n${task.prompt}\n\nTEAM REPORTS:\n${combined}` },
      ],
    });
    trace.push(`synth: ${synth.text.length} chars`);
    return { swarm: this.name, taskId: task.id, output: synth.text, usage: tracker.snapshot(), trace };
  },
};
