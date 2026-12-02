#!/usr/bin/env bun
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  baselineBonSwarm,
  directedLibrarianSwarm,
  hfMsgboardSwarm,
  hierarchicalDelegentSwarm,
  hybridBestSwarm,
  parallelTeamsSwarm,
} from "./index.ts";
import { rankedFreeModels } from "./model-rankings.ts";
import type { Swarm, SwarmTask } from "./types.ts";

const SWARM_MAP: Record<string, Swarm> = {
  "hybrid-best": hybridBestSwarm,
  "parallel-teams": parallelTeamsSwarm,
  "hf-msgboard": hfMsgboardSwarm,
  "directed-librarian": directedLibrarianSwarm,
  "hierarchical-delegent": hierarchicalDelegentSwarm,
  "baseline-bon": baselineBonSwarm,
};

function printHelp(): void {
  console.error(`swarm — run AI agent swarms on Cheaper Inference (JSON stdout)

Usage:
  swarm run --prompt "TEXT" | --prompt-file PATH [options]
  swarm list               List swarm architectures
  swarm models             List free chat models by 24-hour token volume

Options for 'swarm run':
  --prompt TEXT          Task prompt inline
  --prompt-file PATH     Read task prompt from file (or '-' for stdin)
  --swarm NAME           Swarm architecture (default: hybrid-best)
                         Choices: ${Object.keys(SWARM_MAP).join(", ")}
  --model ID             Worker model (default: highest-ranked free chat model)
  --planner ID           Planner/verifier model (default: same as --model)
  --verify-cmd CMD       Shell command to verify each candidate.
                         Receives candidate file path via $CANDIDATE_FILE (or replaces {file}).
                         Stdout last line JSON {"passed":bool,"score":0..10,"feedback":"..."}
                         OR plain exit code (0 = pass/10, non-zero = fail/0).
  --verify-timeout MS    Verifier timeout in ms (default: 30000)
  --docs-dir DIR         Load all text/md/json/log files in DIR as partitioned documents
                         (triggers Wave 0 Librarian sharding when >= 4 files)
  --out PATH             Write winning output text to PATH
  --text                 Print only the winning output text on stdout (default: JSON envelope)
`);
}

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string | boolean> } {
  const [cmd = "", ...rest] = argv;
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "-h" || a === "--help") {
      flags.help = true;
    } else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = rest[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    }
  }
  return { cmd, flags };
}

function makeShellVerifier(cmdTemplate: string, timeoutMs: number): NonNullable<SwarmTask["verify"]> {
  return async (candidate: string) => {
    const tmpFile = join(tmpdir(), `swarm-cand-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
    writeFileSync(tmpFile, candidate, "utf8");
    const cmd = cmdTemplate.includes("{file}")
      ? cmdTemplate.replaceAll("{file}", JSON.stringify(tmpFile))
      : cmdTemplate;
    try {
      const proc = Bun.spawn(["sh", "-c", cmd], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, CANDIDATE_FILE: tmpFile },
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try { proc.kill(); } catch {}
      }, timeoutMs);
      const [stdout, stderr, exit] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      clearTimeout(timer);
      if (timedOut) {
        return { passed: false, score: 0, feedback: `Verifier timed out after ${timeoutMs}ms` };
      }
      const trimmedOut = stdout.trim();
      const lastLine = trimmedOut.split("\n").pop() ?? "";
      if (lastLine.startsWith("{") && lastLine.endsWith("}")) {
        try {
          const parsed = JSON.parse(lastLine);
          if (typeof parsed.score === "number" && typeof parsed.passed === "boolean") {
            return {
              passed: parsed.passed,
              score: parsed.score,
              feedback: String(parsed.feedback ?? ""),
            };
          }
        } catch {
          // fall through to exit-code mode
        }
      }
      const feedback = (stderr.trim() || trimmedOut).slice(0, 1500) || `exit code ${exit}`;
      return { passed: exit === 0, score: exit === 0 ? 10 : 0, feedback };
    } finally {
      try { unlinkSync(tmpFile); } catch {}
    }
  };
}

function loadDocsDir(dir: string): Array<{ id: string; title: string; content: string }> {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`--docs-dir is not a directory: ${dir}`);
  }
  const files = readdirSync(dir)
    .filter((f) => !f.startsWith("."))
    .sort();
  const docs: Array<{ id: string; title: string; content: string }> = [];
  for (const f of files) {
    const full = join(dir, f);
    if (!statSync(full).isFile()) continue;
    docs.push({
      id: basename(f).replace(/\.[^.]+$/, ""),
      title: f,
      content: readFileSync(full, "utf8"),
    });
  }
  return docs;
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  if (!cmd || cmd === "-h" || cmd === "--help" || flags.help) {
    printHelp();
    process.exit(0);
  }

  if (cmd === "list") {
    const list = Object.values(SWARM_MAP).map((s) => ({ name: s.name, description: s.description }));
    console.log(JSON.stringify({ ok: true, swarms: list }, null, 2));
    process.exit(0);
  }

  if (cmd === "models") {
    const models = await rankedFreeModels();
    console.log(JSON.stringify({ ok: true, selected: models[0]?.id ?? null, models }, null, 2));
    return;
  }

  if (cmd !== "run") {
    console.error(`Unknown command '${cmd}'. Run 'swarm --help'.`);
    process.exit(2);
  }

  const swarmName = typeof flags.swarm === "string" ? flags.swarm : "hybrid-best";
  const swarm = SWARM_MAP[swarmName];
  if (!swarm) {
    console.error(`Unknown swarm '${swarmName}'. Available: ${Object.keys(SWARM_MAP).join(", ")}`);
    process.exit(2);
  }

  let prompt = "";
  if (typeof flags.prompt === "string") {
    prompt = flags.prompt;
  } else if (typeof flags["prompt-file"] === "string") {
    const pf = flags["prompt-file"];
    prompt = pf === "-" ? await new Response(Bun.stdin.stream()).text() : readFileSync(pf, "utf8");
  }
  prompt = prompt.trim();
  if (!prompt) {
    console.error("Missing --prompt or --prompt-file.");
    process.exit(2);
  }

  const workerModel = typeof flags.model === "string" ? flags.model : (await rankedFreeModels())[0]?.id;
  if (!workerModel) throw new Error("Cheaper Inference lists no free chat models. Use --model to select a model explicitly.");
  const plannerModel = typeof flags.planner === "string" ? flags.planner : workerModel;
  const verifyTimeout = typeof flags["verify-timeout"] === "string" ? Number(flags["verify-timeout"]) || 30_000 : 30_000;

  let documents: SwarmTask["documents"];
  if (typeof flags["docs-dir"] === "string") {
    documents = loadDocsDir(flags["docs-dir"]);
    if (!prompt.includes("--- DOCUMENTS ---")) {
      prompt = `${prompt}\n\n--- DOCUMENTS ---\n${documents.map((d) => `### [${d.id}] ${d.title}\n${d.content}`).join("\n\n")}`;
    }
  }

  const verify = typeof flags["verify-cmd"] === "string" ? makeShellVerifier(flags["verify-cmd"], verifyTimeout) : undefined;

  const task: SwarmTask = {
    id: `cli-${Date.now()}`,
    name: "cli-task",
    prompt,
    verify,
    documents,
  };

  const result = await swarm.run(task, {
    workerModel,
    plannerModel,
    verifierModel: plannerModel,
  });

  if (typeof flags.out === "string") {
    writeFileSync(flags.out, result.output, "utf8");
  }

  if (flags.text) {
    console.log(result.output);
  } else {
    console.log(
      JSON.stringify({
        ok: true,
        swarm: result.swarm,
        model: workerModel,
        planner: plannerModel,
        usage: result.usage,
        trace: result.trace,
        outFile: typeof flags.out === "string" ? flags.out : null,
        output: result.output,
      })
    );
  }
}

main().catch((err) => {
  console.log(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
