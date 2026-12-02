# agent-swarms

A TypeScript/Bun comparative framework and benchmark suite for **6 AI agent swarm architectures**, built on [Cheaper Inference](https://cheaperinference.com) (`beam-free`, DeepSeek, Qwen, etc.) and grounded in recent swarm scaling research ([HuggingFace `scaling-swarms`](https://huggingface.co/spaces/HuggingFaceSwarms/scaling-swarms), [Parallel Agent Teams arXiv:2611.09798](https://arxiv.org/abs/2611.09798), [Recursive Collective Intelligence arXiv:2611.32606](https://arxiv.org/abs/2611.32606), and [Delegent arXiv:2611.33098](https://arxiv.org/abs/2611.33098)).

## Swarms Implemented (`src/swarms/`)

| Swarm | Architecture | Best For |
|---|---|---|
| **`hybrid-best`** *(Winner)* | Fault-tolerant (`Promise.allSettled`) **Parallel Small Teams + Verified Leaderboard + Adaptive Directed-Librarian Wave 0** | Best all-around across weak & strong models: fastest, fewest calls, resilient to stragglers |
| **`parallel-teams`** | K=3 diverse small teams (Solver → Verifier/Refiner) in parallel + Verifier Tournament | High-variance verifiable tasks & escaping idea basins |
| **`hf-msgboard`** | Lane-scoped async `MsgBoard` (`#build`, `#analysis`, `#review`, `#general`) + Independent Verifier & rework | Long-horizon multi-lane repos with strong models |
| **`directed-librarian`** | Information-asymmetric exploration → Librarian contradiction/pattern clustering → verified synthesis | Multi-document forensics & research synthesis |
| **`hierarchical-delegent`** | Stronger Planner decomposes into atomic subtasks → cheap workers fan out → Verifier assembles | Asymmetric model routing (frontier planner + dirt-cheap workers) |
| **`baseline-bon`** | Compute-matched Best-of-N independent parallel workers + Verifier selection | Fast 1-shot baseline to verify whether collaboration beats raw sampling |

## Hard Benchmark Results (`beam-free`, 16K max tokens, high reasoning, $0.00 cost)

Tasks (`src/eval/hard_tasks.ts`):
1. **`reverse-eng-vm`**: Decompile a stripped 53-instruction 16-bit fighting-game bytecode VM (50 randomized fuzz vectors) + crack a 4-step `0xCAFE` unlock sequence.
2. **`exploit-poc`**: Audit a 3-module Node backend and write an executable JS PoC capturing 5 live CTF flags (JWT `alg:none`, `__proto__` pollution, negative transfer vault drain, pre-normalization path traversal, LCG PRNG reset hijack).
3. **`forensic-research`**: Cross-reference 12 noisy financial/engineering documents to uncover 8 buried cross-document anomalies & accounting manipulations.
4. **`netcode-v2`**: Continuous-metric 60Hz Melee-style rollback netcode optimization (bit-exact sync, adaptive calm/jittery delay, stateful input prediction, minimal resimulated frames).

| Swarm | `reverse-eng-vm` | `exploit-poc` | `forensic-research` | `netcode-v2` | Avg |
|---|---:|---:|---:|---:|---:|
| **`hybrid-best`** | **10.0** (3 calls, 89s) | **10.0** (3 calls, 84s) | **10.0** (9 calls, 190s) | **9.4** (2 calls, 542s) | **9.85/10** |
| **`directed-librarian`** | 10.0 (6 calls, 270s) | 10.0 (7 calls, 227s) | 10.0 (16 calls, 207s) | 9.4 (6 calls, 828s) | **9.85/10** |
| **`hf-msgboard`** | 10.0 (7 calls, 237s) | 10.0 (9 calls, 302s) | 10.0 (8 calls, 270s) | 9.4 (7 calls, 1386s) | **9.85/10** |
| **`parallel-teams`** | 10.0 (4 calls, 97s) | 10.0 (5 calls, 86s) | 10.0 (13 calls, 386s) | timeout (`Promise.all`) | — |
| **`baseline-bon`** | 10.0 (12 calls, 120s) | 10.0 (12 calls, 104s) | 10.0 (13 calls, 153s) | timeout (`Promise.all`) | — |
| **`hierarchical-delegent`** | 10.0 (7 calls, 272s) | 10.0 (7 calls, 203s) | 10.0 (7 calls, 220s) | timeout (`Promise.all`) | — |

### Why `hybrid-best` Won
- **Fastest & fewest calls**: 17 total calls across all 4 hard tasks (early-exits immediately when Round 1 clears the programmatic verifier; 2.5× faster than `hf-msgboard` on `netcode-v2` and 2× faster than `parallel-teams` on `forensic-research`).
- **Fault-tolerant under tail latency**: Uses `Promise.allSettled` so a single straggler/timeout never aborts completed work from peer teams.
- **Signal-only Verified Leaderboard**: Shares only the top verified candidate + exact verifier diff feedback between rounds, preventing weak-model chatter from poisoning good drafts.
- **Adaptive Wave 0 Librarian**: Activates document sharding + contradiction clustering only when `task.documents` has ≥4 sources, keeping zero overhead on coding/optimization tasks.

## Quick Start

```bash
bun install
bun link          # installs `swarm` globally on PATH

# Set your Cheaper Inference API key (or save to ~/.config/agent-swarms/env with chmod 600)
export CHEAPER_INFERENCE_API_KEY="ci_live_..."

# Run a swarm via CLI (defaults to hybrid-best on the free chat model with the most tokens served in 24h)
swarm list
swarm models      # free chat models and their platform-wide 24-hour ranks
swarm run --prompt "Solve X..." --verify-cmd "bun run verify.ts {file}" --out result.txt
swarm run --prompt "Find every contradiction..." --docs-dir ./docs --out brief.md

# Run the hard benchmark suite on beam-free
bun run bench:hard
bun run bench:hard -- --task netcode-v2

# Typecheck
bun run typecheck
```

## Agent Skill (Cursor, Claude Code, Codex/ChatGPT)

The skill lives at `.agents/skills/agent-swarm/SKILL.md` (with `.claude/skills` and `.cursor/skills` symlinked to `../.agents/skills`). Globally installed to `~/.agents/skills/agent-swarm` and symlinked for Claude (`~/.claude/skills`), Cursor (`~/.cursor/skills/agent-swarm`), and Codex/ChatGPT (`~/.codex/skills/agent-swarm`).

## Library Usage

```ts
import { hybridBestSwarm } from "./src/index.ts";

const result = await hybridBestSwarm.run(
  {
    id: "my-task",
    name: "Optimize parser",
    prompt: "...",
    verify: async (code) => ({ passed: true, score: 10, feedback: "ok" }),
  },
  { workerModel: "beam-free", plannerModel: "beam-free", verifierModel: "beam-free" }
);
console.log(result.output, result.usage, result.trace);
```
