import { mkdirSync, writeFileSync } from "node:fs";
import { HARD_EVAL_TASKS } from "./hard_tasks.ts";
import { baselineBonSwarm } from "../swarms/baseline_bon.ts";
import { hfMsgboardSwarm } from "../swarms/hf_msgboard.ts";
import { parallelTeamsSwarm } from "../swarms/parallel_teams.ts";
import { directedLibrarianSwarm } from "../swarms/directed_librarian.ts";
import { hierarchicalDelegentSwarm } from "../swarms/hierarchical_delegent.ts";
import { hybridBestSwarm } from "../swarms/hybrid_best.ts";
import type { Swarm, SwarmConfig } from "../types.ts";

const SWARMS: Swarm[] = [
  baselineBonSwarm,
  hfMsgboardSwarm,
  parallelTeamsSwarm,
  directedLibrarianSwarm,
  hierarchicalDelegentSwarm,
  hybridBestSwarm,
];

interface CellResult {
  swarm: string;
  taskId: string;
  score: number;
  maxScore: number;
  details: string;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  wallMs: number;
  trace: string[];
}

async function main() {
  const args = process.argv.slice(2);
  const taskFlagIdx = args.indexOf("--task");
  const taskFilter = taskFlagIdx !== -1 ? args[taskFlagIdx + 1] : undefined;
  const model = "beam-free";
  const selectedTasks = taskFilter ? HARD_EVAL_TASKS.filter((t) => t.id === taskFilter) : HARD_EVAL_TASKS;

  console.log(`\n=== HARD AGENT SWARM BENCHMARK (model=${model}, 16K max_tokens, high reasoning) ===`);
  console.log(`Swarms: ${SWARMS.map((s) => s.name).join(", ")}`);
  console.log(`Tasks:  ${selectedTasks.map((t) => t.id).join(", ")}\n`);

  const cfg: SwarmConfig = { workerModel: model, plannerModel: model, verifierModel: model };
  const results: CellResult[] = [];

  for (const task of selectedTasks) {
    console.log(`▶ Running HARD task: ${task.id} (${task.name})...`);
    const taskResults = await Promise.all(
      SWARMS.map(async (swarm) => {
        try {
          const run = await swarm.run(task, cfg);
          const grade = await task.evaluate(run.output);
          return {
            swarm: swarm.name,
            taskId: task.id,
            score: grade.score,
            maxScore: grade.maxScore,
            details: grade.details,
            calls: run.usage.calls,
            promptTokens: run.usage.promptTokens,
            completionTokens: run.usage.completionTokens,
            costUsd: run.usage.costUsd,
            wallMs: run.usage.wallMs,
            trace: run.trace,
          } satisfies CellResult;
        } catch (e: any) {
          return {
            swarm: swarm.name,
            taskId: task.id,
            score: 0,
            maxScore: 10,
            details: `ERROR: ${e.message}`,
            calls: 0,
            promptTokens: 0,
            completionTokens: 0,
            costUsd: 0,
            wallMs: 0,
            trace: [`error: ${e.message}`],
          } satisfies CellResult;
        }
      })
    );

    for (const r of taskResults) {
      results.push(r);
      console.log(
        `  ${r.swarm.padEnd(23)} score=${r.score.toFixed(1).padStart(4)}/10 | calls=${r.calls} | ${(r.wallMs / 1000).toFixed(1)}s | ${r.details.split("\n")[0]!.slice(0, 100)}`
      );
    }
    console.log("");
  }

  console.log("=== HARD BENCHMARK SUMMARY ===");
  const header =
    "Swarm".padEnd(23) +
    selectedTasks.map((t) => t.id.slice(0, 11).padStart(13)).join("") +
    "Avg(/10)".padStart(10) +
    "Calls".padStart(7) +
    "AvgSec".padStart(8);
  console.log(header);
  console.log("-".repeat(header.length));

  const summaryRows = SWARMS.map((s) => {
    const mine = results.filter((r) => r.swarm === s.name);
    const avg = mine.reduce((a, b) => a + b.score, 0) / mine.length;
    const totalCalls = mine.reduce((a, b) => a + b.calls, 0);
    const avgSec = mine.reduce((a, b) => a + b.wallMs, 0) / mine.length / 1000;
    const perTask = selectedTasks
      .map((t) => {
        const c = mine.find((r) => r.taskId === t.id);
        return (c ? c.score.toFixed(1) : "-").padStart(13);
      })
      .join("");
    console.log(
      s.name.padEnd(23) + perTask + avg.toFixed(2).padStart(10) + String(totalCalls).padStart(7) + `${avgSec.toFixed(1)}s`.padStart(8)
    );
    return { swarm: s.name, avg, totalCalls, avgSec };
  });

  mkdirSync("results", { recursive: true });
  const suffix = taskFilter ? `-${taskFilter}` : "";
  const outPath = `results/hard-benchmark-beam-free${suffix}.json`;
  writeFileSync(outPath, JSON.stringify({ model, summary: summaryRows, results }, null, 2));
  console.log(`\nSaved full results to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
