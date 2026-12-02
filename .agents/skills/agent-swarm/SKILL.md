---
name: agent-swarm
description: Use when a task benefits from parallel exploration, continuous optimization against a verifier script, adversarial bug/security auditing, reverse engineering, or cross-referencing 4+ documents — delegates heavy parallel fan-out to cheap/free models via the `swarm` CLI while you remain the orchestrator.
---

# Agent Swarm (`swarm`)

You are the **orchestrator** (frontier intelligence). Delegate high-volume parallel exploration, optimization loops, and multi-document forensics to the `swarm` CLI running `hybrid-best` on cheap/free models (by default, the free Cheaper Inference chat model with the highest 24-hour token volume).

Run `swarm --help` for flags. If `swarm` is not on `PATH`, run `bun run /Users/yongebai/code/agent-swarms/src/cli.ts ...`.

## When to Trigger `swarm`

Reach for `swarm` when parallel search + verification beats a single sequential pass:
- **Continuous optimization**: lowering latency/input delay, speeding up hot loops/SQL/kernels, or tuning heuristics against a benchmark script.
- **Hard verifiable coding / reverse engineering / exploit PoCs**: tasks where writing a strict `--verify-cmd` test harness lets 3 diverse teams iterate until tests pass.
- **Multi-document forensics (4+ files)**: auditing conflicting memos, logs, filings, or PRs via `--docs-dir` (triggers Wave 0 sharding + Librarian contradiction clustering automatically).
- **Adversarial security & bug audits**: parallel formal + red-team + optimizer perspectives.

Keep simple single-file edits, straightforward Q&A, or quick lookups directly in your own turn.

## How to Orchestrate a Swarm Run

1. **Write a crisp spec file** (`prompt.md`) stating the exact inputs, constraints, and required output format.
2. **Write an executable verifier** whenever possible (a tiny script that tests `$CANDIDATE_FILE`).
   - Exit `0` = pass (10/10), non-zero = fail (0/10, stderr/stdout fed back to Round 2 teams).
   - For continuous optimization, print JSON on the last line of stdout:
     `{"passed": true, "score": 9.4, "feedback": "delay=1f, predAcc=81.5%, resim=484"}`
3. **Launch `swarm run`** (defaults to `hybrid-best` on the highest-ranked free chat model, fault-tolerant via `Promise.allSettled`):

```bash
# Verifiable coding / optimization with executable verifier
swarm run \
  --prompt-file /tmp/task.md \
  --verify-cmd "bun run /tmp/verify.ts {file}" \
  --out /tmp/best_solution.txt

# Multi-document forensic synthesis (4+ files in a directory)
swarm run \
  --prompt "Cross-reference all documents and surface every contradiction with [doc_id] citations." \
  --docs-dir ./research/sources \
  --out /tmp/forensic_brief.md
```

4. **Inspect & integrate**: Read `trace` and `output` (or `--out` file) from the JSON response, run your own final sanity check, and integrate the winning result into the codebase or report.

## Choosing Options

- `--swarm hybrid-best` *(default)*: Parallel small teams + Verified Leaderboard + adaptive Wave 0 Librarian. Best overall across weak and strong models.
- `--swarm directed-librarian`: Force information-asymmetric exploration + Librarian pass.
- `--swarm hierarchical-delegent --planner deepseek-v4.1-flash`: Stronger planner decomposing for cheaper workers.
- `swarm models` lists eligible free chat models in default selection order. Omit `--model` to use the first, or supply `--model ID` to pin a model.
- Credentials are loaded automatically from `CHEAPER_INFERENCE_API_KEY` or `~/.config/agent-swarms/env`.
