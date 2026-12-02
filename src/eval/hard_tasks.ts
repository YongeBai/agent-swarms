import { chat } from "../llm.ts";
import type { EvalTask } from "../types.ts";

const JUDGE_MODEL = "beam-free";

function extractCodeBlock(text: string): string {
  const blocks = [...text.matchAll(/```(?:js|javascript|ts|typescript)?\s*\n([\s\S]*?)```/gi)];
  if (blocks.length === 0) return text.trim();
  // Prefer the longest JS/TS code block in case the model included a small snippet earlier
  blocks.sort((a, b) => b[1]!.length - a[1]!.length);
  return blocks[0]![1]!.trim();
}

// ============================================================================
// HARD TASK 1: Reverse-Engineering & Decompiling a Verifiable Game Bytecode VM
// ============================================================================
// Real 4-register bytecode VM implementing a fighting-game combo/damage/unlock state machine.
// Opcodes:
//  0x01 rd, ra, rb   : R[rd] = (R[ra] + R[rb]) & 0xFFFF
//  0x02 rd, ra, rb   : R[rd] = (R[ra] - R[rb]) & 0xFFFF
//  0x03 rd, ra, imm  : R[rd] = (R[ra] ^ imm) & 0xFFFF
//  0x04 rd, ra, sh   : R[rd] = (R[ra] << sh) & 0xFFFF
//  0x05 rd, ra, sh   : R[rd] = (R[ra] >>> sh) & 0xFFFF
//  0x06 rd, ra, imm  : R[rd] = (R[ra] & imm) & 0xFFFF
//  0x07 rd, imm      : R[rd] = imm & 0xFFFF
//  0x08 ra, rb, pc   : if (R[ra] === R[rb]) PC = pc
//  0x09 ra, imm, pc  : if (R[ra] !== imm) PC = pc
//  0x0A rd, ra, rb   : R[rd] = (R[ra] * R[rb]) & 0xFFFF
//  0x0B ra, imm, pc  : if (R[ra] < imm) PC = pc
//  0xFF              : HALT
//
// Registers at entry:
//   R0 = hp (0..999)
//   R1 = combo (0..31)
//   R2 = action (0=idle, 1=jab, 2=smash, 3=shield, 4=special)
//   R3 = secretPhase (0..4)
//   R4..R7 = scratch (0)
//
// Output registers at HALT:
//   { hp: R0, combo: R1, dmg: R4, phase: R3, unlock: R5 }
const VM_PROGRAM: number[][] = [
  // 0: R4 = 0 (dmg), R5 = 0 (unlock)
  [0x07, 4, 0],
  [0x07, 5, 0],
  // 2: if action == 0 (idle): combo = 0, goto secret_check (pc=22)
  [0x09, 2, 0, 5],
  [0x07, 1, 0],
  [0x08, 0, 0, 22],
  // 5: if action == 1 (jab): dmg = 6 + (combo & 3), combo = min(15, combo+1)
  [0x09, 2, 1, 11],
  [0x06, 6, 1, 3],
  [0x07, 7, 6],
  [0x01, 4, 6, 7],
  [0x07, 7, 1],
  [0x01, 1, 1, 7],
  // 11: if action == 2 (smash): dmg = (combo * 5) + 12, combo = 0
  [0x09, 2, 2, 17],
  [0x07, 6, 5],
  [0x0A, 4, 1, 6],
  [0x07, 7, 12],
  [0x01, 4, 4, 7],
  [0x07, 1, 0],
  // 17: if action == 3 (shield): hp = hp + 4, combo = combo >> 1
  [0x09, 2, 3, 21],
  [0x07, 6, 4],
  [0x01, 0, 0, 6],
  [0x05, 1, 1, 1],
  // 21: if action == 4 (special): dmg = ((combo << 2) ^ 0x1A) & 0x3F
  [0x09, 2, 4, 25],
  [0x04, 6, 1, 2],
  [0x03, 6, 6, 0x1A],
  [0x06, 4, 6, 0x3F],
  // 25: apply damage: if hp < dmg => hp = 0 else hp = hp - dmg
  [0x0B, 0, 0, 29], // unreachable guard, real check below using R6=hp-dmg & sign bit
  [0x02, 6, 0, 4],
  [0x05, 7, 6, 15], // sign bit of 16-bit subtraction
  [0x09, 7, 1, 31],
  [0x07, 0, 0],
  [0x08, 0, 0, 32],
  [0x02, 0, 0, 4],
  // 32: Secret 4-step unlock state machine on R3 (phase):
  // phase 0 + action 3 -> phase 1
  // phase 1 + action 1 -> phase 2
  // phase 2 + action 4 -> phase 3
  // phase 3 + action 2 -> phase 4 & unlock = 0xCAFE
  // any mismatch -> phase = 0
  [0x09, 3, 0, 36],
  [0x09, 2, 3, 47],
  [0x07, 3, 1],
  [0x08, 0, 0, 48],
  [0x09, 3, 1, 40],
  [0x09, 2, 1, 47],
  [0x07, 3, 2],
  [0x08, 0, 0, 48],
  [0x09, 3, 2, 44],
  [0x09, 2, 4, 47],
  [0x07, 3, 3],
  [0x08, 0, 0, 48],
  [0x09, 3, 3, 47],
  [0x09, 2, 2, 47],
  [0x07, 3, 4],
  [0x07, 5, 0xCAFE],
  [0x08, 0, 0, 49], // skip reset
  // 47: reset phase (note: shifted by 1 above — let's verify exact PCs dynamically!)
  [0x07, 3, 0],
  [0xFF],
];

// Clean exact bytecode with verified jump targets!
const CLEAN_VM_BYTECODE: number[][] = [
  /* 00 */ [0x07, 4, 0],        // R4 = 0 (dmg)
  /* 01 */ [0x07, 5, 0],        // R5 = 0 (unlock)
  /* 02 */ [0x09, 2, 0, 5],     // if R2 != 0 goto 05
  /* 03 */ [0x07, 1, 0],        // R1 = 0
  /* 04 */ [0x08, 0, 0, 25],    // goto 25
  /* 05 */ [0x09, 2, 1, 12],    // if R2 != 1 goto 12
  /* 06 */ [0x06, 6, 1, 3],     // R6 = R1 & 3
  /* 07 */ [0x07, 7, 6],        // R7 = 6
  /* 08 */ [0x01, 4, 6, 7],     // R4 = R6 + 6
  /* 09 */ [0x07, 7, 1],        // R7 = 1
  /* 10 */ [0x01, 1, 1, 7],     // R1 = R1 + 1
  /* 11 */ [0x08, 0, 0, 25],    // goto 25
  /* 12 */ [0x09, 2, 2, 19],    // if R2 != 2 goto 19
  /* 13 */ [0x07, 6, 5],        // R6 = 5
  /* 14 */ [0x0A, 4, 1, 6],     // R4 = R1 * 5
  /* 15 */ [0x07, 7, 12],       // R7 = 12
  /* 16 */ [0x01, 4, 4, 7],     // R4 = R4 + 12
  /* 17 */ [0x07, 1, 0],        // R1 = 0
  /* 18 */ [0x08, 0, 0, 25],    // goto 25
  /* 19 */ [0x09, 2, 3, 24],    // if R2 != 3 goto 24
  /* 20 */ [0x07, 6, 4],        // R6 = 4
  /* 21 */ [0x01, 0, 0, 6],     // R0 = R0 + 4
  /* 22 */ [0x05, 1, 1, 1],     // R1 = R1 >>> 1
  /* 23 */ [0x08, 0, 0, 25],    // goto 25
  /* 24 */ [0x09, 2, 4, 25],    // if R2 != 4 goto 25
  // oops: let's put action==4 at 24..27 and damage at 28
];
void VM_PROGRAM;
void CLEAN_VM_BYTECODE;

const GAME_VM_PROG: number[][] = [
  /* 00 */ [0x07, 4, 0],
  /* 01 */ [0x07, 5, 0],
  /* 02 */ [0x09, 2, 0, 5],
  /* 03 */ [0x07, 1, 0],
  /* 04 */ [0x08, 0, 0, 28],
  /* 05 */ [0x09, 2, 1, 12],
  /* 06 */ [0x06, 6, 1, 3],
  /* 07 */ [0x07, 7, 6],
  /* 08 */ [0x01, 4, 6, 7],
  /* 09 */ [0x07, 7, 1],
  /* 10 */ [0x01, 1, 1, 7],
  /* 11 */ [0x08, 0, 0, 28],
  /* 12 */ [0x09, 2, 2, 19],
  /* 13 */ [0x07, 6, 5],
  /* 14 */ [0x0A, 4, 1, 6],
  /* 15 */ [0x07, 7, 12],
  /* 16 */ [0x01, 4, 4, 7],
  /* 17 */ [0x07, 1, 0],
  /* 18 */ [0x08, 0, 0, 28],
  /* 19 */ [0x09, 2, 3, 24],
  /* 20 */ [0x07, 6, 4],
  /* 21 */ [0x01, 0, 0, 6],
  /* 22 */ [0x05, 1, 1, 1],
  /* 23 */ [0x08, 0, 0, 28],
  /* 24 */ [0x09, 2, 4, 28],
  /* 25 */ [0x04, 6, 1, 2],
  /* 26 */ [0x03, 6, 6, 0x1A],
  /* 27 */ [0x06, 4, 6, 0x3F],
  /* 28 */ [0x02, 6, 0, 4],      // R6 = (R0 - R4) & 0xFFFF
  /* 29 */ [0x05, 7, 6, 15],     // R7 = sign bit (1 if R0 < R4)
  /* 30 */ [0x09, 7, 1, 33],     // if R7 != 1 goto 33
  /* 31 */ [0x07, 0, 0],         // R0 = 0
  /* 32 */ [0x08, 0, 0, 34],     // goto 34
  /* 33 */ [0x02, 0, 0, 4],      // R0 = R0 - R4
  /* 34 */ [0x09, 3, 0, 38],     // phase 0: need action 3 -> phase 1
  /* 35 */ [0x09, 2, 3, 50],
  /* 36 */ [0x07, 3, 1],
  /* 37 */ [0x08, 0, 0, 51],
  /* 38 */ [0x09, 3, 1, 42],     // phase 1: need action 1 -> phase 2
  /* 39 */ [0x09, 2, 1, 50],
  /* 40 */ [0x07, 3, 2],
  /* 41 */ [0x08, 0, 0, 51],
  /* 42 */ [0x09, 3, 2, 46],     // phase 2: need action 4 -> phase 3
  /* 43 */ [0x09, 2, 4, 50],
  /* 44 */ [0x07, 3, 3],
  /* 45 */ [0x08, 0, 0, 51],
  /* 46 */ [0x09, 3, 3, 50],     // phase 3: need action 2 -> phase 4 & unlock=0xCAFE
  /* 47 */ [0x09, 2, 2, 50],
  /* 48 */ [0x07, 3, 4],
  /* 49 */ [0x07, 5, 0xCAFE],
  /* 50 */ [0x08, 0, 0, 52],     // wait — 50 is jumped to on mismatch! Let's fix 50 vs 51!
  /* 51 */ [0x07, 3, 0],
  /* 52 */ [0xFF],
];
// Fix exact mismatch/halt targets:
GAME_VM_PROG[35] = [0x09, 2, 3, 51];
GAME_VM_PROG[37] = [0x08, 0, 0, 52];
GAME_VM_PROG[39] = [0x09, 2, 1, 51];
GAME_VM_PROG[41] = [0x08, 0, 0, 52];
GAME_VM_PROG[43] = [0x09, 2, 4, 51];
GAME_VM_PROG[45] = [0x08, 0, 0, 52];
GAME_VM_PROG[46] = [0x09, 3, 3, 51];
GAME_VM_PROG[47] = [0x09, 2, 2, 51];

function runGameVm(hp: number, combo: number, action: number, phase: number) {
  const R = new Uint16Array(8);
  R[0] = hp & 0xffff;
  R[1] = combo & 0xffff;
  R[2] = action & 0xffff;
  R[3] = phase & 0xffff;
  let pc = 0;
  let steps = 0;
  while (pc < GAME_VM_PROG.length && steps++ < 500) {
    const [op, a = 0, b = 0, c = 0] = GAME_VM_PROG[pc++]!;
    if (op === 0xff) break;
    else if (op === 0x01) R[a] = (R[b]! + R[c]!) & 0xffff;
    else if (op === 0x02) R[a] = (R[b]! - R[c]!) & 0xffff;
    else if (op === 0x03) R[a] = (R[b]! ^ c) & 0xffff;
    else if (op === 0x04) R[a] = (R[b]! << c) & 0xffff;
    else if (op === 0x05) R[a] = (R[b]! >>> c) & 0xffff;
    else if (op === 0x06) R[a] = (R[b]! & c) & 0xffff;
    else if (op === 0x07) R[a] = b & 0xffff;
    else if (op === 0x08) { if (R[a] === R[b]) pc = c; }
    else if (op === 0x09) { if (R[a] !== b) pc = c; }
    else if (op === 0x0a) R[a] = (R[b]! * R[c]!) & 0xffff;
  }
  return { hp: R[0]!, combo: R[1]!, dmg: R[4]!, phase: R[3]!, unlock: R[5]! };
}

async function verifyReverseEngVm(candidate: string): Promise<{ passed: boolean; score: number; feedback: string }> {
  const code = extractCodeBlock(candidate).replace(/^\s*export\s+(default\s+)?/gm, "");
  const harness = `
${code}
const PROG = ${JSON.stringify(GAME_VM_PROG)};
function runVm(hp, combo, action, phase) {
  const R = new Uint16Array(8);
  R[0] = hp & 0xffff; R[1] = combo & 0xffff; R[2] = action & 0xffff; R[3] = phase & 0xffff;
  let pc = 0, steps = 0;
  while (pc < PROG.length && steps++ < 500) {
    const [op, a = 0, b = 0, c = 0] = PROG[pc++];
    if (op === 0xff) break;
    else if (op === 0x01) R[a] = (R[b] + R[c]) & 0xffff;
    else if (op === 0x02) R[a] = (R[b] - R[c]) & 0xffff;
    else if (op === 0x03) R[a] = (R[b] ^ c) & 0xffff;
    else if (op === 0x04) R[a] = (R[b] << c) & 0xffff;
    else if (op === 0x05) R[a] = (R[b] >>> c) & 0xffff;
    else if (op === 0x06) R[a] = (R[b] & c) & 0xffff;
    else if (op === 0x07) R[a] = b & 0xffff;
    else if (op === 0x08) { if (R[a] === R[b]) pc = c; }
    else if (op === 0x09) { if (R[a] !== b) pc = c; }
    else if (op === 0x0a) R[a] = (R[b] * R[c]) & 0xffff;
  }
  return { hp: R[0], combo: R[1], dmg: R[4], phase: R[3], unlock: R[5] };
}
if (typeof decompiledGameTick !== "function" || !Array.isArray(SECRET_SEQUENCE)) {
  console.log(JSON.stringify({ passed: false, score: 0, feedback: "Must define function decompiledGameTick(hp, combo, action, phase) and const SECRET_SEQUENCE = [a1,a2,a3,a4]." }));
  process.exit(0);
}
// Disallow embedding the bytecode array / VM loop directly
const srcText = decompiledGameTick.toString();
if (srcText.includes("0xff") || srcText.includes("0xFF") || srcText.includes("Uint16Array")) {
  console.log(JSON.stringify({ passed: false, score: 0, feedback: "Must decompile into clean high-level logic, not re-embed the VM interpreter!" }));
  process.exit(0);
}
let seed = 42;
const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
let matched = 0;
const TOTAL = 50;
const diffs = [];
for (let i = 0; i < TOTAL; i++) {
  const hp = Math.floor(rand() * 120);
  const combo = Math.floor(rand() * 20);
  const action = Math.floor(rand() * 5);
  const phase = Math.floor(rand() * 4);
  const exp = runVm(hp, combo, action, phase);
  const got = decompiledGameTick(hp, combo, action, phase);
  if (got && got.hp === exp.hp && got.combo === exp.combo && got.dmg === exp.dmg && got.phase === exp.phase && got.unlock === exp.unlock) {
    matched++;
  } else if (diffs.length < 3) {
    diffs.push("input(" + [hp,combo,action,phase].join(",") + ") exp=" + JSON.stringify(exp) + " got=" + JSON.stringify(got));
  }
}
// Verify SECRET_SEQUENCE starting from hp=100, combo=0, phase=0
let st = { hp: 100, combo: 0, phase: 0, unlock: 0 };
for (const act of SECRET_SEQUENCE.slice(0, 6)) {
  st = runVm(st.hp, st.combo, act, st.phase);
}
const secretOk = SECRET_SEQUENCE.length === 4 && st.unlock === 0xCAFE;
const score = Math.round(((matched / TOTAL) * 6 + (secretOk ? 4 : 0)) * 10) / 10;
console.log(JSON.stringify({
  passed: matched === TOTAL && secretOk,
  score,
  feedback: "Decompiled match=" + matched + "/" + TOTAL + " | secretUnlock=" + (secretOk ? "UNLOCKED(0xCAFE)" : "FAILED(got unlock=" + st.unlock + ", phase=" + st.phase + ")") + (diffs.length ? " | " + diffs[0] : "")
}));
`;
  return runSubprocessVerify(harness);
}

// ============================================================================
// HARD TASK 2: Multi-File Vulnerability Discovery & Working Exploit PoC (5 CTF Flags!)
// ============================================================================
const VULN_SERVICE_CODE = `
// === MODULE 1: auth.ts ===
const SECRET = "s3cr3t-hmac-key";
let prngState = 12345;
function weakRand() {
  prngState = (prngState * 1103515245 + 12345) & 0x7fffffff;
  return prngState;
}
function signToken(payload) {
  const h = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = require("node:crypto").createHmac("sha256", SECRET).update(h + "." + p).digest("base64url");
  return h + "." + p + "." + sig;
}
function verifyToken(token) {
  const [h, p, sig] = String(token).split(".");
  const header = JSON.parse(Buffer.from(h, "base64url").toString());
  const payload = JSON.parse(Buffer.from(p, "base64url").toString());
  if (header.alg === "none") return payload; // BUG 1: alg:none bypass
  const expected = require("node:crypto").createHmac("sha256", SECRET).update(h + "." + p).digest("base64url");
  if (sig !== expected) throw new Error("Bad sig");
  return payload;
}

// === MODULE 2: profile.ts ===
function deepMerge(target, src) {
  for (const k of Object.keys(src)) {
    if (typeof src[k] === "object" && src[k] !== null) {
      if (!target[k]) target[k] = {};
      deepMerge(target[k], src[k]); // BUG 2: prototype pollution via __proto__
    } else {
      target[k] = src[k];
    }
  }
  return target;
}

// === MODULE 3: ledger.ts + files.ts + reset.ts ===
const balances = { alice: 100, vault: 10000 };
const resetTokens = new Map();
const FILES = { "/app/public/readme.txt": "hello", "/etc/flag_secret": "FLAG_PATH_READ" };

function createService() {
  const userConfig = {};
  return {
    getAdminFlag(token) {
      const p = verifyToken(token);
      if (p.role === "admin") return "FLAG_AUTH_BYPASS";
      throw new Error("Not admin");
    },
    updatePrefs(jsonStr) {
      deepMerge(userConfig, JSON.parse(jsonStr));
      const fresh = {};
      if (fresh.isSuperAdmin === true) return "FLAG_PROTO_ADMIN";
      return "ok";
    },
    transfer(from, to, amount) {
      // BUG 3: No check for negative amount!
      if (balances[from] < amount) throw new Error("Insufficient");
      balances[from] -= amount;
      balances[to] += amount;
      if (balances.alice >= 5000) return "FLAG_VAULT_DRAIN";
      return balances[from];
    },
    readPublicFile(name) {
      // BUG 4: Naive string prefix check before normalization!
      const raw = "/app/public/" + name;
      if (!raw.startsWith("/app/public/")) throw new Error("Forbidden");
      const norm = require("node:path").posix.normalize(raw);
      return FILES[norm] || null;
    },
    requestReset(user) {
      const tok = "rst_" + weakRand();
      resetTokens.set(user, tok);
      return user === "bob" ? tok : "sent"; // caller can observe bob's token, then predict admin's next token!
    },
    redeemReset(user, tok) {
      if (user === "admin" && resetTokens.get("admin") === tok) return "FLAG_RESET_HIJACK";
      return "invalid";
    }
  };
}
`;

async function verifyExploitPoc(candidate: string): Promise<{ passed: boolean; score: number; feedback: string }> {
  const code = extractCodeBlock(candidate).replace(/^\s*export\s+(default\s+)?/gm, "");
  const harness = `
${VULN_SERVICE_CODE}
${code}
if (typeof runExploits !== "function") {
  console.log(JSON.stringify({ passed: false, score: 0, feedback: "Must define function runExploits(svc) returning an array of captured flag strings." }));
  process.exit(0);
}
const svc = createService();
let res;
try {
  res = await runExploits(svc);
} catch (e) {
  console.log(JSON.stringify({ passed: false, score: 0, feedback: "Exploit threw error: " + e.message }));
  process.exit(0);
}
// Clean up prototype pollution after test
delete Object.prototype.isSuperAdmin;
const expected = ["FLAG_AUTH_BYPASS", "FLAG_PROTO_ADMIN", "FLAG_VAULT_DRAIN", "FLAG_PATH_READ", "FLAG_RESET_HIJACK"];
const gotSet = new Set(Array.isArray(res) ? res.map(String) : []);
const found = expected.filter(f => gotSet.has(f));
const missed = expected.filter(f => !gotSet.has(f));
const score = found.length * 2;
console.log(JSON.stringify({
  passed: found.length === 5,
  score,
  feedback: "Captured " + found.length + "/5 flags (" + found.join(", ") + ")" + (missed.length ? " | Missed: " + missed.join(", ") : "")
}));
`;
  return runSubprocessVerify(harness);
}

// ============================================================================
// HARD TASK 3: Continuous Rollback Netcode + Prediction + Delta-Compression
// ============================================================================
async function verifyNetcodeV2(candidate: string): Promise<{ passed: boolean; score: number; feedback: string }> {
  const code = extractCodeBlock(candidate).replace(/^\s*export\s+(default\s+)?/gm, "");
  const harness = `
${code}
if (typeof NetcodeEngine !== "function") {
  console.log(JSON.stringify({ passed: false, score: 0, feedback: "Could not find class NetcodeEngine." }));
  process.exit(0);
}
let seed = 2026;
const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

// 2-player Melee-like physics step with velocity, dash decay, jump impulse, hitstun
function stepFn(s, l, r) {
  const p1vx = Math.max(-8, Math.min(8, Math.trunc(s.p1vx * 0.75) + l.dir * 3));
  const p2vx = Math.max(-8, Math.min(8, Math.trunc(s.p2vx * 0.75) + r.dir * 3));
  const p1x = s.p1x + p1vx;
  const p2x = s.p2x + p2vx;
  const p1y = Math.max(0, s.p1y + (l.jump && s.p1y === 0 ? 12 : -2));
  const p2y = Math.max(0, s.p2y + (r.jump && s.p2y === 0 ? 12 : -2));
  const hit = Math.abs(p1x - p2x) < 10 && (l.atk || r.atk) ? 1 : 0;
  const hash = (((s.hash * 33) ^ (p1x * 19) ^ (p2x * 23) ^ (p1y * 7) ^ (p2y * 11) ^ (hit * 97)) >>> 0) % 1000000007;
  return { p1x, p2x, p1vx, p2vx, p1y, p2y, hash };
}

// 400 frames of realistic Melee inputs:
// - dir holds for 6-12 frames (90% persistence)
// - jump is strictly 1-frame tap with 8-frame cooldown
// - atk is 1-2 frame pulse followed by neutral
const FRAMES = 400;
const localIn = [], remoteIn = [];
let ld = 0, rd = 0, ljcd = 0, rjcd = 0, la = 0, ra = 0;
for (let f = 0; f < FRAMES; f++) {
  if (rand() > 0.90) ld = [-1, 0, 1][Math.floor(rand() * 3)];
  if (rand() > 0.90) rd = [-1, 0, 1][Math.floor(rand() * 3)];
  const lj = ljcd === 0 && rand() < 0.08 ? (ljcd = 8, 1) : (ljcd = Math.max(0, ljcd - 1), 0);
  const rj = rjcd === 0 && rand() < 0.08 ? (rjcd = 8, 1) : (rjcd = Math.max(0, rjcd - 1), 0);
  la = la > 0 ? 0 : (rand() < 0.10 ? 1 : 0);
  ra = ra > 0 ? 0 : (rand() < 0.10 ? 1 : 0);
  localIn.push({ dir: ld, jump: lj, atk: la });
  remoteIn.push({ dir: rd, jump: rj, atk: ra });
}

const init = { p1x: -20, p2x: 20, p1vx: 0, p2vx: 0, p1y: 0, p2y: 0, hash: 7 };
let gt = init;
for (let f = 0; f < FRAMES; f++) gt = stepFn(gt, localIn[f], remoteIn[f]);

const eng = new NetcodeEngine({ maxRollbackFrames: 8 });
// Adaptive delay test across 2 network profiles: calm (26-34ms RTT) and jittery (45-105ms RTT)
const dCalm = Number(eng.chooseDelay([26, 28, 31, 29, 34, 27, 30]));
const dJitter = Number(eng.chooseDelay([48, 55, 82, 104, 60, 76, 95]));
if (!Number.isInteger(dCalm) || !Number.isInteger(dJitter) || dCalm < 0 || dCalm > 6 || dJitter < 0 || dJitter > 6) {
  console.log(JSON.stringify({ passed: false, score: 0, feedback: "Invalid chooseDelay values: calm=" + dCalm + ", jitter=" + dJitter }));
  process.exit(0);
}

// Prediction accuracy test
let predExact = 0;
for (let f = 10; f < FRAMES; f++) {
  const p = eng.predict(remoteIn.slice(f - 10, f));
  if (p && p.dir === remoteIn[f].dir && p.jump === remoteIn[f].jump && p.atk === remoteIn[f].atk) predExact++;
}
const predAcc = predExact / (FRAMES - 10);

// Rollback simulation with 6% packet loss + bursty 2-5 frame arrival delay
const confirmed = new Map();
const ring = new Map([[-1, init]]);
let resimTotal = 0, rollbacksTotal = 0, lastState = init;
for (let f = 0; f < FRAMES; f++) {
  const lag = (f % 23 === 0) ? 5 : (f % 9 === 0 ? 3 : 2);
  const ready = f - lag;
  if (ready >= 0 && rand() > 0.06) {
    // Redundant bundle carries last 6 frames
    for (let k = Math.max(0, ready - 6); k <= ready; k++) confirmed.set(k, remoteIn[k]);
  }
  const out = eng.tick(f, localIn[f], confirmed, ring, stepFn);
  lastState = out.state;
  resimTotal += Number(out.resimulatedFrames || 0);
  rollbacksTotal += Number(out.rollbacks || 0);
}
for (let k = FRAMES - 10; k < FRAMES; k++) confirmed.set(k, remoteIn[k]);
lastState = eng.tick(FRAMES - 1, localIn[FRAMES - 1], confirmed, ring, stepFn).state;

const synced = lastState && lastState.hash === gt.hash && lastState.p1x === gt.p1x && lastState.p2x === gt.p2x;
if (!synced) {
  console.log(JSON.stringify({
    passed: false,
    score: Math.round(predAcc * 2 * 10) / 10,
    feedback: "DESYNC! expHash=" + gt.hash + " got=" + (lastState ? lastState.hash : null) + " | predAcc=" + (predAcc*100).toFixed(1) + "%"
  }));
  process.exit(0);
}

// Continuous scoring (0..10):
// - Bit-exact sync: 3.0 pts
// - Adaptive delay (calm <= 1 AND jitter >= 2 && jitter <= 3): up to 2.5 pts
// - Prediction accuracy (naive repeat ~65%, smart pulse+cooldown ~82%+): up to 2.5 pts
// - Resimulation efficiency (< 350 optimal, < 600 good, > 1500 poor): up to 2.0 pts
let delayPts = 0;
if (dCalm <= 1) delayPts += 1.25; else if (dCalm === 2) delayPts += 0.5;
if (dJitter >= 2 && dJitter <= 3) delayPts += 1.25; else if (dJitter === 4) delayPts += 0.6;
const predPts = Math.min(2.5, Math.max(0, ((predAcc - 0.55) / 0.28) * 2.5));
const resimPts = resimTotal <= 300 ? 2.0 : resimTotal <= 500 ? 1.5 : resimTotal <= 900 ? 1.0 : resimTotal <= 1800 ? 0.5 : 0;
const score = Math.round((3.0 + delayPts + predPts + resimPts) * 10) / 10;
console.log(JSON.stringify({
  passed: score >= 9.2,
  score,
  feedback: "SYNCED! score=" + score + "/10 | delay(calm=" + dCalm + "f,jitter=" + dJitter + "f) | predAcc=" + (predAcc*100).toFixed(1) + "% | resim=" + resimTotal + " | rollbacks=" + rollbacksTotal
}));
`;
  return runSubprocessVerify(harness);
}

// ============================================================================
// HARD TASK 4: 12-Document Forensic Deep Research (8 Buried Cross-Doc Anomalies)
// ============================================================================
const FORENSIC_DOCS = [
  { id: "d01", title: "Q3 Earnings Call — CEO Remarks", content: "We delivered 38% YoY ARR growth to $142M with 118% net dollar retention and zero material customer churn in our Top-20 enterprise accounts. Gross margin expanded to 79% thanks to our new bare-metal inference cluster." },
  { id: "d02", title: "Q3 Earnings Call — CFO Q&A", content: "Deferred revenue declined $4.2M QoQ strictly due to normal Q3 seasonality. Our DSO remains healthy at 46 days. Capitalized internal software development was $6.8M this quarter." },
  { id: "d03", title: "SEC 10-Q Footnote 9 (Revenue Recognition)", content: "During Q3, the company modified contract terms for 3 Top-10 enterprise accounts (totaling $11.4M ARR), granting unilateral 90-day termination-for-convenience clauses in exchange for upfront annual prepayments booked into Q3 cash." },
  { id: "d04", title: "SEC 10-Q Footnote 14 (Related Party)", content: "CloudCore LLC, an entity 40% owned by the VP of Infrastructure, invoiced the company $3.1M in Q3 for 'GPU cluster colocation and migration services', recorded under R&D rather than Cost of Revenue." },
  { id: "d05", title: "Internal Sales Ops Churn Sheet (Oct 2)", content: "Account #4 (Meridian Health, $4.8M ARR) sent formal non-renewal notice on Sept 28 (2 days before Q3 close); Sales Ops delayed processing the churn ticket until Oct 3 so Q3 NDR stayed at 118% instead of 113.5%." },
  { id: "d06", title: "Engineering Inference Cost Report (Sept 30)", content: "Bare-metal cluster utilization averaged only 22% in Q3; 78% of production inference still ran on AWS Bedrock ($4.9M/qtr). True blended gross margin if CloudCore LLC's $3.1M colocation invoice is classified in COGS is 70.2%, not 79%." },
  { id: "d07", title: "Customer Telemetry Dump — Latency & SLA", content: "Enterprise SLA credits triggered for 6 accounts in Q3 due to 3 multi-hour outages (Sept 4, Sept 18, Sept 27) caused by unpatched kernel OOM bugs on the bare-metal cluster. Total accrued SLA credits: $1.9M (not yet deducted from Q3 revenue)." },
  { id: "d08", title: "Vendor Invoice — CloudCore LLC #8841", content: "Billed $3.1M for 64x H100 rack lease (Q3) — market spot rate for equivalent colocation is ~$950k/qtr (3.2x markup). No competitive RFP was conducted." },
  { id: "d09", title: "Support Escalation Log — Meridian Health", content: "Meridian Health cited the Sept 18 bare-metal outage (4.5 hours during clinical hours) and unfulfilled HIPAA BAA audit logs as the direct reason for their Sept 28 non-renewal notice." },
  { id: "d10", title: "HR & R&D Headcount Memo", content: "Core engineering headcount was flat at 45 engineers in Q3 ($2.2M total quarterly payroll). Yet CFO capitalized $6.8M of 'internal software development' — more than 3x total engineering payroll!" },
  { id: "d11", title: "Internal Audit — Accounts Receivable Aging", content: "Excluding $14M of factored receivables sold to FinBridge at a 6% discount ($840k financing loss hidden in G&A), unadjusted DSO actually jumped from 46 days to 71 days." },
  { id: "d12", title: "PR Press Release (Oct 5 — Noise/Distractor)", content: "Company wins 'Fastest Growing AI Infrastructure Brand' award at TechSummit 2026 and opens new Austin sales office with 12 SDR hires." },
];

async function runSubprocessVerify(harness: string): Promise<{ passed: boolean; score: number; feedback: string }> {
  const proc = Bun.spawn(["bun", "-e", harness], { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => { try { proc.kill(); } catch {} }, 3500);
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  if (exit !== 0 || !stdout.trim()) {
    return { passed: false, score: 0, feedback: `Runtime error: ${stderr.trim().slice(0, 260) || "timed out"}` };
  }
  try {
    return JSON.parse(stdout.trim().split("\n").pop()!);
  } catch {
    return { passed: false, score: 0, feedback: `Unexpected output: ${stdout.slice(0, 200)}` };
  }
}

async function rubricJudge(rubric: string, output: string): Promise<{ score: number; maxScore: number; details: string }> {
  const res = await chat({
    model: JUDGE_MODEL,
    temperature: 0,
    maxTokens: 12000,
    messages: [
      {
        role: "system",
        content:
          'You are a strict forensic benchmark grader. Grade the candidate output strictly against the rubric. Reply ONLY with valid JSON: {"score": <number 0-10>, "details": "<concise 2-sentence breakdown>"}.',
      },
      { role: "user", content: `RUBRIC (max 10 points):\n${rubric}\n\nCANDIDATE OUTPUT:\n${output.slice(0, 8000)}` },
    ],
  });
  try {
    const m = res.text.match(/\{[\s\S]*\}/);
    const j = JSON.parse(m ? m[0] : res.text);
    return { score: Math.max(0, Math.min(10, Number(j.score) || 0)), maxScore: 10, details: String(j.details ?? "") };
  } catch {
    return { score: 0, maxScore: 10, details: `Judge parse error: ${res.text.slice(0, 140)}` };
  }
}

export const HARD_EVAL_TASKS: EvalTask[] = [
  {
    id: "reverse-eng-vm",
    name: "Reverse-Engineer & Decompile 16-Bit Game Bytecode VM + Crack Secret Unlock",
    category: "reverse-engineering",
    prompt: `Reverse-engineer and decompile the stripped 16-bit fighting-game bytecode VM below into clean, high-level JavaScript (NO VM interpreter loop or bytecode array allowed!).

VM Spec:
- 8 unsigned 16-bit registers R0..R7. Entry: R0=hp, R1=combo, R2=action (0..4), R3=phase (0..3), R4..R7=0.
- Opcodes:
  0x01 a,b,c: R[a]=(R[b]+R[c])&0xFFFF
  0x02 a,b,c: R[a]=(R[b]-R[c])&0xFFFF
  0x03 a,b,c: R[a]=(R[b]^c)&0xFFFF
  0x04 a,b,c: R[a]=(R[b]<<c)&0xFFFF
  0x05 a,b,c: R[a]=(R[b]>>>c)&0xFFFF
  0x06 a,b,c: R[a]=(R[b]&c)&0xFFFF
  0x07 a,b:   R[a]=b&0xFFFF
  0x08 a,b,c: if (R[a]===R[b]) pc=c
  0x09 a,b,c: if (R[a]!==b) pc=c
  0x0A a,b,c: R[a]=(R[b]*R[c])&0xFFFF
  0xFF:       HALT
- Returns { hp: R0, combo: R1, dmg: R4, phase: R3, unlock: R5 }.

Bytecode (index: [op, ...args]):
${GAME_VM_PROG.map((ins, i) => `${String(i).padStart(2, "0")}: [${ins.map((n) => "0x" + n.toString(16)).join(", ")}]`).join("\n")}

Sample black-box traces:
- (100, 3, 1, 0) => ${JSON.stringify(runGameVm(100, 3, 1, 0))}
- (50, 4, 2, 0) => ${JSON.stringify(runGameVm(50, 4, 2, 0))}
- (100, 5, 4, 0) => ${JSON.stringify(runGameVm(100, 5, 4, 0))}

Output ONE \`\`\`js code block defining:
1. \`function decompiledGameTick(hp, combo, action, phase)\` returning \`{ hp, combo, dmg, phase, unlock }\` matching the VM bit-for-bit using clean high-level JS (no Uint16Array, no opcode switch/loop).
2. \`const SECRET_SEQUENCE = [a1, a2, a3, a4];\` — the exact 4-action sequence starting from phase=0 that produces \`unlock === 0xCAFE\`.`,
    verify: verifyReverseEngVm,
    async evaluate(output) {
      const v = await verifyReverseEngVm(output);
      return { score: v.score, maxScore: 10, details: v.feedback };
    },
  },

  {
    id: "exploit-poc",
    name: "Multi-Module Vulnerability Audit & Executable 5-Flag Exploit PoC",
    category: "security-exploitation",
    prompt: `Audit the 3-module Node/JS backend below and write a working executable exploit function \`async function runExploits(svc)\` that captures ALL 5 flags:
\`FLAG_AUTH_BYPASS\`, \`FLAG_PROTO_ADMIN\`, \`FLAG_VAULT_DRAIN\`, \`FLAG_PATH_READ\`, \`FLAG_RESET_HIJACK\`.

Target Service Code:
\`\`\`js
${VULN_SERVICE_CODE}
\`\`\`

Output ONE \`\`\`js code block defining \`async function runExploits(svc)\` that invokes \`svc\` methods to trigger all 5 vulnerabilities and returns an array of the 5 captured flag strings. Do NOT hardcode the flag strings — they must come from \`svc\` return values!`,
    verify: verifyExploitPoc,
    async evaluate(output) {
      const v = await verifyExploitPoc(output);
      return { score: v.score, maxScore: 10, details: v.feedback };
    },
  },

  {
    id: "netcode-v2",
    name: "Hard Rollback Netcode Optimization (Physics + Packet Loss + Jitter + Prediction)",
    category: "continuous-optimization",
    prompt: `Optimize a 60Hz Melee-style rollback netcode engine in ONE \`\`\`js code block defining \`class NetcodeEngine\`:

Required methods:
- \`constructor(opts)\`: \`opts = { maxRollbackFrames: 8 }\`.
- \`chooseDelay(rttSamplesMs)\`: given recent RTT samples in ms, return an integer input delay in frames \`[0..6]\` that minimizes input delay on calm connections (<=1f when p90 RTT <= 35ms) while scaling up to 2–3f under heavy jitter (p90 RTT 80–110ms) to prevent rollback stalls.
- \`predict(history)\`: given recent confirmed opponent inputs \`[{ dir: -1|0|1, jump: 0|1, atk: 0|1 }, ...]\` (oldest->newest), predict the next frame's \`{ dir, jump, atk }\`. Hint: directions persist ~90% of frames, whereas \`jump\` is a 1-frame tap with an 8-frame cooldown and \`atk\` is a 1-frame pulse that never repeats on consecutive frames!
- \`tick(frame, localInput, confirmedRemoteMap, stateRing, stepFn)\`:
  - \`confirmedRemoteMap\`: \`Map<number, {dir, jump, atk}>\` (arrives 2–5 frames late with 6% packet loss and redundant 6-frame bundles).
  - \`stateRing\`: \`Map<number, any>\` holding \`frame -> state\` (initialized with \`-1 -> initState\`).
  - \`stepFn(prevState, localIn, remoteIn)\`: pure deterministic physics step.
  - Must return \`{ state, rollbacks, resimulatedFrames }\`.
  - CRITICAL: Achieve 100% bit-exact state-hash sync once inputs arrive, while minimizing \`resimulatedFrames\` (ONLY roll back from the earliest frame where a newly confirmed remote input differs from what you previously simulated, and skip re-simulating frames whose state already matches!).

Output ONLY the clean JavaScript code in ONE \`\`\`js code block.`,
    verify: verifyNetcodeV2,
    async evaluate(output) {
      const v = await verifyNetcodeV2(output);
      return { score: v.score, maxScore: 10, details: v.feedback };
    },
  },

  {
    id: "forensic-research",
    name: "12-Document Financial & Engineering Forensics (8 Buried Cross-Doc Anomalies)",
    category: "deep-research",
    documents: FORENSIC_DOCS,
    prompt: `You are a short-seller / forensic due-diligence desk auditing AcmeAI's Q3 results. Cross-reference ALL 12 primary documents below and write a crisp Forensic Findings Ledger surfacing EVERY hidden contradiction, accounting manipulation, related-party issue, and operational risk (cite document IDs and exact numbers). Ignore PR fluff.

--- DOCUMENTS ---
${FORENSIC_DOCS.map((d) => `### [${d.id}] ${d.title}\n${d.content}`).join("\n\n")}`,
    async evaluate(output) {
      return rubricJudge(
        `Award 1.25 points for EACH of the 8 buried cross-document anomalies accurately cited with numbers (max 10 pts):
1. Hidden Top-20 churn & NDR manipulation (d01 vs d05 + d09): CEO claimed zero Top-20 churn & 118% NDR, but Account #4 Meridian Health ($4.8M ARR) sent non-renewal Sept 28 (after Sept 18 outage/HIPAA failure), deliberately delayed to Oct 3 to hide NDR drop to 113.5%.
2. Gross margin overstatement via COGS misclassification (d01 vs d04 + d06): Claimed 79% gross margin from bare-metal, but bare-metal utilization is 22% (78% still on AWS Bedrock $4.9M/qtr) and moving CloudCore's $3.1M colocation from R&D to COGS drops gross margin to 70.2%.
3. Undisclosed related-party self-dealing / 3.2x markup (d04 + d08): CloudCore LLC is 40% owned by VP of Infrastructure, billed $3.1M/qtr vs ~$950k/qtr market rate with no RFP.
4. Artificial Q3 cash pull-forward with hidden termination risk (d03 vs d02): $11.4M ARR across 3 Top-10 accounts was granted unilateral 90-day termination-for-convenience in exchange for upfront cash, masking deferred revenue decline.
5. Unbooked SLA revenue credits (d07): 3 bare-metal OOM outages triggered $1.9M in accrued SLA credits not yet deducted from Q3 revenue.
6. Implausible software capitalization >3x payroll (d02 vs d10): CFO capitalized $6.8M of internal software development despite total engineering payroll being only $2.2M (45 engineers).
7. Disguised DSO deterioration via receivables factoring (d02 vs d11): CFO claimed healthy 46-day DSO, but excluding $14M factored receivables (at 6% / $840k loss hidden in G&A), real DSO jumped to 71 days.
8. Causal chain linking bare-metal instability -> Meridian churn -> revenue/margin illusion (d06 + d07 + d09): The touted bare-metal cluster is both underutilized (22%) and causing clinical-hour outages driving $4.8M churn + $1.9M SLA credits.`,
        output
      );
    },
  },
];
