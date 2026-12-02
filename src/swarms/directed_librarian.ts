import { UsageTracker, chat } from "../llm.ts";
import type { Swarm, SwarmConfig, SwarmResult, SwarmTask } from "../types.ts";

/**
 * Directed-Research Two-Track + Librarian Swarm
 * (inspired by directed-research SKILL.md + Recursive Collective Intelligence arXiv:2611.32606).
 * - Wave 1 (Information-Asymmetric Exploration): 3 workers get orthogonal neutral lenses
 *   (or partitioned documents when task.documents is present so each holds info others don't!).
 * - Librarian Pass: Clusters Wave 1 findings, explicitly surfaces CONTRADICTIONS between workers,
 *   and extracts cross-worker PATTERNS no single worker saw.
 * - Wave 2 (Measurement / Verification Gate): Resolves contradictions & synthesizes the verified final output.
 */
export const directedLibrarianSwarm: Swarm = {
  name: "directed-librarian",
  description: "Directed-Research Two-Track + Librarian (asymmetric exploration -> contradiction clustering -> verified synthesis)",

  async run(task: SwarmTask, cfg: SwarmConfig): Promise<SwarmResult> {
    const tracker = new UsageTracker();
    const trace: string[] = [];

    // Build Wave 1 briefs: partition documents if provided, else assign orthogonal neutral lenses
    const briefs =
      task.documents && task.documents.length >= 2
        ? task.documents.map((doc) => ({
            name: `explorer-${doc.id}`,
            system:
              "You are a neutral field analyst. Extract EVERY concrete fact, timestamp, number, claim, and anomaly from your assigned document ONLY. Do not speculate beyond the text.",
            user: `OVERALL QUESTION:\n${task.prompt.split("--- DOCUMENTS ---")[0]!.trim()}\n\nASSIGNED DOCUMENT (${doc.title}):\n${doc.content}`,
          }))
        : [
            {
              name: "explorer-structure",
              system:
                "You are Explorer 1 (Structure & Core Logic). Analyze the core mechanics, exact requirements, and primary solution design. Be concrete and cite exact details from the prompt.",
              user: task.prompt,
            },
            {
              name: "explorer-edgecases",
              system:
                "You are Explorer 2 (Edge Cases & Adversarial Stress-Test). Focus exclusively on hidden traps, boundary conditions, security/correctness pitfalls, and counterexamples.",
              user: task.prompt,
            },
            {
              name: "explorer-alternatives",
              system:
                "You are Explorer 3 (Contrarian & Alternative Paths). Challenge obvious assumptions, check for non-obvious interactions or tradeoffs, and propose an independent solution angle.",
              user: task.prompt,
            },
            {
              name: "explorer-optimization",
              system:
                "You are Explorer 4 (Quantitative & Performance Auditor). Check every number, latency/cost bound, complexity class, and edge-case invariant.",
              user: task.prompt,
            },
          ];

    // Wave 1: Parallel exploration
    const wave1 = await Promise.all(
      briefs.map(async (b) => {
        const res = await chat({
          model: cfg.workerModel,
          temperature: 0.4,
          tracker,
          messages: [
            { role: "system", content: b.system },
            { role: "user", content: b.user },
          ],
        });
        trace.push(`${b.name}: ${res.text.length} chars`);
        return { name: b.name, text: res.text };
      })
    );

    // Librarian Pass: Cluster, surface contradictions, extract cross-agent patterns
    const reportsText = wave1.map((w) => `### ${w.name}\n${w.text}`).join("\n\n");
    const librarian = await chat({
      model: cfg.workerModel,
      temperature: 0.2,
      tracker,
      messages: [
        {
          role: "system",
          content: `You are the Research Librarian. Read all Wave 1 explorer notes and produce three concise sections:
1. CLUSTERS: Verified facts/insights grouped by theme.
2. CONTRADICTIONS: Every conflict, discrepancy, or mismatch between explorers or source documents (cite exact numbers/claims).
3. CROSS-AGENT PATTERNS: Insights that only emerge by combining findings from 2+ explorers.`,
        },
        { role: "user", content: `TASK:\n${task.prompt}\n\nWAVE 1 NOTES:\n${reportsText}` },
      ],
    });
    trace.push(`librarian: ${librarian.text.length} chars`);

    // Wave 2: Measurement / Synthesis Gate
    const synth = await chat({
      model: cfg.workerModel,
      temperature: 0.15,
      tracker,
      messages: [
        {
          role: "system",
          content:
            "You are the Verification & Synthesis Lead. Using the Librarian's clusters, contradictions, and cross-agent patterns, produce the definitive final answer that satisfies EVERY requirement and exact output format of the task.",
        },
        {
          role: "user",
          content: `TASK:\n${task.prompt}\n\nLIBRARIAN BRIEF:\n${librarian.text}`,
        },
      ],
    });
    let finalOut = synth.text;
    trace.push(`wave2-synth: ${finalOut.length} chars`);

    // Programmatic verification gate + up to 3 targeted fixes if available
    if (task.verify) {
      let best = { text: finalOut, v: await task.verify(finalOut) };
      trace.push(`verify-1: score=${best.v.score.toFixed(2)}, passed=${best.v.passed}`);
      for (let round = 1; round <= 3 && !best.v.passed; round++) {
        const fixed = await chat({
          model: cfg.workerModel,
          temperature: 0.1,
          tracker,
          messages: [
            {
              role: "system",
              content:
                "You are the Verification Lead. Fix every failure or suboptimal metric reported by the automated checker and output the complete corrected solution in the exact required format.",
            },
            {
              role: "user",
              content: `TASK:\n${task.prompt}\n\nCURRENT BEST:\n${best.text}\n\nCHECKER REPORT (round ${round}):\n${best.v.feedback}`,
            },
          ],
        });
        const vNext = await task.verify(fixed.text);
        trace.push(`verify-${round + 1}: score=${vNext.score.toFixed(2)}, passed=${vNext.passed}`);
        if (vNext.score >= best.v.score) best = { text: fixed.text, v: vNext };
      }
      finalOut = best.text;
    } else {
      // Red-team audit + final polish pass for non-programmatic tasks
      const redTeam = await chat({
        model: cfg.workerModel,
        temperature: 0.2,
        tracker,
        messages: [
          {
            role: "system",
            content:
              "You are an independent Red-Team Checker. Audit the synthesized answer against the original prompt and Librarian brief. Flag any omitted contradictions, math errors, or missing requirements.",
          },
          { role: "user", content: `TASK:\n${task.prompt}\n\nLIBRARIAN BRIEF:\n${librarian.text}\n\nSYNTHESIZED ANSWER:\n${finalOut}` },
        ],
      });
      const polished = await chat({
        model: cfg.workerModel,
        temperature: 0.15,
        tracker,
        messages: [
          {
            role: "system",
            content:
              "Produce the definitive final answer incorporating every valid correction from the Red-Team Checker. Follow the task's exact output format.",
          },
          { role: "user", content: `TASK:\n${task.prompt}\n\nDRAFT:\n${finalOut}\n\nRED-TEAM AUDIT:\n${redTeam.text}` },
        ],
      });
      finalOut = polished.text;
      trace.push(`redteam+polish: ${finalOut.length} chars`);
    }

    return { swarm: this.name, taskId: task.id, output: finalOut, usage: tracker.snapshot(), trace };
  },
};
