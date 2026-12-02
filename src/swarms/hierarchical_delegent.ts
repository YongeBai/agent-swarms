import { UsageTracker, chat } from "../llm.ts";
import type { Swarm, SwarmConfig, SwarmResult, SwarmTask } from "../types.ts";

/**
 * Hierarchical Delegent Swarm (arXiv:2611.33098 + Adam Hearn's Frontier-Planner + Cheap-Workers pattern).
 * - Stronger Planner model decomposes the problem into 3 crisp, concrete subtasks with acceptance criteria.
 * - Cheap Worker models execute the 3 subtasks in parallel.
 * - Stronger Verifier/Assembler merges worker outputs, checks acceptance criteria (and programmatic verifier), and produces final answer.
 */
export const hierarchicalDelegentSwarm: Swarm = {
  name: "hierarchical-delegent",
  description: "Hierarchical Delegent (stronger planner decomposes -> cheap workers fan-out -> stronger verifier assembles)",

  async run(task: SwarmTask, cfg: SwarmConfig): Promise<SwarmResult> {
    const tracker = new UsageTracker();
    const trace: string[] = [];
    const plannerModel = cfg.plannerModel ?? cfg.workerModel;
    const verifierModel = cfg.verifierModel ?? plannerModel;

    // Step 1: Planner decomposes into 5 atomic subtasks as JSON
    const planRes = await chat({
      model: plannerModel,
      temperature: 0.2,
      maxTokens: 6000,
      tracker,
      messages: [
        {
          role: "system",
          content: `You are a Principal Architect decomposing a task for 5 parallel worker agents.
Return ONLY valid JSON: {"subtasks": [{"title": "...", "instructions": "...", "acceptance_criteria": "..."}]} with exactly 5 non-overlapping subtasks whose outputs combine cleanly into the final answer.`,
        },
        { role: "user", content: task.prompt },
      ],
    });

    let subtasks: Array<{ title: string; instructions: string; acceptance_criteria: string }> = [];
    try {
      const jsonMatch = planRes.text.match(/\{[\s\S]*\}/);
      const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : planRes.text);
      if (Array.isArray(parsed.subtasks) && parsed.subtasks.length > 0) {
        subtasks = parsed.subtasks.slice(0, 5);
      }
    } catch {
      // fallback if planner didn't return clean JSON
    }
    if (subtasks.length === 0) {
      subtasks = [
        { title: "Core Solution", instructions: "Solve the main requirements directly.", acceptance_criteria: "Complete and accurate." },
        { title: "Edge Cases & Verification", instructions: "Find all edge cases, bugs, or contradictions.", acceptance_criteria: "Concrete, specific items." },
        { title: "Performance & Quantitative Audit", instructions: "Optimize latency, math, and cost bounds.", acceptance_criteria: "Tight, verified numbers." },
        { title: "Adversarial Stress Test", instructions: "Try to break the solution with counterexamples.", acceptance_criteria: "All failure modes handled." },
        { title: "Validation & Format Check", instructions: "Double-check all constraints and exact output format.", acceptance_criteria: "Zero constraint violations." },
      ];
    }
    trace.push(`planner (${plannerModel}): ${subtasks.length} subtasks`);

    // Step 2: Cheap workers fan out in parallel
    const workerOutputs = await Promise.all(
      subtasks.map(async (st, i) => {
        const res = await chat({
          model: cfg.workerModel,
          temperature: 0.3,
          tracker,
          messages: [
            {
              role: "system",
              content: `You are Worker ${i + 1} executing subtask "${st.title}".\nInstructions: ${st.instructions}\nAcceptance criteria: ${st.acceptance_criteria}`,
            },
            { role: "user", content: task.prompt },
          ],
        });
        trace.push(`worker-${i + 1} (${cfg.workerModel}): ${res.text.length} chars`);
        return `### Subtask ${i + 1}: ${st.title}\n${res.text}`;
      })
    );

    // Step 3: Stronger Verifier / Assembler merges & verifies
    const assembled = await chat({
      model: verifierModel,
      temperature: 0.15,
      tracker,
      messages: [
        {
          role: "system",
          content:
            "You are the Lead Assembler & Verifier. Synthesize the 3 worker outputs, correct any worker mistakes, and output ONLY the clean final solution strictly matching the task's required format.",
        },
        {
          role: "user",
          content: `TASK:\n${task.prompt}\n\nWORKER OUTPUTS:\n${workerOutputs.join("\n\n")}`,
        },
      ],
    });
    let finalOut = assembled.text;
    trace.push(`assembler (${verifierModel}): ${finalOut.length} chars`);

    if (task.verify) {
      let best = { text: finalOut, v: await task.verify(finalOut) };
      trace.push(`verify-1: score=${best.v.score.toFixed(2)}, passed=${best.v.passed}`);
      for (let round = 1; round <= 3 && !best.v.passed; round++) {
        const fixed = await chat({
          model: verifierModel,
          temperature: 0.1,
          tracker,
          messages: [
            {
              role: "system",
              content:
                "Fix every failure or suboptimal metric reported by the automated verifier and output the complete corrected solution in the exact required format.",
            },
            {
              role: "user",
              content: `TASK:\n${task.prompt}\n\nCURRENT BEST:\n${best.text}\n\nVERIFIER REPORT (round ${round}):\n${best.v.feedback}`,
            },
          ],
        });
        const vNext = await task.verify(fixed.text);
        trace.push(`verify-${round + 1}: score=${vNext.score.toFixed(2)}, passed=${vNext.passed}`);
        if (vNext.score >= best.v.score) best = { text: fixed.text, v: vNext };
      }
      finalOut = best.text;
    }

    return { swarm: this.name, taskId: task.id, output: finalOut, usage: tracker.snapshot(), trace };
  },
};
