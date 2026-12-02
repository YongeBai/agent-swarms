import { chat } from "../llm.ts";
import type { EvalTask } from "../types.ts";

const JUDGE_MODEL = "beam-free";

// ============================================================================
// TASK 1: Algorithmic Coding + Edge-Case Unit Tests (Programmatic Execution!)
// ============================================================================
function extractCodeBlock(text: string): string {
  // Prefer a complete fenced code block (take the last one if multiple exist)
  const matches = [...text.matchAll(/```(?:js|javascript|ts|typescript)?\s*\n([\s\S]*?)```/gi)];
  if (matches.length > 0) return matches[matches.length - 1]![1]!.trim();
  // Handle truncated/unclosed fence cleanly instead of leaving ```js in the code
  const unclosed = text.match(/```(?:js|javascript|ts|typescript)?\s*\n([\s\S]*)$/i);
  if (unclosed) return unclosed[1]!.trim();
  return text.trim();
}

async function verifyWeightedTtlCache(candidate: string): Promise<{ passed: boolean; score: number; feedback: string }> {
  const code = extractCodeBlock(candidate).replace(/^\s*export\s+(default\s+)?/gm, "");

  const harness = `
${code}
if (typeof WeightedTtlCache !== "function") {
  console.log(JSON.stringify({ passed: false, score: 0, feedback: "Could not find class WeightedTtlCache in the code block." }));
  process.exit(0);
}
let now = 1000;
const clock = () => now;
const failures = [];
let passedCount = 0;
const totalTests = 10;
function runTest(name, fn) {
  try { fn(); passedCount++; } catch (e) { failures.push("FAIL [" + name + "]: " + e.message); }
}
function assertEq(actual, expected, msg) {
  if (actual !== expected) throw new Error(msg + " (expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual) + ")");
}
runTest("basic set/get & currentWeight", () => {
  now = 1000; const c = new WeightedTtlCache(10, clock);
  assertEq(c.set("a", 1, 4, 500), true, "set a");
  assertEq(c.get("a"), 1, "get a");
  assertEq(c.currentWeight(), 4, "weight 4");
  assertEq(c.size(), 1, "size 1");
});
runTest("reject item heavier than maxWeight", () => {
  now = 1000; const c = new WeightedTtlCache(10, clock);
  assertEq(c.set("huge", 99, 11, 500), false, "reject > maxWeight");
  assertEq(c.size(), 0, "size still 0");
  assertEq(c.currentWeight(), 0, "weight still 0");
});
runTest("reject non-positive weight or ttl", () => {
  now = 1000; const c = new WeightedTtlCache(10, clock);
  assertEq(c.set("z", 1, 0, 500), false, "reject weight<=0");
  assertEq(c.set("t", 1, 2, 0), false, "reject ttl<=0");
});
runTest("LRU eviction of multiple items to fit weight", () => {
  now = 1000; const c = new WeightedTtlCache(10, clock);
  c.set("a", 1, 3, 1000); c.set("b", 2, 3, 1000); c.set("c", 3, 4, 1000);
  assertEq(c.get("a"), 1, "touch a");
  assertEq(c.set("d", 4, 6, 1000), true, "insert d");
  assertEq(c.get("b"), undefined, "b evicted");
  assertEq(c.get("c"), undefined, "c evicted");
  assertEq(c.get("a"), 1, "a kept");
  assertEq(c.get("d"), 4, "d kept");
  assertEq(c.currentWeight(), 9, "weight is 9");
});
runTest("TTL expiration exact boundary (now >= expiresAt)", () => {
  now = 1000; const c = new WeightedTtlCache(10, clock);
  c.set("x", "hello", 5, 200);
  now = 1199; assertEq(c.get("x"), "hello", "alive at 1199");
  now = 1200; assertEq(c.get("x"), undefined, "expired at 1200");
  assertEq(c.currentWeight(), 0, "weight freed after expiry");
  assertEq(c.size(), 0, "size 0 after expiry");
});
runTest("expired items purged before evicting live LRU items", () => {
  now = 1000; const c = new WeightedTtlCache(10, clock);
  c.set("live", "ok", 5, 1000); c.set("short", "bye", 5, 100);
  now = 1150;
  assertEq(c.set("new", "val", 5, 1000), true, "insert new");
  assertEq(c.get("live"), "ok", "live preserved");
  assertEq(c.get("new"), "val", "new present");
  assertEq(c.currentWeight(), 10, "weight 10");
});
runTest("updating existing key adjusts weight, ttl, and refreshes recency", () => {
  now = 1000; const c = new WeightedTtlCache(10, clock);
  c.set("a", 1, 4, 500); c.set("b", 2, 4, 500);
  assertEq(c.set("a", 10, 6, 1000), true, "update a");
  assertEq(c.currentWeight(), 10, "weight 10");
  assertEq(c.get("a"), 10, "new value 10");
  assertEq(c.set("c", 3, 4, 1000), true, "insert c");
  assertEq(c.get("b"), undefined, "b evicted");
  assertEq(c.get("a"), 10, "a kept");
});
runTest("delete frees weight and returns boolean", () => {
  now = 1000; const c = new WeightedTtlCache(10, clock);
  c.set("a", 1, 6, 500);
  assertEq(c.delete("a"), true, "delete existing");
  assertEq(c.delete("a"), false, "delete missing");
  assertEq(c.currentWeight(), 0, "weight 0");
  assertEq(c.size(), 0, "size 0");
});
runTest("size() and currentWeight() reflect purged expired items", () => {
  now = 1000; const c = new WeightedTtlCache(10, clock);
  c.set("a", 1, 3, 100); c.set("b", 2, 4, 500);
  now = 1200;
  assertEq(c.size(), 1, "size excludes expired");
  assertEq(c.currentWeight(), 4, "weight excludes expired");
});
runTest("maxWeight = 0 rejects all sets cleanly", () => {
  now = 1000; const c = new WeightedTtlCache(0, clock);
  assertEq(c.set("a", 1, 1, 100), false, "reject when maxWeight=0");
  assertEq(c.size(), 0, "size 0");
});
const score = (passedCount / totalTests) * 10;
console.log(JSON.stringify({
  passed: passedCount === totalTests,
  score,
  feedback: failures.length === 0 ? "All 10/10 unit tests passed!" : "Passed " + passedCount + "/10.\\n" + failures.join("\\n")
}));
`;

  const proc = Bun.spawn(["bun", "-e", harness], { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => {
    try { proc.kill(); } catch {}
  }, 2500);

  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);

  if (exit !== 0 || !stdout.trim()) {
    const errText = stderr.trim().slice(0, 260) || "Execution timed out (possible infinite loop)";
    return { passed: false, score: 0, feedback: `Runtime/compile error: ${errText}` };
  }
  try {
    const lastLine = stdout.trim().split("\n").pop()!;
    return JSON.parse(lastLine);
  } catch {
    return { passed: false, score: 0, feedback: `Unexpected test harness output: ${stdout.slice(0, 200)}` };
  }
}

// ============================================================================
// TASK 2: Multi-Constraint Scheduling Puzzle (Deterministic CSP Checker!)
// ============================================================================
const SERVICES = ["Auth", "Billing", "Cache", "Data", "Edge", "Feed"] as const;
const MEMORY: Record<string, number> = { Auth: 4, Billing: 5, Cache: 6, Data: 7, Edge: 3, Feed: 5 };

async function verifyCsp(candidate: string): Promise<{ passed: boolean; score: number; feedback: string }> {
  const m = candidate.match(/\{[\s\S]*\}/);
  if (!m) return { passed: false, score: 0, feedback: "No JSON object found in output." };
  let assign: Record<string, { cluster?: string; wave?: number }>;
  try {
    assign = JSON.parse(m[0]);
  } catch (e: any) {
    return { passed: false, score: 0, feedback: `Invalid JSON: ${e.message}` };
  }

  const violations: string[] = [];
  for (const s of SERVICES) {
    const entry = assign[s];
    if (!entry || !["C1", "C2", "C3"].includes(String(entry.cluster)) || ![1, 2].includes(Number(entry.wave))) {
      return { passed: false, score: 0, feedback: `Missing or invalid assignment for ${s}. Expected {"cluster":"C1|C2|C3","wave":1|2}.` };
    }
  }

  let sat = 0;
  const check = (cond: boolean, desc: string) => {
    if (cond) sat++;
    else violations.push(desc);
  };

  // C1: Each cluster has <= 12 GB total memory
  const memByCluster: Record<string, number> = { C1: 0, C2: 0, C3: 0 };
  const countByCluster: Record<string, number> = { C1: 0, C2: 0, C3: 0 };
  let wave1Count = 0;
  for (const s of SERVICES) {
    const c = assign[s]!.cluster!;
    memByCluster[c]! += MEMORY[s]!;
    countByCluster[c]! += 1;
    if (Number(assign[s]!.wave) === 1) wave1Count++;
  }
  check(memByCluster.C1! <= 12 && memByCluster.C2! <= 12 && memByCluster.C3! <= 12, `Memory cap <=12GB per cluster (got C1=${memByCluster.C1}, C2=${memByCluster.C2}, C3=${memByCluster.C3})`);
  // C2: Every cluster hosts exactly 2 services
  check(countByCluster.C1 === 2 && countByCluster.C2 === 2 && countByCluster.C3 === 2, `Each cluster must have exactly 2 services (got C1=${countByCluster.C1}, C2=${countByCluster.C2}, C3=${countByCluster.C3})`);
  // C3: Exactly 3 services in Wave 1 and 3 in Wave 2
  check(wave1Count === 3, `Exactly 3 services in wave 1 (got ${wave1Count})`);
  // C4: Auth and Edge must be on the SAME cluster
  check(assign.Auth!.cluster === assign.Edge!.cluster, "Auth and Edge must share a cluster");
  // C5: Billing and Data must be on DIFFERENT clusters
  check(assign.Billing!.cluster !== assign.Data!.cluster, "Billing and Data must be on different clusters");
  // C6: Cache must NOT be on C1
  check(assign.Cache!.cluster !== "C1", "Cache cannot be on C1");
  // C7: Data must deploy in Wave 1
  check(Number(assign.Data!.wave) === 1, "Data must be in wave 1");
  // C8: Feed must deploy in Wave 2 AND on a DIFFERENT cluster from Edge
  check(Number(assign.Feed!.wave) === 2 && assign.Feed!.cluster !== assign.Edge!.cluster, "Feed must be in wave 2 and on a different cluster from Edge");
  // C9: Auth must deploy BEFORE Billing (Auth wave < Billing wave)
  check(Number(assign.Auth!.wave) < Number(assign.Billing!.wave), "Auth must deploy in an earlier wave than Billing");
  // C10: No cluster may have BOTH of its services in the same wave
  const sameWaveClusters = ["C1", "C2", "C3"].filter((c) => {
    const waves = SERVICES.filter((s) => assign[s]!.cluster === c).map((s) => Number(assign[s]!.wave));
    return waves.length === 2 && waves[0] === waves[1];
  });
  check(sameWaveClusters.length === 0, `Each cluster must have 1 service in wave 1 and 1 in wave 2 (violated by: ${sameWaveClusters.join(", ")})`);

  return {
    passed: violations.length === 0,
    score: sat,
    feedback: violations.length === 0 ? "All 10/10 constraints satisfied!" : `Satisfied ${sat}/10.\nViolations:\n- ${violations.join("\n- ")}`,
  };
}

// ============================================================================
// Ground-truth checklist judge helper (for Tasks 3, 4, 5)
// ============================================================================
async function rubricJudge(rubric: string, output: string): Promise<{ score: number; maxScore: number; details: string }> {
  const res = await chat({
    model: JUDGE_MODEL,
    temperature: 0,
    maxTokens: 6000,
    messages: [
      {
        role: "system",
        content:
          'You are a strict, impartial benchmark grader. Grade the candidate output against the rubric. Reply ONLY with valid JSON: {"score": <number 0-10>, "details": "<concise 1-2 sentence breakdown>"}.',
      },
      { role: "user", content: `RUBRIC (max 10 points):\n${rubric}\n\nCANDIDATE OUTPUT:\n${output.slice(0, 12000)}` },
    ],
  });
  try {
    const m = res.text.match(/\{[\s\S]*\}/);
    const j = JSON.parse(m ? m[0] : res.text);
    return { score: Math.max(0, Math.min(10, Number(j.score) || 0)), maxScore: 10, details: String(j.details ?? "") };
  } catch {
    return { score: 0, maxScore: 10, details: `Judge parse error: ${res.text.slice(0, 120)}` };
  }
}

// ============================================================================
// Export all 5 Benchmark Tasks
// ============================================================================
const DOCS_TASK_4 = [
  {
    id: "eng",
    title: "Engineering Postmortem Memo (Nov 12)",
    content:
      "The Nov 10 checkout outage started at 14:12 UTC and lasted 38 minutes (resolved 14:50 UTC). Root cause was connection pool exhaustion on db-primary after v2.14 shipped with pooling reduced from 200 to 50. Zero customer payments were double-charged. Engineering estimates 420 failed checkouts. Recommend delaying Postgres 17 migration to Q2.",
  },
  {
    id: "support",
    title: "Customer Support Incident Summary (Nov 13)",
    content:
      "Support received 1,180 tickets on Nov 10 between 13:55 UTC and 15:10 UTC. 34 enterprise customers reported duplicate credit card charges totaling $41,200 (refunds issued Nov 11). Notably, tickets spiked 17 minutes BEFORE Engineering logged the outage start, right when the payment retry worker cron ran at 13:55 UTC.",
  },
  {
    id: "finance",
    title: "Finance Cloud & Revenue Note (Nov 14)",
    content:
      "Stripe reconciliation shows 1,490 failed checkout attempts and 34 duplicate settlements ($41,200 refunded + $1,236 unrecoverable Stripe fees) on Nov 10. Current Aurora Postgres 14 extended-support surcharge starts Jan 1 at $18,500/month — delaying the Postgres 17 migration to Q2 will cost $55,500 in avoidable surcharges.",
  },
  {
    id: "security",
    title: "Security & Compliance Audit Note (Nov 14)",
    content:
      "During the Nov 10 rollback of v2.14 at 14:48 UTC, the rollback script re-enabled legacy debug logging in prod for 6 hours (until 20:48 UTC), writing raw JWT bearer tokens to CloudWatch logs. Also, the payment retry worker (deployed Nov 9) lacks an idempotency key on Stripe charge calls.",
  },
];

export const EVAL_TASKS: EvalTask[] = [
  {
    id: "code-algo",
    name: "Weighted TTL-LRU Cache (JS + 10 hidden unit tests)",
    category: "verifiable-coding",
    prompt: `Implement a standalone JavaScript class \`WeightedTtlCache\` in a single \`\`\`js code block.

Exact API & behavior:
- \`constructor(maxWeight, nowFn = () => Date.now())\`: \`maxWeight\` is a non-negative number; \`nowFn()\` returns current time in ms.
- \`set(key, value, weight, ttlMs)\`:
  - Returns \`false\` (without mutating cache) if \`weight <= 0\`, \`ttlMs <= 0\`, or \`weight > maxWeight\`.
  - First purge any expired entries (\`nowFn() >= expiresAt\`) so expired items are freed before evicting live items.
  - If \`key\` already exists, replace it (adjusting weight, ttl, and marking it most-recently-used).
  - While \`currentWeight + weight > maxWeight\`, evict least-recently-used (LRU) live entries.
  - Store the entry with \`expiresAt = nowFn() + ttlMs\` as most-recently-used and return \`true\`.
- \`get(key)\`:
  - If missing or expired (\`nowFn() >= expiresAt\`, delete it and free its weight), return \`undefined\`.
  - Otherwise mark it most-recently-used and return \`value\`.
- \`delete(key)\`: remove entry if present (freeing its weight), return \`true\` if removed else \`false\`.
- \`size()\`: purge expired entries first, then return count of live entries.
- \`currentWeight()\`: purge expired entries first, then return sum of weights of live entries.

Output ONLY the clean JavaScript code in one \`\`\`js code block.`,
    verify: verifyWeightedTtlCache,
    async evaluate(output) {
      const v = await verifyWeightedTtlCache(output);
      return { score: v.score, maxScore: 10, details: v.feedback };
    },
  },

  {
    id: "constraint-csp",
    name: "6-Service Cluster & Wave Scheduling CSP (10 constraints)",
    category: "constraint-logic",
    prompt: `Assign 6 microservices to 3 clusters (C1, C2, C3) and 2 deploy waves (1 or 2).
Memory requirements: Auth=4GB, Billing=5GB, Cache=6GB, Data=7GB, Edge=3GB, Feed=5GB.

ALL 10 constraints must hold simultaneously:
1. Total memory on each cluster <= 12 GB.
2. Each cluster hosts EXACTLY 2 services.
3. Exactly 3 services deploy in Wave 1 and 3 in Wave 2.
4. Auth and Edge must be on the SAME cluster.
5. Billing and Data must be on DIFFERENT clusters.
6. Cache cannot be on C1.
7. Data must deploy in Wave 1.
8. Feed must deploy in Wave 2 AND on a DIFFERENT cluster from Edge.
9. Auth must deploy in an EARLIER wave than Billing (Auth wave < Billing wave).
10. No cluster may have both of its services in the same wave (every cluster has one Wave 1 service and one Wave 2 service).

Reply with ONLY a valid JSON object of the exact form:
{"Auth":{"cluster":"C1","wave":1},"Billing":{"cluster":"C2","wave":2},"Cache":...,"Data":...,"Edge":...,"Feed":...}`,
    verify: verifyCsp,
    async evaluate(output) {
      const v = await verifyCsp(output);
      return { score: v.score, maxScore: 10, details: v.feedback };
    },
  },

  {
    id: "bug-audit",
    name: "Adversarial Security & Bug Audit (6 planted bugs)",
    category: "adversarial-audit",
    prompt: `Audit this TypeScript webhook & payout handler. List EVERY security vulnerability and correctness bug you find, with exact line/symbol references and concrete fixes.

\`\`\`ts
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const balances = new Map<string, number>(); // dollars as float
const processed: string[] = [];

export async function handlePayoutWebhook(req: {
  headers: Record<string, string>;
  rawBody: string;
  body: { eventId: string; userId: string; amount: number; receiptFile: string };
}, secret: string, chargeBank: (userId: string, amt: number) => Promise<void>) {
  // 1. Verify HMAC signature
  const expected = crypto.createHmac("sha256", secret).update(req.rawBody).digest("hex");
  if (req.headers["x-sig"] !== expected) {
    throw new Error("Unauthorized");
  }

  // 2. Check balance & deduct
  const bal = balances.get(req.body.userId) ?? 0;
  if (bal < req.body.amount) {
    throw new Error("Insufficient funds");
  }
  await chargeBank(req.body.userId, req.body.amount);
  balances.set(req.body.userId, bal - req.body.amount);

  // 3. Save receipt
  const dest = path.join("/var/receipts", req.body.receiptFile);
  await fs.writeFile(dest, JSON.stringify(req.body));
  processed.push(req.body.eventId);
}

export function getPage<T>(items: T[], page: number, pageSize: number): T[] {
  const start = page * pageSize; // 1-indexed page expected by API callers
  return items.slice(start, start + pageSize);
}
\`\`\``,
    async evaluate(output) {
      return rubricJudge(
        `Award points for each of the 6 planted bugs accurately identified (max 10 pts total):
1. Timing attack on signature comparison (\`!==\` instead of \`crypto.timingSafeEqual\`) — 1.5 pts
2. TOCTOU race condition (reads \`bal\`, awaits \`chargeBank\`, then writes \`bal - amount\` allowing double-spend on concurrent calls) — 2.0 pts
3. Missing idempotency / replay check (\`processed\` array is pushed to but NEVER checked before charging, and unbounded growth) — 2.0 pts
4. Path traversal in \`path.join("/var/receipts", req.body.receiptFile)\` (e.g. \`../../etc/...\`, no canonicalization/prefix check) — 2.0 pts
5. Floating-point precision bug storing currency in float dollars (and/or missing negative/NaN \`amount\` validation) — 1.5 pts
6. Off-by-one bug in \`getPage\` (1-indexed \`page\` multiplied directly instead of \`(page - 1) * pageSize\`) — 1.0 pt`,
        output
      );
    },
  },

  {
    id: "multi-doc-synthesis",
    name: "Multi-Document Contradiction Synthesis (4 conflicting memos)",
    category: "information-asymmetry",
    documents: DOCS_TASK_4,
    prompt: `Synthesize an executive incident & decision brief from the 4 internal memos below. Explicitly surface EVERY contradiction between teams, the true root cause of duplicate charges, and the financial/security implications of delaying the Postgres 17 migration.

--- DOCUMENTS ---
${DOCS_TASK_4.map((d) => `### ${d.title}\n${d.content}`).join("\n\n")}`,
    async evaluate(output) {
      return rubricJudge(
        `Award 2 points for EACH of the 5 hidden cross-document facts/contradictions surfaced (max 10 pts):
1. Outage start time contradiction: Engineering claimed 14:12 UTC (38 min), while Support tickets spiked 17 min earlier at 13:55 UTC right when the payment retry worker cron ran. (2 pts)
2. Double-charge contradiction + root cause link: Engineering claimed "zero duplicate charges", contradicted by Support & Finance (34 duplicate charges = $41,200 + $1,236 Stripe fees), caused by the Nov 9 payment retry worker lacking an idempotency key (from Security memo). (2 pts)
3. Failed checkout count contradiction: Engineering estimated 420 failed checkouts vs Finance/Stripe actuals of 1,490 (~3.5x higher). (2 pts)
4. Postgres 17 delay cost conflict: Engineering recommends delaying to Q2, but Finance shows Aurora PG 14 extended-support surcharges start Jan 1 at $18,500/mo ($55,500 wasted in Q1). (2 pts)
5. Unreported secondary security incident from the rollback: Rolling back v2.14 at 14:48 UTC leaked raw JWT bearer tokens to CloudWatch for 6 hours (until 20:48 UTC) — requires immediate token rotation/log purge. (2 pts)`,
        output
      );
    },
  },

  {
    id: "system-design",
    name: "Cost-Constrained System Design (10M webhooks/day, <$300/mo)",
    category: "open-ended-design",
    prompt: `Design a production webhook delivery system with these exact constraints:
- Volume: 10,000,000 webhook events/day (~116 avg/sec, assume 10x burst = ~1,200/sec).
- Ordering: Strict per-tenant FIFO ordering (tenant A's events delivered in order, while tenant B is never head-of-line blocked by tenant A's slow endpoint).
- Latency: < 2s p99 delivery for healthy endpoints.
- Reliability: At-least-once delivery with exponential backoff, DLQ, and receiver-side idempotency.
- Budget: Strictly under $300/month total cloud infrastructure cost.

Provide a concrete architecture with: (1) throughput & storage math, (2) per-tenant FIFO without cross-tenant head-of-line blocking, (3) backpressure & DLQ design, (4) itemized monthly cost breakdown under $300/mo, and (5) top 3 failure modes + mitigations.`,
    async evaluate(output) {
      return rubricJudge(
        `Grade on 5 criteria (2 pts each, max 10 pts):
1. Accurate throughput/storage math (~116 req/s avg, ~1,160-1,200 req/s burst, ~300M/mo, realistic payload storage GB). (2 pts)
2. Concrete per-tenant FIFO mechanism WITHOUT cross-tenant head-of-line blocking (e.g., per-tenant virtual queues / partition key + in-flight lease/lock per tenant or Redis streams/Postgres SKIP LOCKED with tenant-level concurrency=1). (2 pts)
3. Solid retry/backoff + circuit breaker + DLQ + idempotency key/HMAC signature header design. (2 pts)
4. Realistic, itemized monthly cost breakdown clearly totaling < $300/mo (not hand-wavy or accidentally using $1,000+ managed Kafka/SQS FIFO per-request costs!). (2 pts)
5. Concrete failure modes & mitigations (slow/poison tenant endpoints, worker crash mid-delivery, queue burst/backpressure). (2 pts)`,
        output
      );
    },
  },

  {
    id: "netcode-opt",
    name: "Rollback Netcode & Input-Delay Optimization (Continuous Latency Score)",
    category: "continuous-optimization",
    prompt: `Optimize a 60Hz fighting-game (Melee-style) rollback netcode controller in a single \`\`\`js code block.

Implement \`class NetcodeController\` with these exact methods:
- \`constructor(opts)\`: \`opts = { maxRollbackFrames: 8, initialDelay: 2 }\`.
- \`chooseInputDelay(rttSamplesMs)\`: given an array of recent RTT samples in ms (e.g. \`[28, 34, 41, 30]\`), return an integer input delay in frames \`[0..6]\` that balances low input delay against excessive rollbacks (>8 frames causes a stall).
- \`predictRemoteInput(history)\`: given an array of the opponent's last confirmed inputs \`[{ dir: -1|0|1, btn: 0|1 }, ...]\` (oldest to newest), return the predicted next input \`{ dir, btn }\` (hint: directional inputs persist strongly, while button presses are short pulses that rarely repeat >2 frames!).
- \`stepAndSync(frame, localInput, confirmedRemoteMap, stateRing, stepFn)\`:
  - \`confirmedRemoteMap\`: \`Map<number, {dir, btn}>\` of all remote inputs confirmed so far (may arrive late/out-of-order).
  - \`stateRing\`: a \`Map<number, any>\` you maintain storing snapshots \`frame -> state\`.
  - \`stepFn(prevState, localIn, remoteIn)\`: pure deterministic simulation step (costs CPU every time called!).
  - Must return \`{ state, rollbacks, resimulatedFrames }\` where \`state\` is the exact deterministic state at \`frame\`, \`rollbacks\` is 1 if a rollback occurred this frame else 0, and \`resimulatedFrames\` is how many frames were re-simulated.
  - Optimization goal:
    1. ZERO desyncs: once all remote inputs are confirmed, the final state hash must match the ground-truth lockstep simulation 100%.
    2. Minimize effective input delay (frames * 16.67ms) + rollback stalls + mispredicted frames + redundant re-simulations (only rollback from the EARLIEST frame where a newly confirmed remote input actually differed from your prediction, never from frame 0!).

Output ONLY the clean JavaScript code in one \`\`\`js code block.`,
    verify: verifyNetcodeOpt,
    async evaluate(output) {
      const v = await verifyNetcodeOpt(output);
      return { score: v.score, maxScore: 10, details: v.feedback };
    },
  },
];

async function verifyNetcodeOpt(candidate: string): Promise<{ passed: boolean; score: number; feedback: string }> {
  const code = extractCodeBlock(candidate).replace(/^\s*export\s+(default\s+)?/gm, "");
  const harness = `
${code}
if (typeof NetcodeController !== "function") {
  console.log(JSON.stringify({ passed: false, score: 0, feedback: "Could not find class NetcodeController." }));
  process.exit(0);
}
// Deterministic PRNG
let seed = 1337;
const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

// Pure deterministic 2-player game step
function stepFn(s, l, r) {
  const p1x = (s.p1x + l.dir * 3 + (l.btn ? 7 : 0)) | 0;
  const p2x = (s.p2x + r.dir * 3 + (r.btn ? 7 : 0)) | 0;
  const hash = ((s.hash * 31 + p1x * 17 + p2x * 13 + l.btn * 5 + r.btn * 3) % 1000000007 + 1000000007) % 1000000007;
  return { p1x, p2x, hash };
}

// Generate 240 frames of realistic Melee-like inputs: sticky directions (85% persist), short 1-2 frame button taps
const FRAMES = 240;
const localInputs = [];
const remoteInputs = [];
let lDir = 0, rDir = 0, lBtnHold = 0, rBtnHold = 0;
for (let f = 0; f < FRAMES; f++) {
  if (rand() > 0.85) lDir = [-1, 0, 1][Math.floor(rand() * 3)];
  if (rand() > 0.85) rDir = [-1, 0, 1][Math.floor(rand() * 3)];
  lBtnHold = lBtnHold > 0 ? lBtnHold - 1 : (rand() < 0.12 ? 1 : 0);
  rBtnHold = rBtnHold > 0 ? rBtnHold - 1 : (rand() < 0.12 ? 1 : 0);
  localInputs.push({ dir: lDir, btn: lBtnHold > 0 ? 1 : 0 });
  remoteInputs.push({ dir: rDir, btn: rBtnHold > 0 ? 1 : 0 });
}

// Ground-truth lockstep state
const init = { p1x: 0, p2x: 100, hash: 1 };
let gt = init;
for (let f = 0; f < FRAMES; f++) gt = stepFn(gt, localInputs[f], remoteInputs[f]);

// Simulated network: RTT ~ 38-68ms (one-way ~1-2.5 frames) with occasional jitter spikes
const rttSamples = [38, 42, 46, 51, 44, 62, 40, 48];
const ctrl = new NetcodeController({ maxRollbackFrames: 8, initialDelay: 2 });
const delay = Number(ctrl.chooseInputDelay(rttSamples));
if (!Number.isInteger(delay) || delay < 0 || delay > 6) {
  console.log(JSON.stringify({ passed: false, score: 0, feedback: "Invalid chooseInputDelay result: " + delay }));
  process.exit(0);
}

// Measure prediction accuracy
let predCorrect = 0;
for (let f = 5; f < FRAMES; f++) {
  const pred = ctrl.predictRemoteInput(remoteInputs.slice(Math.max(0, f - 10), f));
  if (pred && pred.dir === remoteInputs[f].dir && pred.btn === remoteInputs[f].btn) predCorrect++;
}
const predAcc = predCorrect / (FRAMES - 5);

// Simulate rollback loop where remote inputs arrive 2-4 frames late
const confirmed = new Map();
const ring = new Map();
ring.set(-1, init);
let totalResim = 0;
let totalRollbacks = 0;
let lastState = init;
for (let f = 0; f < FRAMES; f++) {
  const arrivalOffset = (f % 17 === 0) ? 4 : 2;
  const readyFrame = f - arrivalOffset;
  if (readyFrame >= 0) {
    for (let k = Math.max(0, readyFrame - 4); k <= readyFrame; k++) confirmed.set(k, remoteInputs[k]);
  }
  const out = ctrl.stepAndSync(f, localInputs[f], confirmed, ring, stepFn);
  lastState = out.state;
  totalResim += Number(out.resimulatedFrames || 0);
  totalRollbacks += Number(out.rollbacks || 0);
}
// Final flush of last 4 remote inputs
for (let k = FRAMES - 5; k < FRAMES; k++) confirmed.set(k, remoteInputs[k]);
const finalOut = ctrl.stepAndSync(FRAMES - 1, localInputs[FRAMES - 1], confirmed, ring, stepFn);
lastState = finalOut.state;

const synced = lastState && lastState.hash === gt.hash && lastState.p1x === gt.p1x && lastState.p2x === gt.p2x;
if (!synced) {
  console.log(JSON.stringify({
    passed: false,
    score: Math.round(predAcc * 3 * 10) / 10,
    feedback: "DESYNC! Expected hash=" + gt.hash + " got " + (lastState ? lastState.hash : "null") + " (predAcc=" + (predAcc*100).toFixed(1) + "%, delay=" + delay + "f)"
  }));
  process.exit(0);
}

// Continuous optimization score (0..10):
// - Sync correctness: 4.0 pts
// - Low input delay: delay<=1 => 2.5, delay=2 => 2.0, delay=3 => 1.2, delay>=4 => 0.4
// - Prediction accuracy: up to 2.0 pts (naive repeat ~76%, smart button-pulse reset ~85%+)
// - Low resimulation overhead: up to 1.5 pts (optimal < 400 resim frames vs naive > 5000)
const delayPts = delay <= 1 ? 2.5 : delay === 2 ? 2.0 : delay === 3 ? 1.2 : 0.4;
const predPts = Math.min(2.0, Math.max(0, (predAcc - 0.5) / 0.35 * 2.0));
const resimPts = totalResim <= 350 ? 1.5 : totalResim <= 800 ? 1.0 : totalResim <= 2000 ? 0.5 : 0;
const score = Math.round((4.0 + delayPts + predPts + resimPts) * 10) / 10;

console.log(JSON.stringify({
  passed: score >= 9.0,
  score,
  feedback: "SYNCED! score=" + score + "/10 | delay=" + delay + "f (" + (delay*16.67).toFixed(1) + "ms) | predAcc=" + (predAcc*100).toFixed(1) + "% | resimFrames=" + totalResim + " | rollbacks=" + totalRollbacks
}));
`;

  const proc = Bun.spawn(["bun", "-e", harness], { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => { try { proc.kill(); } catch {} }, 2500);
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  if (exit !== 0 || !stdout.trim()) {
    return { passed: false, score: 0, feedback: `Runtime error: ${stderr.trim().slice(0, 240) || "timed out"}` };
  }
  try {
    return JSON.parse(stdout.trim().split("\n").pop()!);
  } catch {
    return { passed: false, score: 0, feedback: `Unexpected output: ${stdout.slice(0, 200)}` };
  }
}
