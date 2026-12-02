import { UsageTracker, chat } from "../llm.ts";
import { MsgBoard, type Swarm, type SwarmConfig, type SwarmResult, type SwarmTask } from "../types.ts";

/**
 * HuggingFace Legion + Msgboard Swarm (inspired by scaling-swarms & Phil Schmid's 4-part swarm).
 * - Coordinator defines 3 lanes (Builder, Edge-Case Analyst, Critic)
 * - Round 1: Isolated workers solve/analyze and post concise updates to lane channels + #general
 * - Round 2: Workers read #general & peer lanes, then Builder produces integrated solution
 * - Independent Verifier checks (using programmatic verifier if available) and triggers 1 rework if needed.
 */
export const hfMsgboardSwarm: Swarm = {
  name: "hf-msgboard",
  description: "HF Legion + Msgboard (lane-scoped channels, 2-round async board, independent verifier + rework)",

  async run(task: SwarmTask, cfg: SwarmConfig): Promise<SwarmResult> {
    const tracker = new UsageTracker();
    const trace: string[] = [];
    const board = new MsgBoard();

    // Round 1: 5 isolated lane workers run in parallel
    const lanes = [
      {
        name: "builder",
        channel: "build",
        role: "You are the Builder lane. Draft a complete, working solution to the task.",
      },
      {
        name: "analyst",
        channel: "analysis",
        role: "You are the Deep Analyst lane. Identify every subtle constraint, hidden edge case, failure mode, or cross-reference in the task. Be concise and concrete.",
      },
      {
        name: "adversary",
        channel: "review",
        role: "You are the Adversarial Critic lane. Anticipate the top 5 mistakes a naive solution will make on this task and list concrete checks to catch them.",
      },
      {
        name: "optimizer",
        channel: "optimize",
        role: "You are the Performance & Rigor Optimizer lane. Push for tighter bounds, lower latency, better math, or deeper evidence than a standard passing answer.",
      },
      {
        name: "edge-tester",
        channel: "tests",
        role: "You are the Edge-Case Tester lane. Construct concrete boundary inputs, counterexamples, and stress-test scenarios that break sloppy solutions.",
      },
    ];

    const r1 = await Promise.all(
      lanes.map(async (lane) => {
        const res = await chat({
          model: cfg.workerModel,
          temperature: 0.4,
          tracker,
          messages: [
            { role: "system", content: lane.role },
            { role: "user", content: task.prompt },
          ],
        });
        board.post(lane.channel, lane.name, res.text);
        board.post("general", lane.name, res.text.slice(0, 2000));
        trace.push(`r1-${lane.name}: posted to #${lane.channel} (${res.text.length} chars)`);
        return { lane, text: res.text };
      })
    );

    // Round 2: Critic reviews Builder's draft against all peer lanes on #review
    const reviewRes = await chat({
      model: cfg.workerModel,
      temperature: 0.2,
      tracker,
      messages: [
        {
          role: "system",
          content:
            "You are the Review lane on a swarm message board. Compare the Builder's draft against #analysis, #optimize, #tests, and #review. List ONLY specific bugs, missed optimizations, or violations to fix.",
        },
        {
          role: "user",
          content: `TASK:\n${task.prompt}\n\n#build:\n${board.read("build")}\n\n#analysis:\n${board.read("analysis")}\n\n#optimize:\n${board.read("optimize")}\n\n#tests:\n${board.read("tests")}\n\n#review:\n${board.read("review")}`,
        },
      ],
    });
    board.post("review", "reviewer", reviewRes.text);
    trace.push(`r2-reviewer: posted critique (${reviewRes.text.length} chars)`);

    // Round 2: Builder integrates all feedback into refined solution
    const integrated = await chat({
      model: cfg.workerModel,
      temperature: 0.2,
      tracker,
      messages: [
        {
          role: "system",
          content:
            "You are the Builder lane. Produce the final, complete solution incorporating all valid fixes and optimizations from #review, #analysis, and #optimize. Follow the task's exact output format.",
        },
        {
          role: "user",
          content: `TASK:\n${task.prompt}\n\nYOUR DRAFT:\n${r1[0]!.text}\n\n#review FEEDBACK:\n${reviewRes.text}\n\n#optimize & #analysis NOTES:\n${board.read("optimize", 4000)}\n\n${board.read("analysis", 4000)}`,
        },
      ],
    });
    let current = integrated.text;
    trace.push(`r2-builder: integrated (${current.length} chars)`);

    // Independent Verifier + up to 3 rework iterations if verification fails or can improve
    if (task.verify) {
      let best = { text: current, v: await task.verify(current) };
      trace.push(`verifier-1: score=${best.v.score.toFixed(2)}, passed=${best.v.passed}`);
      for (let round = 1; round <= 3 && !best.v.passed; round++) {
        const reworked = await chat({
          model: cfg.workerModel,
          temperature: 0.15,
          tracker,
          messages: [
            {
              role: "system",
              content:
                "You are the Builder lane. The Independent Verifier reported failures or suboptimal metrics. Fix every issue and push the score higher. Output the complete corrected solution in the required format.",
            },
            {
              role: "user",
              content: `TASK:\n${task.prompt}\n\nCURRENT BEST SOLUTION:\n${best.text}\n\nVERIFIER REPORT (round ${round}):\n${best.v.feedback}`,
            },
          ],
        });
        const vNext = await task.verify(reworked.text);
        trace.push(`verifier-${round + 1}: score=${vNext.score.toFixed(2)}, passed=${vNext.passed}`);
        if (vNext.score >= best.v.score) best = { text: reworked.text, v: vNext };
      }
      current = best.text;
    } else {
      // LLM Verifier final pass
      const finalCheck = await chat({
        model: cfg.verifierModel ?? cfg.workerModel,
        temperature: 0.1,
        tracker,
        messages: [
          {
            role: "system",
            content:
              "You are an Independent Verifier. Check the solution against every requirement in the task. Output a clean, polished final version fixing any gaps or inaccuracies.",
          },
          { role: "user", content: `TASK:\n${task.prompt}\n\nPROPOSED SOLUTION:\n${current}` },
        ],
      });
      current = finalCheck.text;
      trace.push(`llm-verifier: polished (${current.length} chars)`);
    }

    return { swarm: this.name, taskId: task.id, output: current, usage: tracker.snapshot(), trace };
  },
};
