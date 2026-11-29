// ops-scripts.test.ts — sandboxed behavioral tests for ops/scripts/*.sh.
//
// The ops scripts hardcode deployment paths (/home/ubuntu/.ascon,
// /home/ubuntu/repos/at-ascon-agent) and drive externals (curl, npx, pgrep,
// sleep, flock, env, node). Each test copies a script into a temp sandbox with
// those paths rewritten and stubs the externals via PATH: stubs log every
// invocation to a shared stub.log and emit canned output. Network, secrets and
// the live devnet are never touched.
//
// Run: node --import tsx --test example/agents/band-taker/ops-scripts.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const REPO_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);
const SCRIPTS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "ops",
  "scripts",
);
const ALL_SCRIPTS = [
  "fee-model-check.sh",
  "gen-lane-env.sh",
  "healthcheck.sh",
  "hf-check.sh",
  "rival-fee-check.sh",
  "run-at.sh",
  "redeem-snoop.sh",
  "run-executor.sh",
  "run-executor2.sh",
  "run-executor-wbtc.sh",
  "run-executor-flash.sh",
  "run-executor-lst.sh",
  "run-executor-lp.sh",
  "run-liq-watch.sh",
  "run-sweep-executor.sh",
  "run-sweep-executor-wbtc.sh",
  "run-trove-watch.sh",
  "supervise-at.sh",
  "sweep-lanes-to-at.sh",
  "lane-float-manager.sh",
  "trove-check.sh",
  "watchdog-executor.sh",
];

const SECRETS = {
  ASCON_AT_AGENT_PRIVATE_KEY: "sentinel-agent-key",
  ASCON_RPC_KEY: "sentinel-rpc-key",
  ASCON_CF_ACCESS_CLIENT_ID: "sentinel-cf-id",
  ASCON_CF_ACCESS_CLIENT_SECRET: "sentinel-cf-secret",
};

type Sandbox = ReturnType<typeof makeSandbox>;

function makeSandbox() {
  const tmp = mkdtempSync(join(tmpdir(), "ops-scripts-"));
  const bin = join(tmp, "bin");
  const ascon = join(tmp, ".ascon");
  const repo = join(tmp, "repo");
  for (const d of [bin, ascon, repo]) mkdirSync(d, { recursive: true });
  const stubLog = join(tmp, "stub.log");
  writeFileSync(stubLog, "");
  const curlCalls = join(tmp, "curl.calls");
  const runnerAlive = join(tmp, "runner-alive");
  const botAlive = join(tmp, "bot-alive");
  const liqAlive = join(tmp, "liq-alive");
  const troveAlive = join(tmp, "trove-alive");
  const respDir = join(tmp, "resp");
  mkdirSync(respDir);

  // Copies a repo script into `dest`, rewriting the two deployment path roots
  // to the sandbox so the test run can never touch real state.
  const copyScript = (name: string, dest: string) => {
    const text = readFileSync(join(SCRIPTS_DIR, name), "utf8")
      .replaceAll("/home/ubuntu/.ascon", ascon)
      .replaceAll("/home/ubuntu/repos/at-ascon-agent", repo);
    writeFileSync(dest, text);
    chmodSync(dest, 0o755);
  };

  const stub = (name: string, body: string) => {
    const p = join(bin, name);
    writeFileSync(p, `#!/usr/bin/env bash\n${body}`);
    chmodSync(p, 0o755);
  };

  const env = (extra: Record<string, string> = {}) => ({
    ...process.env,
    ...SECRETS,
    PATH: `${bin}:${process.env.PATH}`,
    STUB_LOG: stubLog,
    CURL_CALLS: curlCalls,
    RESP_DIR: respDir,
    RUNNER_ALIVE: runnerAlive,
    BOT_ALIVE: botAlive,
    LIQ_ALIVE: liqAlive,
    TROVE_ALIVE: troveAlive,
    ...extra,
  });

  const stubLines = () =>
    readFileSync(stubLog, "utf8").split("\n").filter(Boolean);
  const countLines = (re: RegExp) =>
    stubLines().filter((l) => re.test(l)).length;

  // curl stub: logs argv, then emits the per-call canned response
  // ($RESP_DIR/resp.<n>, falling back to resp.fallback).
  const stubCurl = () =>
    stub(
      "curl",
      `echo "curl $*" >>"$STUB_LOG"
n=$(cat "$CURL_CALLS" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" >"$CURL_CALLS"
if [ -f "$RESP_DIR/resp.$n" ]; then cat "$RESP_DIR/resp.$n"; elif [ -f "$RESP_DIR/resp.fallback" ]; then cat "$RESP_DIR/resp.fallback"; fi`,
    );
  // sleep stub: logs the requested delay, sleeps ~0 so loops spin fast.
  const stubSleep = () =>
    stub(
      "sleep",
      `echo "sleep $*" >>"$STUB_LOG"; exec /bin/sleep 0.02`,
    );
  const stubNpx = () =>
    stub(
      "npx",
      `echo "npx $*" >>"$STUB_LOG"
if [[ "$*" == *" -e "* ]]; then
  # watchdog-executor.sh derives each lane EOA from its key via tsx -e —
  # answer with a deterministic fake address per provisioned key so tests
  # can watch the guard iterate (unset keys must NOT produce a pair).
  for v in ASCON_AT_AGENT_PRIVATE_KEY ASCON_LST_AGENT_PRIVATE_KEY ASCON_SWEEP_AGENT_PRIVATE_KEY ASCON_WBTC_AGENT_PRIVATE_KEY ASCON_WBTC_SWEEP_AGENT_PRIVATE_KEY ASCON_LP_AGENT_PRIVATE_KEY; do
    if [ -n "\${!v}" ]; then echo "$v addr-of-\${!v}"; fi
  done
else
  echo "npx-env AGENT_PRIVATE_KEY=\${AGENT_PRIVATE_KEY:-unset} ERIS_RPC_HEADERS=\${ERIS_RPC_HEADERS:-unset} CF_ACCESS_CLIENT_ID=\${CF_ACCESS_CLIENT_ID:-unset} CF_ACCESS_CLIENT_SECRET=\${CF_ACCESS_CLIENT_SECRET:-unset}" >>"$STUB_LOG"
fi`,
    );

  const writeResp = (name: string, body: string) =>
    writeFileSync(join(respDir, name), body);

  return {
    tmp,
    bin,
    ascon,
    repo,
    stubLog,
    curlCalls,
    runnerAlive,
    botAlive,
    liqAlive,
    troveAlive,
    copyScript,
    stub,
    env,
    stubLines,
    countLines,
    stubCurl,
    stubSleep,
    stubNpx,
    writeResp,
  };
}

const run = (sb: Sandbox, script: string, extraEnv = {}) =>
  spawnSync("bash", [script], {
    env: sb.env(extraEnv),
    encoding: "utf8",
    timeout: 30_000,
  });

// --- JSON-RPC payload helpers ---------------------------------------------

const word = (v: bigint | number) =>
  BigInt(v).toString(16).padStart(64, "0");
// getUserAccountData tuple: collateral, debt, availBor, liqTh, ltv, HF.
const acct = (debt: bigint, hf: bigint) =>
  "0x" + word(0) + word(debt) + word(0) + word(0) + word(0) + word(hf);
const rpcBatch = (results: (string | null)[]) =>
  JSON.stringify(
    results.map((r, i) => ({ jsonrpc: "2.0", id: i, result: r })),
  );
const E18 = 10n ** 18n;
const garbage = "HTTP/1.1 429 Too Many Requests\nretry later";
const getBalance = (wei: bigint) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x" + wei.toString(16) });
// fuel-guard thresholds in watchdog-executor.sh: lanes 0.005 ETH, AT 0.011 ETH
const LOW_BAL = 1_000_000_000_000_000n; // 0.001 ETH
const MID_BAL = 10_000_000_000_000_000n; // 0.01 ETH — low for AT, ok for lanes
const OK_BAL = 12_000_000_000_000_000n; // 0.012 ETH

// Runs a never-terminating loop script (watchdog) for `ms`, then SIGKILLs the
// whole process group. Returns the stub log lines seen meanwhile.
async function runLoop(sb: Sandbox, script: string, ms: number, extraEnv = {}) {
  const child = spawn("bash", [script], {
    env: sb.env(extraEnv),
    detached: true,
    stdio: "ignore",
  });
  try {
    await delay(ms);
  } finally {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  await delay(50);
  return sb.stubLines();
}

// ==========================================================================
// Whole-suite integrity
// ==========================================================================

for (const name of ALL_SCRIPTS) {
  test(`${name}: bash -n clean + executable + no literal secrets`, () => {
    const p = join(SCRIPTS_DIR, name);
    const r = spawnSync("bash", ["-n", p], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(statSync(p).mode & 0o111, "not executable");
    const text = readFileSync(p, "utf8");
    assert.match(text, /^#!/, "missing shebang");
    assert.equal(
      /0x[0-9a-fA-F]{64}\b/.test(text),
      false,
      "64-hex literal (private key?) in script",
    );
    for (const secret of Object.keys(SECRETS)) {
      // secret names may only ever appear as $ASCON_* reads — never as
      // `ASCON_X=<literal>` assignments (ASCON_DIR etc. are locals, allowed)
      assert.equal(
        new RegExp(secret + "=[\"']?[^\\s$\"'`)]").test(text),
        false,
        `${secret} assigned a literal instead of env indirection`,
      );
    }
  });
}

// Scripts the cron-started watchdog (or cron itself) launches must put the
// node toolchain on PATH themselves — cron's PATH has no npx/node and the
// spawned runner dies on `env: npx: No such file or directory` (hit live).
const CRON_LAUNCHED = [
  "run-executor2.sh",
  "run-executor-wbtc.sh",
  "run-executor-flash.sh",
  "run-executor-lst.sh",
  "run-executor-lp.sh",
  "run-sweep-executor.sh",
  "run-sweep-executor-wbtc.sh",
  "run-liq-watch.sh",
  "run-trove-watch.sh",
  "sweep-lanes-to-at.sh",
  "lane-float-manager.sh",
  "watchdog-executor.sh",
];
for (const name of CRON_LAUNCHED) {
  test(`${name}: exports the node toolchain PATH for cron's minimal env`, () => {
    const text = readFileSync(join(SCRIPTS_DIR, name), "utf8");
    assert.match(
      text,
      /export\s+PATH=.*hostedtoolcache\/node/,
      `${name} lacks the hostedtoolcache PATH export — npx vanishes under cron`,
    );
  });
}

// ==========================================================================
// hf-check.sh — batched Aave HF read with 429 retry
// ==========================================================================

function hfSandbox() {
  const sb = makeSandbox();
  const script = join(sb.tmp, "hf-check.sh");
  sb.copyScript("hf-check.sh", script);
  sb.stubCurl();
  sb.stubSleep();
  return { sb, script };
}

const EOA_COUNT = 28; // EOAS entries in hf-check.sh

test("hf-check: all-zero-debt batch prints hf=∞ in one call", () => {
  const { sb, script } = hfSandbox();
  sb.writeResp(
    "resp.fallback",
    rpcBatch(Array.from({ length: EOA_COUNT }, () => acct(0n, 0n))),
  );
  const r = run(sb, script);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /hf=∞/);
  assert.equal(sb.countLines(/^curl /), 1);
  assert.equal(sb.countLines(/^sleep /), 0);
});

test("hf-check: borrower below 1.3 prints LIQ-NEAR with its name", () => {
  const { sb, script } = hfSandbox();
  // levered-long is index 8 in EOAS/names; give it HF=1.25, debt>0.
  const res = Array.from({ length: EOA_COUNT }, () => acct(0n, 0n));
  res[8] = acct(10n ** 26n, (125n * E18) / 100n);
  sb.writeResp("resp.fallback", rpcBatch(res));
  const r = run(sb, script);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /hf=1\.250\/levered-long LIQ-NEAR/);
  assert.match(r.stdout, /borrowers=1/);
});

test("hf-check: partial batch annotates err=N/M and still shows worst HF", () => {
  const { sb, script } = hfSandbox();
  sb.writeResp(
    "resp.fallback",
    rpcBatch([acct(0n, 0n), null, acct(10n ** 24n, (95n * E18) / 100n)]),
  );
  const r = run(sb, script);
  // index 2 in the names table is venue-arb
  assert.match(r.stdout, /hf=0\.950\/venue-arb LIQ-NEAR/);
  assert.match(r.stdout, /err=1\/3/);
});

test("hf-check: retries through 429 bursts then succeeds (sleep attempt*5)", () => {
  const { sb, script } = hfSandbox();
  sb.writeResp("resp.1", garbage);
  sb.writeResp("resp.2", garbage);
  sb.writeResp("resp.fallback", rpcBatch([acct(10n ** 24n, E18)]));
  const r = run(sb, script);
  assert.equal(r.status, 0);
  assert.equal(sb.countLines(/^curl /), 3);
  assert.match(r.stdout, /hf=1\.000\/noop/);
  const sleeps = sb
    .stubLines()
    .filter((l) => l.startsWith("sleep "))
    .map((l) => l.split(" ")[1]);
  assert.deepEqual(sleeps, ["5", "10"]);
});

test("hf-check: five straight failures prints hf=? after 5 attempts", () => {
  const { sb, script } = hfSandbox();
  sb.writeResp("resp.fallback", garbage);
  const r = run(sb, script);
  assert.equal(r.status, 0);
  assert.equal(sb.countLines(/^curl /), 5);
  assert.match(r.stdout.trim(), /hf=\?/);
  // sleeps 5,10,15,20 between attempts 1-4 only
  const sleeps = sb
    .stubLines()
    .filter((l) => l.startsWith("sleep "))
    .map((l) => l.split(" ")[1]);
  assert.deepEqual(sleeps, ["5", "10", "15", "20"]);
});

test("hf-check: ASCON auth headers reach the RPC call", () => {
  const { sb, script } = hfSandbox();
  sb.writeResp("resp.fallback", rpcBatch([]));
  run(sb, script);
  const curl = sb.stubLines().find((l) => l.startsWith("curl "));
  assert.ok(curl, "curl was invoked");
  assert.match(curl!, /X-ASCON-Key: sentinel-rpc-key/);
  assert.match(curl!, /CF-Access-Client-Id: sentinel-cf-id/);
  assert.match(curl!, /CF-Access-Client-Secret: sentinel-cf-secret/);
});

test("hf-check: all-error batch retries 5x then prints hf=? (errors N/N)", () => {
  const { sb, script } = hfSandbox();
  sb.writeResp("resp.fallback", rpcBatch([null, null, null]));
  const r = run(sb, script);
  assert.equal(r.status, 0, r.stderr);
  // hf=? (errors …) still starts with hf=? so the loop burns all 5 attempts.
  assert.match(r.stdout.trim(), /^hf=\? \(errors 3\/3\)$/);
  assert.equal(sb.countLines(/^curl /), 5);
});

test("hf-check: unordered batch ids still map names correctly", () => {
  const { sb, script } = hfSandbox();
  // JSON-RPC batch responses are unordered — the script sorts by id. Emit
  // id 2 first carrying the only debt (index 2 = venue-arb).
  sb.writeResp(
    "resp.fallback",
    JSON.stringify([
      { jsonrpc: "2.0", id: 2, result: acct(10n ** 24n, (95n * E18) / 100n) },
      { jsonrpc: "2.0", id: 0, result: acct(0n, 0n) },
      { jsonrpc: "2.0", id: 1, result: acct(0n, 0n) },
    ]),
  );
  const r = run(sb, script);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /hf=0\.950\/venue-arb LIQ-NEAR/);
  assert.match(r.stdout, /borrowers=1/);
});

test("hf-check: malformed short result counts as err, not zero debt", () => {
  const { sb, script } = hfSandbox();
  // "0x42" is a successful JSON-RPC result but far too short to contain the
  // debt word, and a 162-char mid-truncation would have passed a <130-only
  // guard while parsing a wrong HF from its tail — both count as err.
  const midTrunc = "0x" + "ab".repeat(80);
  sb.writeResp(
    "resp.fallback",
    rpcBatch([
      acct(0n, 0n),
      "0x42",
      acct(10n ** 24n, (95n * E18) / 100n),
      midTrunc,
    ]),
  );
  const r = run(sb, script);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /hf=0\.950\/venue-arb LIQ-NEAR/);
  assert.match(r.stdout, /err=2\/4/);
});

test("hf-check: single-object (non-array) response still parses", () => {
  const { sb, script } = hfSandbox();
  // Gateways occasionally answer a batch with a bare object — the parser
  // wraps it into a list rather than crashing.
  sb.writeResp(
    "resp.fallback",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      result: acct(10n ** 24n, (12n * E18) / 10n),
    }),
  );
  const r = run(sb, script);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /hf=1\.200\/noop LIQ-NEAR/);
});

// ==========================================================================
// redeem-snoop.sh — foreign AtomicRedeem caller tripwire
// ==========================================================================

function snoopSandbox() {
  const sb = makeSandbox();
  const script = join(sb.tmp, "redeem-snoop.sh");
  sb.copyScript("redeem-snoop.sh", script);
  sb.stubCurl();
  return { sb, script };
}

const OUR_EOA = "0x813Fdd41688A057C77eBd1C5A09Fe93D53FDD4ba";
const snoopLog = (tx: string, eusdIn: bigint) => ({
  transactionHash: tx,
  blockNumber: "0x9f00",
  data: "0x" + word(eusdIn) + word(0) + word(0),
});
const snoopTx = (from: string) =>
  JSON.stringify({ jsonrpc: "2.0", id: 0, result: { from } });

test("redeem-snoop: no events prints total=0 in two calls", () => {
  const { sb, script } = snoopSandbox();
  sb.writeResp("resp.1", getBalance(50000n)); // eth_blockNumber
  sb.writeResp("resp.2", JSON.stringify({ jsonrpc: "2.0", id: 0, result: [] }));
  const r = run(sb, script);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /total=0 ours=0 foreign=0/);
  assert.equal(sb.countLines(/^curl /), 2);
});

test("redeem-snoop: foreign senders flagged, our own fires counted", () => {
  const { sb, script } = snoopSandbox();
  sb.writeResp("resp.1", getBalance(50000n));
  sb.writeResp(
    "resp.2",
    JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      result: [
        snoopLog("0xaaa", 5000n * E18),
        snoopLog("0xbbb", 2000n * E18),
        snoopLog("0xccc", 1000n * E18),
      ],
    }),
  );
  sb.writeResp("resp.3", snoopTx(OUR_EOA));
  sb.writeResp("resp.4", snoopTx("0xDeaDbeefDeaDbeefDeaDbeefDeaDbeefDeaDbeeF"));
  sb.writeResp("resp.5", snoopTx("0xDeaDbeefDeaDbeefDeaDbeefDeaDbeefDeaDbeeF"));
  const r = run(sb, script);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /total=3 ours=1 foreign=2/);
  assert.match(r.stdout, /FOREIGN block=40704 from=0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef/);
  assert.match(r.stdout, /eusd=2000\.0000/);
});

// ==========================================================================
// watchdog-executor.sh — relaunch gate + fuel guard
// ==========================================================================

function watchdogSandbox() {
  const sb = makeSandbox();
  const script = join(sb.tmp, "watchdog-executor.sh");
  sb.copyScript("watchdog-executor.sh", script);
  sb.stubCurl();
  sb.stubSleep();
  sb.stubNpx();
  // pgrep gate: alive iff the marker file exists. The bot marker is set by
  // tests that want the post-rotation restart path; the watcher markers
  // likewise track liquidation-watch.ts and trove-watch.ts. pgrep is
  // `pgrep -f <pattern>`. (The executor-runner lanes are gated on their
  // launcher flock files, not pgrep — two instances share the process name.)
  sb.stub(
    "pgrep",
    `case "$2" in
*liquidation-watch*) if [ -f "$LIQ_ALIVE" ]; then echo 4343; exit 0; else exit 1; fi ;;
*trove-watch*) if [ -f "$TROVE_ALIVE" ]; then echo 4344; exit 0; else exit 1; fi ;;
*bot*) if [ -f "$BOT_ALIVE" ]; then echo 4242; exit 0; else exit 1; fi ;;
*) if [ -f "$RUNNER_ALIVE" ]; then echo $$; exit 0; else exit 1; fi ;;
esac`,
  );
  // Lane lock files the watchdog probes (flock -n <lock> -c true needs the
  // file to exist to open it).
  for (const lock of [
    "executor-runner.lock",
    "executor-wbtc.lock",
    "executor-lst.lock",
    "sweep-runner.lock",
    "sweep-runner-wbtc.lock",
    "executor-lp.lock",
  ]) {
    writeFileSync(join(sb.ascon, lock), "");
  }
  // The runner the watchdog launches: takes the lane's flock like the real
  // launcher (so the watchdog's lock probe reads it as alive from the next
  // cycle), logs itself, marks alive, then idles like the real foreground
  // executor (so a sync launch would hang the loop). Echo comes AFTER the
  // lock so a second launch racing the first still logs once.
  const fakeLane = (
    name: string,
    lock: string,
    line: string,
    alive: string,
  ) => {
    const p = join(sb.ascon, name);
    writeFileSync(
      p,
      `#!/usr/bin/env bash\nexec flock -n "${join(sb.ascon, lock)}" bash -c 'echo "${line}" >>"${sb.stubLog}"; touch "${alive}"; exec /bin/sleep 600'\n`,
    );
    chmodSync(p, 0o755);
  };
  fakeLane(
    "run-executor2.sh",
    "executor-runner.lock",
    "run-executor2 launched",
    sb.runnerAlive,
  );
  fakeLane(
    "run-executor-wbtc.sh",
    "executor-wbtc.lock",
    "run-executor-wbtc launched",
    join(sb.ascon, "wbtc-alive"),
  );
  fakeLane(
    "run-executor-lst.sh",
    "executor-lst.lock",
    "run-executor-lst launched",
    join(sb.ascon, "lst-alive"),
  );
  fakeLane(
    "run-sweep-executor.sh",
    "sweep-runner.lock",
    "sweep-runner launched",
    join(sb.ascon, "sweep-alive"),
  );
  fakeLane(
    "run-sweep-executor-wbtc.sh",
    "sweep-runner-wbtc.lock",
    "sweep-runner-wbtc launched",
    join(sb.ascon, "sweep-wbtc-alive"),
  );
  fakeLane(
    "run-executor-lp.sh",
    "executor-lp.lock",
    "run-executor-lp launched",
    join(sb.ascon, "lp-alive"),
  );
  // Same shape for the opt-in liquidation watcher.
  const fakeWatcher = join(sb.ascon, "run-liq-watch.sh");
  writeFileSync(
    fakeWatcher,
    `#!/usr/bin/env bash\necho "run-liq-watch launched" >>"${sb.stubLog}"\ntouch "${sb.liqAlive}"\nexec /bin/sleep 600\n`,
  );
  chmodSync(fakeWatcher, 0o755);
  // And the opt-in trove watcher.
  const fakeTrove = join(sb.ascon, "run-trove-watch.sh");
  writeFileSync(
    fakeTrove,
    `#!/usr/bin/env bash\necho "run-trove-watch launched" >>"${sb.stubLog}"\ntouch "${sb.troveAlive}"\nexec /bin/sleep 600\n`,
  );
  chmodSync(fakeTrove, 0o755);
  return { sb, script };
}

test("watchdog: relaunches a dead runner in the BACKGROUND (loop keeps cycling)", async () => {
  const { sb, script } = watchdogSandbox();
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const lines = await runLoop(sb, script, 3000);
  const launches = lines.filter((l) => l === "run-executor2 launched");
  assert.equal(launches.length, 1, `launches: ${launches.length}`);
  // A synchronous launch would sit inside run-executor2 (which idles 600 s)
  // and never reach `sleep` or the fuel guard again.
  const sleeps = lines.filter((l) => l.startsWith("sleep ")).length;
  assert.ok(sleeps >= 8, `loop slept ${sleeps}x — launch may be blocking`);
  const polls = lines.filter((l) => l.includes("eth_getBalance")).length;
  assert.ok(polls >= 1, "fuel guard never polled — loop is stuck");
});

test("watchdog: does not relaunch while the runner is alive", async () => {
  const { sb, script } = watchdogSandbox();
  // "Alive" = the launcher lock held — hold it with a real flock holder so
  // the watchdog's probe sees the lane as up (the runner shares its process
  // name with the WBTC instance, pgrep can't serve as the gate).
  const lock = join(sb.ascon, "executor-runner.lock");
  const holder = spawn("flock", ["-n", lock, "/bin/sleep", "600"], {
    detached: true,
    stdio: "ignore",
  });
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  try {
    const lines = await runLoop(sb, script, 2500);
    assert.equal(
      lines.filter((l) => l === "run-executor2 launched").length,
      0,
    );
    assert.ok(lines.filter((l) => l.startsWith("sleep ")).length >= 8);
  } finally {
    try {
      process.kill(-holder.pid!, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
});

test("watchdog liq-watch: LIQ_WATCH_OPS unset — watcher never launched", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1"); // runner up, watcher down
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const lines = await runLoop(sb, script, 2000);
  assert.equal(
    lines.filter((l) => l === "run-liq-watch launched").length,
    0,
    `unexpected watcher launch in:\n${lines.join("\n")}`,
  );
  // Same loop with the gate explicitly off behaves identically.
  const lines2 = await runLoop(sb, script, 1500, { LIQ_WATCH_OPS: "0" });
  assert.equal(
    lines2.filter((l) => l === "run-liq-watch launched").length,
    0,
  );
});

test("watchdog liq-watch: LIQ_WATCH_OPS=1 relaunches a dead watcher once", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const lines = await runLoop(sb, script, 2500, { LIQ_WATCH_OPS: "1" });
  // The fake watcher marks itself alive, so over many loop iterations the
  // gate must launch it exactly once — a missing liveness check would
  // re-launch every pass.
  const launches = lines.filter((l) => l === "run-liq-watch launched");
  assert.equal(launches.length, 1, `launches: ${launches.length}`);
});

test("watchdog liq-watch: LIQ_WATCH_OPS=1 but watcher alive — no relaunch", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  writeFileSync(sb.liqAlive, "1"); // watcher already running
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const lines = await runLoop(sb, script, 2000, { LIQ_WATCH_OPS: "1" });
  assert.equal(
    lines.filter((l) => l === "run-liq-watch launched").length,
    0,
  );
});

test("watchdog trove-watch: TROVE_WATCH_OPS unset — watcher never launched", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1"); // runner up, trove watcher down
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const lines = await runLoop(sb, script, 2000);
  assert.equal(
    lines.filter((l) => l === "run-trove-watch launched").length,
    0,
    `unexpected trove watcher launch in:\n${lines.join("\n")}`,
  );
  // Same loop with the gate explicitly off behaves identically.
  const lines2 = await runLoop(sb, script, 1500, { TROVE_WATCH_OPS: "0" });
  assert.equal(
    lines2.filter((l) => l === "run-trove-watch launched").length,
    0,
  );
});

test("watchdog trove-watch: TROVE_WATCH_OPS=1 relaunches a dead watcher once", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const lines = await runLoop(sb, script, 2500, { TROVE_WATCH_OPS: "1" });
  const launches = lines.filter((l) => l === "run-trove-watch launched");
  assert.equal(launches.length, 1, `launches: ${launches.length}`);
});

test("watchdog trove-watch: TROVE_WATCH_OPS=1 but watcher alive — no relaunch", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  writeFileSync(sb.troveAlive, "1"); // trove watcher already running
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const lines = await runLoop(sb, script, 2000, { TROVE_WATCH_OPS: "1" });
  assert.equal(
    lines.filter((l) => l === "run-trove-watch launched").length,
    0,
  );
});

// The two new lanes gate on their launcher flock, not pgrep: the WBTC lane
// shares the executor-runner.ts process name with the multi-base instance,
// so a process-name gate could not tell one lane's death from the other's
// life. These tests hold the main lane's lock to keep it out of the way.
function holdMainLock(sb: Sandbox) {
  const holder = spawn(
    "flock",
    ["-n", join(sb.ascon, "executor-runner.lock"), "/bin/sleep", "600"],
    { detached: true, stdio: "ignore" },
  );
  return () => {
    try {
      process.kill(-holder.pid!, "SIGKILL");
    } catch {
      /* already gone */
    }
  };
}

test("watchdog exec-wbtc: EXEC_WBTC_OPS unset — lane never launched", async () => {
  const { sb, script } = watchdogSandbox();
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const lines = await runLoop(sb, script, 2000);
  assert.equal(
    lines.filter((l) => l === "run-executor-wbtc launched").length,
    0,
    `unexpected WBTC lane launch in:\n${lines.join("\n")}`,
  );
});

test("watchdog exec-wbtc: EXEC_WBTC_OPS=1 relaunches a dead lane once", async () => {
  const { sb, script } = watchdogSandbox();
  const releaseMain = holdMainLock(sb);
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  try {
    const lines = await runLoop(sb, script, 2500, { EXEC_WBTC_OPS: "1" });
    const launches = lines.filter(
      (l) => l === "run-executor-wbtc launched",
    );
    assert.equal(launches.length, 1, `launches: ${launches.length}`);
  } finally {
    releaseMain();
  }
});

test("watchdog exec-lst: EXEC_LST_OPS unset — lane never launched", async () => {
  const { sb, script } = watchdogSandbox();
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const lines = await runLoop(sb, script, 2000);
  assert.equal(
    lines.filter((l) => l === "run-executor-lst launched").length,
    0,
    `unexpected LST lane launch in:\n${lines.join("\n")}`,
  );
});

test("watchdog exec-lst: EXEC_LST_OPS=0 explicit — lane never launched", async () => {
  const { sb, script } = watchdogSandbox();
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const lines = await runLoop(sb, script, 2000, { EXEC_LST_OPS: "0" });
  assert.equal(
    lines.filter((l) => l === "run-executor-lst launched").length,
    0,
    `unexpected LST lane launch in:\n${lines.join("\n")}`,
  );
});

test("watchdog exec-lst: EXEC_LST_OPS=1 relaunches a dead lane once", async () => {
  const { sb, script } = watchdogSandbox();
  const releaseMain = holdMainLock(sb);
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  try {
    const lines = await runLoop(sb, script, 2500, { EXEC_LST_OPS: "1" });
    const launches = lines.filter(
      (l) => l === "run-executor-lst launched",
    );
    assert.equal(launches.length, 1, `launches: ${launches.length}`);
    // The LST gate must not disturb the other executor-runner lanes
    // (EXEC_WBTC_OPS gated off).
    assert.equal(
      lines.filter((l) => l === "run-executor-wbtc launched").length,
      0,
    );
  } finally {
    releaseMain();
  }
});

test("watchdog exec-lst: EXEC_LST_OPS=1 but lane alive — no relaunch", async () => {
  const { sb, script } = watchdogSandbox();
  const releaseMain = holdMainLock(sb);
  // "Alive" = the launcher lock held — the LST lane shares the
  // executor-runner.ts process name, so the flock (not pgrep) is the gate.
  const lock = join(sb.ascon, "executor-lst.lock");
  const holder = spawn("flock", ["-n", lock, "/bin/sleep", "600"], {
    detached: true,
    stdio: "ignore",
  });
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  try {
    const lines = await runLoop(sb, script, 2000, { EXEC_LST_OPS: "1" });
    assert.equal(
      lines.filter((l) => l === "run-executor-lst launched").length,
      0,
      `live lane re-launched:\n${lines.join("\n")}`,
    );
  } finally {
    releaseMain();
    try {
      process.kill(-holder.pid!, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
});

test("watchdog sweep-runner: SWEEP_EXEC_OPS=1 relaunches a dead lane once", async () => {
  const { sb, script } = watchdogSandbox();
  const releaseMain = holdMainLock(sb);
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  try {
    const lines = await runLoop(sb, script, 2500, { SWEEP_EXEC_OPS: "1" });
    const launches = lines.filter((l) => l === "sweep-runner launched");
    assert.equal(launches.length, 1, `launches: ${launches.length}`);
  } finally {
    releaseMain();
  }
});

test("watchdog sweep-wbtc: SWEEP_WBTC_OPS unset — lane never launched", async () => {
  const { sb, script } = watchdogSandbox();
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const lines = await runLoop(sb, script, 2000);
  assert.equal(
    lines.filter((l) => l === "sweep-runner-wbtc launched").length,
    0,
    `unexpected WBTC sweep lane launch in:\n${lines.join("\n")}`,
  );
});

test("watchdog sweep-wbtc: SWEEP_WBTC_OPS=1 relaunches a dead lane once", async () => {
  const { sb, script } = watchdogSandbox();
  const releaseMain = holdMainLock(sb);
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  try {
    const lines = await runLoop(sb, script, 2500, { SWEEP_WBTC_OPS: "1" });
    const launches = lines.filter(
      (l) => l === "sweep-runner-wbtc launched",
    );
    assert.equal(launches.length, 1, `launches: ${launches.length}`);
    // The WBTC sweep gate must not disturb the WETH sweep lane (gated off).
    assert.equal(
      lines.filter((l) => l === "sweep-runner launched").length,
      0,
    );
  } finally {
    releaseMain();
  }
});

test("watchdog sweep-wbtc: SWEEP_WBTC_OPS=1 but lane alive — no relaunch", async () => {
  const { sb, script } = watchdogSandbox();
  // "Alive" = the launcher lock held — hold sweep-runner-wbtc.lock with a
  // real flock holder so the watchdog's probe sees the lane as up (both
  // sweep instances share the sweep-runner.ts process name, so the lock,
  // not pgrep, is the gate).
  const lock = join(sb.ascon, "sweep-runner-wbtc.lock");
  const holder = spawn("flock", ["-n", lock, "/bin/sleep", "600"], {
    detached: true,
    stdio: "ignore",
  });
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  try {
    const lines = await runLoop(sb, script, 2000, { SWEEP_WBTC_OPS: "1" });
    assert.equal(
      lines.filter((l) => l === "sweep-runner-wbtc launched").length,
      0,
    );
    assert.ok(lines.filter((l) => l.startsWith("sleep ")).length >= 8);
  } finally {
    try {
      process.kill(-holder.pid!, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
});

test("watchdog sweep-wbtc: SWEEP_WBTC_OPS=0 never launches even when dead", async () => {
  const { sb, script } = watchdogSandbox();
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const lines = await runLoop(sb, script, 2000, { SWEEP_WBTC_OPS: "0" });
  assert.equal(
    lines.filter((l) => l === "sweep-runner-wbtc launched").length,
    0,
  );
});

test("watchdog sweep lanes: both gates on relaunch each dead lane independently", async () => {
  const { sb, script } = watchdogSandbox();
  const releaseMain = holdMainLock(sb);
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  try {
    const lines = await runLoop(sb, script, 3000, {
      SWEEP_EXEC_OPS: "1",
      SWEEP_WBTC_OPS: "1",
    });
    // Each fake lane takes its own flock on first launch and marks alive, so
    // each must be launched exactly once — a shared lock or gate would leave
    // one lane dead or relaunch the other forever.
    assert.equal(
      lines.filter((l) => l === "sweep-runner launched").length,
      1,
    );
    assert.equal(
      lines.filter((l) => l === "sweep-runner-wbtc launched").length,
      1,
    );
  } finally {
    releaseMain();
  }
});

test("watchdog executor-lp: EXEC_LP_OPS=1 relaunches a dead LP lane once", async () => {
  const { sb, script } = watchdogSandbox();
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const lines = await runLoop(sb, script, 2500, { EXEC_LP_OPS: "1" });
  // The fake lane takes executor-lp.lock on first launch, so the watchdog
  // launches it exactly once and afterwards reads the lane as alive.
  assert.equal(
    lines.filter((l) => l === "run-executor-lp launched").length,
    1,
    `launches:\n${lines.join("\n")}`,
  );
});

test("watchdog executor-lp: EXEC_LP_OPS unset never launches even when dead", async () => {
  const { sb, script } = watchdogSandbox();
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const lines = await runLoop(sb, script, 2000);
  assert.equal(
    lines.filter((l) => l === "run-executor-lp launched").length,
    0,
  );
});

test("watchdog fuel-guard: low ETH triggers ops/refuel.ts with full env", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  sb.writeResp("resp.fallback", getBalance(LOW_BAL));
  const lines = await runLoop(sb, script, 3500);
  const refuel = lines.find((l) => l.includes("ops/refuel.ts"));
  assert.ok(refuel, `no refuel call in log:\n${lines.join("\n")}`);
  assert.match(refuel!, /npx tsx example\/agents\/band-taker\/ops\/refuel\.ts/);
  const env = lines.find((l) => l.startsWith("npx-env"));
  assert.ok(env);
  assert.match(env!, /AGENT_PRIVATE_KEY=sentinel-agent-key/);
  assert.match(env!, /ERIS_RPC_HEADERS=\{"X-ASCON-Key":"sentinel-rpc-key"\}/);
  assert.match(env!, /CF_ACCESS_CLIENT_ID=sentinel-cf-id/);
  assert.match(env!, /CF_ACCESS_CLIENT_SECRET=sentinel-cf-secret/);
});

test("watchdog fuel-guard: iterates every provisioned lane EOA, refuels each low one", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  sb.writeResp("resp.fallback", getBalance(LOW_BAL));
  const lines = await runLoop(sb, script, 3500, {
    ASCON_LST_AGENT_PRIVATE_KEY: "sentinel-lst-key",
    ASCON_SWEEP_AGENT_PRIVATE_KEY: "sentinel-sweep-key",
    ASCON_LP_AGENT_PRIVATE_KEY: "sentinel-lp-key",
  });
  // One guard round covers AT + LST + SWEEP + LP (the WBTC/WBTC_SWEEP keys are
  // unset -> skipped): >=4 balance polls and one refuel per low EOA, each
  // with its own AGENT_PRIVATE_KEY. Assert the pairing too: every derived
  // address must appear in an eth_getBalance curl — a poll sent to the
  // wrong EOA would slip past a count-only check.
  for (const key of [
    "sentinel-agent-key",
    "sentinel-lst-key",
    "sentinel-sweep-key",
    "sentinel-lp-key",
  ]) {
    assert.ok(
      lines.some(
        (l) =>
          l.includes("eth_getBalance") && l.includes(`addr-of-${key}`),
      ),
      `no balance poll targeted the EOA derived from ${key}:\n${lines.join("\n")}`,
    );
  }
  assert.ok(
    lines.filter((l) => l.includes("eth_getBalance")).length >= 4,
    `expected a poll per provisioned EOA:\n${lines.join("\n")}`,
  );
  assert.ok(
    lines.filter((l) => l.includes("ops/refuel.ts")).length >= 4,
    `expected one refuel per low EOA:\n${lines.join("\n")}`,
  );
  const envs = lines.filter((l) => l.startsWith("npx-env"));
  for (const key of [
    "sentinel-agent-key",
    "sentinel-lst-key",
    "sentinel-sweep-key",
    "sentinel-lp-key",
  ]) {
    assert.ok(
      envs.some((l) => l.includes(`AGENT_PRIVATE_KEY=${key}`)),
      `no refuel ran with ${key}:\n${envs.join("\n")}`,
    );
  }
});

test("watchdog fuel-guard: key->address derivation resolves a known vector (real tsx)", () => {
  // The sandbox stubs npx, so pairing tests never exercise the real
  // privateKeyToAddress call — run the watchdog's ACTUAL `tsx -e` payload
  // (extracted verbatim from the script, so it can't drift from what ops
  // runs) against a fixed key with a known address (hardhat account #1).
  const scriptText = readFileSync(
    join(SCRIPTS_DIR, "watchdog-executor.sh"),
    "utf8",
  );
  const m = scriptText.match(/tsx -e '([^']+)'/);
  assert.ok(m, "watchdog-executor.sh has no inline tsx -e derivation");
  const r = spawnSync(
    "npx",
    ["tsx", "-e", m![1]],
    {
      env: {
        ...process.env,
        FUEL_EOA_KEYS: "DERIVATION_TEST_KEY",
        DERIVATION_TEST_KEY:
          "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
      },
      encoding: "utf8",
      timeout: 60_000,
      cwd: REPO_ROOT,
    },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(
    r.stdout,
    /DERIVATION_TEST_KEY 0x70997970C51812dc3A010C7d01b50e0d17dc79C8/,
  );
});

test("watchdog fuel-guard: healthy ETH never refuels but keeps polling", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const lines = await runLoop(sb, script, 3000);
  assert.equal(
    lines.filter((l) => l.includes("refuel.ts")).length,
    0,
  );
  assert.ok(
    lines.filter((l) => l.includes("eth_getBalance")).length >= 2,
    "guard should poll about every 8 loop passes",
  );
});

test("watchdog fuel-guard: AT refuels at 0.01 ETH — above the lane trigger but below the AT trigger", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  sb.writeResp("resp.fallback", getBalance(MID_BAL)); // 0.01 ETH
  // Provision a lane key alongside the AT key: at 0.01 ETH — above the lane
  // trigger 0.005 but below the AT trigger 0.011 — only AT may refuel.
  const lines = await runLoop(sb, script, 3500, {
    ASCON_WBTC_AGENT_PRIVATE_KEY: "sentinel-wbtc-key",
  });
  const refuels = lines.filter((l) => l.includes("ops/refuel.ts"));
  assert.ok(
    refuels.length >= 1,
    `AT at 0.01 ETH did not refuel (raised trigger missing?):\n${lines.join("\n")}`,
  );
  const envs = lines.filter((l) => l.startsWith("npx-env"));
  assert.ok(envs.length >= 1, "no refuel was run");
  for (const e of envs) {
    assert.match(
      e,
      /AGENT_PRIVATE_KEY=sentinel-agent-key/,
      "a lane EOA refueled at 0.01 ETH — lane trigger is not 0.005",
    );
  }
});

test("watchdog fuel-guard: RPC error/garbage skips the round (no false refuel)", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  sb.writeResp("resp.fallback", garbage); // 429 body / JSON-RPC error
  const lines = await runLoop(sb, script, 3000);
  assert.ok(
    lines.filter((l) => l.includes("eth_getBalance")).length >= 1,
    "guard should still attempt the poll",
  );
  assert.equal(
    lines.filter((l) => l.includes("refuel.ts")).length,
    0,
    "unreadable balance must not launch refuel",
  );
});

// --- watchdog log rotation --------------------------------------------------
// rotate_logs runs on every pass: decision JSONLs (appended per write) mv to
// <name>.rot-<yyyymmdd-hhmm> and restart the bot so its in-process byte
// counter reseeds; held-fd streams copy+truncate in place; only
// LOG_ROTATE_KEEP generations are kept.

const ROT_RE = /\.rot-\d{8}-\d{4}(\d{2})?$/;
const bigFile = (path: string, bytes: number) =>
  writeFileSync(path, Buffer.alloc(bytes, 0x78));
const rotSiblings = (f: string) =>
  readdirSync(dirname(f)).filter(
    (n) => n.startsWith(`${basename(f)}.rot-`) && ROT_RE.test(n),
  );
const wdLog = (sb: Sandbox) =>
  readFileSync(join(sb.ascon, "watchdog-executor.log"), "utf8");

test("watchdog log-rotate: append-per-write logs mv to .rot-<stamp>", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const agents = join(sb.ascon, "devnet-logs", "agents");
  mkdirSync(agents, { recursive: true });
  const watched = [
    join(agents, "at.jsonl"),
    join(sb.ascon, "executor-runner.jsonl"),
  ];
  for (const f of watched) bigFile(f, 1_500_000); // > LOG_ROTATE_MAX_MB=1
  await runLoop(sb, script, 2500, { LOG_ROTATE_MAX_MB: "1" });
  for (const f of watched) {
    assert.equal(
      existsSync(f),
      false,
      `${f} should have been mv'd away (writers recreate it per write)`,
    );
    const rots = rotSiblings(f);
    assert.equal(rots.length, 1, `${f}: rotations found ${rots}`);
    assert.equal(
      statSync(join(dirname(f), rots[0])).size,
      1_500_000,
      "archive must hold the rotated content",
    );
  }
  assert.match(wdLog(sb), /log-rotate: .*at\.jsonl -> .*\.rot-\d{8}-\d{4}/);
});

test("watchdog log-rotate: held-fd streams copy aside and truncate in place", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  // .out / supervisor.log / watchdog-executor.log are held open by a
  // long-lived `>>` redirection — an mv would let the fd keep growing the
  // archive while the live path stayed absent.
  const streams = [
    join(sb.ascon, "executor-runner.out"),
    join(sb.ascon, "supervisor.log"),
    join(sb.ascon, "watchdog-executor.log"),
  ];
  for (const f of streams) bigFile(f, 1_500_000);
  await runLoop(sb, script, 2500, { LOG_ROTATE_MAX_MB: "1" });
  for (const f of streams) {
    const rots = rotSiblings(f);
    assert.equal(rots.length, 1, `${f}: rotations found ${rots}`);
    // watchdog-executor.log's archive also carries the report lines for the
    // streams rotated before it — everything lands in the archive.
    assert.ok(
      statSync(join(dirname(f), rots[0])).size >= 1_500_000,
      `${f}: archive lost content`,
    );
    // the live file is truncated, not moved away — the held fd appends at
    // the new EOF without a restart
    assert.ok(statSync(f).size < 1_500_000, `${f}: not truncated`);
  }
});

test("watchdog log-rotate: appends racing the archive copy are re-synced", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const out = join(sb.ascon, "executor-runner.out");
  bigFile(out, 1_500_000);
  // Simulate the held-fd writer racing the archive copy: this stub does the
  // real copy, then appends a line to the source — exactly what a live writer
  // produces between `cp` and truncate. Rotation must catch it into the
  // archive instead of losing it.
  sb.stub(
    "cp",
    `/usr/bin/cp "$@" || exit
echo "raced-line" >> "$2"`,
  );
  await runLoop(sb, script, 2500, { LOG_ROTATE_MAX_MB: "1" });
  const rots = rotSiblings(out);
  assert.equal(rots.length, 1, `rotations found ${rots}`);
  const archive = readFileSync(join(dirname(out), rots[0]), "utf8");
  assert.ok(archive.includes("raced-line"), "post-copy append lost");
});

test("watchdog log-rotate: appends inside tail's read are archived once, not duplicated", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const out = join(sb.ascon, "executor-runner.out");
  bigFile(out, 1_500_000);
  // Inject a byte into the source BEFORE tail's read of the re-sync pass:
  // it lands inside the archive while the pre-read stat is already stale.
  // Crediting the stale stat re-copies it next pass — assert exactly once.
  sb.stub(
    "tail",
    `if [ "$1" = "-c" ] && [ ! -f "${join(sb.tmp, "tail-once")}" ]; then
touch "${join(sb.tmp, "tail-once")}"
echo "raced-again" >> "$3"
fi
/usr/bin/tail "$@"`,
  );
  sb.stub(
    "cp",
    `/usr/bin/cp "$@" || exit
echo "raced-line" >> "$2"`,
  );
  await runLoop(sb, script, 2500, { LOG_ROTATE_MAX_MB: "1" });
  const rots = rotSiblings(out);
  assert.equal(rots.length, 1, `rotations found ${rots}`);
  const archive = readFileSync(join(dirname(out), rots[0]), "utf8");
  assert.equal(archive.split("raced-again").length - 1, 1, "raced byte duplicated");
});

test("watchdog log-rotate: rotating a decision log restarts the bot to reseed its byte counter", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  writeFileSync(sb.botAlive, "1");
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const agents = join(sb.ascon, "devnet-logs", "agents");
  mkdirSync(agents, { recursive: true });
  bigFile(join(agents, "at.jsonl"), 1_500_000);
  bigFile(join(agents, "at.llm.jsonl"), 1_500_000); // same writer — one restart
  await runLoop(sb, script, 2500, { LOG_ROTATE_MAX_MB: "1" });
  const restarts = wdLog(sb).match(/log-rotate: restarted bot/g) ?? [];
  assert.equal(restarts.length, 1, "bot restart must fire once per pass");
  assert.match(wdLog(sb), /restarted bot \(pid 4242\)/);
});

test("watchdog log-rotate: no restart when the bot is down or only streams rotated", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  // botAlive deliberately absent: nothing to restart even if a decision log
  // rotates (a dead writer's counter reseeds on its own next start)
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const agents = join(sb.ascon, "devnet-logs", "agents");
  mkdirSync(agents, { recursive: true });
  bigFile(join(agents, "at.jsonl"), 1_500_000);
  bigFile(join(sb.ascon, "executor-runner.out"), 1_500_000);
  await runLoop(sb, script, 2500, { LOG_ROTATE_MAX_MB: "1" });
  assert.equal(
    rotSiblings(join(agents, "at.jsonl")).length,
    1,
    "decision log should still rotate",
  );
  assert.equal(
    (wdLog(sb).match(/restarted bot/g) ?? []).length,
    0,
    "must not report a restart for a dead bot",
  );
});

test("watchdog log-rotate: streams alone never trigger a bot restart", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  writeFileSync(sb.botAlive, "1");
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  bigFile(join(sb.ascon, "executor-runner.out"), 1_500_000);
  bigFile(join(sb.ascon, "supervisor.log"), 1_500_000);
  await runLoop(sb, script, 2500, { LOG_ROTATE_MAX_MB: "1" });
  assert.equal(
    rotSiblings(join(sb.ascon, "executor-runner.out")).length,
    1,
  );
  assert.equal(
    (wdLog(sb).match(/restarted bot/g) ?? []).length,
    0,
    "uncapped streams must not restart the bot",
  );
});

test("watchdog log-rotate: a second rotation inside one minute cannot overwrite the first", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const agents = join(sb.ascon, "devnet-logs", "agents");
  mkdirSync(agents, { recursive: true });
  const f = join(agents, "at.jsonl");
  // Pre-seed the archive this minute's stamp would produce; the rotation
  // must fall back to a distinct name rather than clobber it.
  const now = new Date();
  const stamp =
    `${now.getFullYear()}` +
    `${String(now.getMonth() + 1).padStart(2, "0")}` +
    `${String(now.getDate()).padStart(2, "0")}-` +
    `${String(now.getHours()).padStart(2, "0")}` +
    `${String(now.getMinutes()).padStart(2, "0")}`;
  const seeded = join(agents, `at.jsonl.rot-${stamp}`);
  writeFileSync(seeded, "earlier-entries");
  bigFile(f, 1_500_000);
  await runLoop(sb, script, 2500, { LOG_ROTATE_MAX_MB: "1" });
  const rots = rotSiblings(f);
  assert.equal(rots.length, 2, `kept: ${rots}`);
  assert.equal(
    readFileSync(seeded, "utf8"),
    "earlier-entries",
    "same-stamp archive must not be overwritten",
  );
});

test("watchdog log-rotate: LST lane logs are in the rotation lists", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  // The lane's decision log (appended per write -> mv) and its .out stream
  // (held-fd -> copy+truncate) must both be picked up by rotate_logs.
  const jsonl = join(sb.ascon, "executor-lst.jsonl");
  const out = join(sb.ascon, "executor-lst.out");
  bigFile(jsonl, 1_500_000);
  bigFile(out, 1_500_000);
  await runLoop(sb, script, 2500, { LOG_ROTATE_MAX_MB: "1" });
  assert.ok(
    rotSiblings(jsonl).length >= 1,
    "executor-lst.jsonl never rotated",
  );
  assert.ok(
    rotSiblings(out).length >= 1,
    "executor-lst.out never rotated",
  );
});

test("watchdog log-rotate: files at/under the threshold are untouched", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const agents = join(sb.ascon, "devnet-logs", "agents");
  mkdirSync(agents, { recursive: true });
  const f = join(agents, "at.jsonl");
  bigFile(f, 1_000_000); // < 1 MiB threshold
  await runLoop(sb, script, 2500, { LOG_ROTATE_MAX_MB: "1" });
  assert.ok(existsSync(f));
  assert.equal(statSync(f).size, 1_000_000);
  assert.equal(rotSiblings(f).length, 0);
});

test("watchdog log-rotate: empty files never rotate, even at threshold 0", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const agents = join(sb.ascon, "devnet-logs", "agents");
  mkdirSync(agents, { recursive: true });
  const empty = join(agents, "at.jsonl");
  writeFileSync(empty, "");
  const oneByte = join(sb.ascon, "executor-runner.jsonl");
  writeFileSync(oneByte, "x");
  await runLoop(sb, script, 2500, { LOG_ROTATE_MAX_MB: "0" });
  assert.ok(existsSync(empty), "an empty log holds nothing worth archiving");
  assert.equal(rotSiblings(empty).length, 0);
  assert.equal(
    rotSiblings(oneByte).length,
    1,
    "a non-empty file rotates at threshold 0",
  );
});

test("watchdog log-rotate: keeps only the newest LOG_ROTATE_KEEP generations", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const agents = join(sb.ascon, "devnet-logs", "agents");
  mkdirSync(agents, { recursive: true });
  const f = join(agents, "at.jsonl");
  bigFile(f, 1_500_000);
  // three old generations (older stamps sort before today's rotation)
  for (const s of ["20260101-0000", "20260102-0000", "20260103-0000"])
    bigFile(`${f}.rot-${s}`, 10);
  await runLoop(sb, script, 2500, {
    LOG_ROTATE_MAX_MB: "1",
    LOG_ROTATE_KEEP: "2",
  });
  const rots = rotSiblings(f);
  assert.equal(rots.length, 2, `kept: ${rots}`);
  assert.ok(rots.includes("at.jsonl.rot-20260103-0000"));
  assert.ok(rots.some((n) => n !== "at.jsonl.rot-20260103-0000"));
});

test("watchdog log-rotate: sweep-runner-wbtc logs are in the rotation lists", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  // The WBTC sweep lane's jsonl is a per-write decision log (mv'd away) and
  // its .out is a held-fd stream (truncated in place) — both must appear in
  // rotate_logs or the lane would hit the runtime's 64 MiB cap silently.
  const jsonl = join(sb.ascon, "sweep-runner-wbtc.jsonl");
  const out = join(sb.ascon, "sweep-runner-wbtc.out");
  bigFile(jsonl, 1_500_000);
  bigFile(out, 1_500_000);
  await runLoop(sb, script, 2500, { LOG_ROTATE_MAX_MB: "1" });
  assert.equal(existsSync(jsonl), false, "jsonl should have been mv'd away");
  const jsonlRots = rotSiblings(jsonl);
  assert.equal(jsonlRots.length, 1, `jsonl rotations: ${jsonlRots}`);
  assert.equal(
    statSync(join(sb.ascon, jsonlRots[0])).size,
    1_500_000,
    "jsonl archive must hold the rotated content",
  );
  const outRots = rotSiblings(out);
  assert.equal(outRots.length, 1, `out rotations: ${outRots}`);
  assert.ok(statSync(out).size < 1_500_000, "out not truncated in place");
});

test("watchdog log-rotate: executor-lp logs are in the rotation lists", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const jsonl = join(sb.ascon, "executor-lp.jsonl");
  const out = join(sb.ascon, "executor-lp.out");
  bigFile(jsonl, 1_500_000);
  bigFile(out, 1_500_000);
  await runLoop(sb, script, 2500, { LOG_ROTATE_MAX_MB: "1" });
  assert.equal(existsSync(jsonl), false, "jsonl should have been mv'd away");
  const jsonlRots = rotSiblings(jsonl);
  assert.equal(jsonlRots.length, 1, `jsonl rotations: ${jsonlRots}`);
  assert.equal(
    statSync(join(sb.ascon, jsonlRots[0])).size,
    1_500_000,
    "jsonl archive must hold the rotated content",
  );
  const outRots = rotSiblings(out);
  assert.equal(outRots.length, 1, `out rotations: ${outRots}`);
  assert.ok(statSync(out).size < 1_500_000, "out not truncated in place");
});

test("watchdog log-rotate: non-numeric LOG_ROTATE_MAX_MB falls back to 50", async () => {
  const { sb, script } = watchdogSandbox();
  writeFileSync(sb.runnerAlive, "1");
  sb.writeResp("resp.fallback", getBalance(OK_BAL));
  const agents = join(sb.ascon, "devnet-logs", "agents");
  mkdirSync(agents, { recursive: true });
  const f = join(agents, "at.jsonl");
  bigFile(f, 1_500_000); // over 1MB but far under the 50MB fallback
  await runLoop(sb, script, 2500, { LOG_ROTATE_MAX_MB: "junk" });
  assert.ok(existsSync(f), "garbage knob must not rotate at ~0 threshold");
  assert.equal(rotSiblings(f).length, 0);
});

// ==========================================================================
// run-executor2.sh — canonical executor env
// ==========================================================================

function executorSandbox() {
  const sb = makeSandbox();
  const script = join(sb.tmp, "run-executor2.sh");
  sb.copyScript("run-executor2.sh", script);
  sb.stubNpx();
  // flock stub: log argv, drop `-n <lockfile>`, exec the rest
  sb.stub("flock", `echo "flock $*" >>"$STUB_LOG"; shift 2; exec "$@"`);
  // env stub: log every K=V, then exec the wrapped command
  sb.stub(
    "env",
    `while [[ "$1" == *=* ]]; do echo "env $1" >>"$STUB_LOG"; shift; done; exec "$@"`,
  );
  return { sb, script };
}

test("run-executor2: launches under a non-blocking flock and forwards env", () => {
  const { sb, script } = executorSandbox();
  const r = run(sb, script);
  assert.equal(r.status, 0, r.stderr);
  const lines = sb.stubLines();
  const flock = lines.find((l) => l.startsWith("flock "));
  assert.ok(flock);
  assert.match(flock!, /flock -n .*executor-runner\.lock env /);
  const env = Object.fromEntries(
    lines
      .filter((l) => l.startsWith("env "))
      .map((l) => l.slice(4).split("=", 2) as [string, string]),
  );
  const want: Record<string, string> = {
    AGENT_PRIVATE_KEY: "sentinel-agent-key",
    ARB_FLASH_BAND: "0",
    RPC_URL: "http://127.0.0.1:8547",
    BAND_MAX_USDC: "4000",
    BAND_MIN_PROFIT_USD: "8",
    EDGE_ENABLED: "1",
    BACKRUN_ENABLED: "0",
    EDGE_LEG_USDC: "4000",
    EDGE_MIN_ALPHA_USD: "4",
    EDGE_MAX_BASE_USD: "48000",
    EDGE_SPIKE_BPS: "60",
    EDGE_SPIKE_SIZES: "6000,16000,32000,48000",
    EDGE_SPIKE_MAX_USDC: "48000",
    ARB_FEE_CAP_WEI: "500000000",
    EDGE_BUY_DRAWDOWN_BPS: "150",
    EDGE_BUY_RESUME_BPS: "60",
    EDGE_BUY_DRAWDOWN_SCALE: "0",
    MIN_ETH_WEI: "10000000000000000",
    MIN_ETH_REFUEL: "1",
    MIN_ETH_REFUEL_TARGET_WEI: "20000000000000000",
    REDEEM_ENABLED: "1",
    LST_ENABLED: "1",
    LST_CARRY_ENABLED: "1",
    LST_CARRY_MAX_SHARES_UNITS: "2",
    LST_CARRY_MIN_SPREAD_BPS: "10",
    LST_CARRY_MIN_NET_USD: "1",
    LST_CARRY_FEE_BID_WEI: "100000000",
    GMX_WATCH: "0",
    EUSD_SLOW_ENABLED: "1",
    SLEEVE_GUARD_ENABLED: "1",
    SLEEVE_GUARD_DRAWDOWN_BPS: "400",
    SLEEVE_GUARD_RESUME_BPS: "150",
    SWEEP_BASES: "WETH",
    SWEEP_PERSIST_K: "2",
    SWEEP_PERSIST_M: "2",
    SWEEP_SCALE_SIZES_USD: "1600,2400,2800,3200,4000",
    SWEEP_SCALE_ARM_BPS: "20",
    SWEEP_SCALE_MAX_USD: "4000",
    SWEEP_SCALE_MIN_EDGE_BPS: "18",
    SWEEP_SCALE_DRIFT_BPS_PER_KUSD: "3",
    SWEEP_SCALE_DRIFT_ADAPT: "1",
    ADAPT_SWEEP_CAP_LOW_USD: "800",
    ARB_DYNAMIC_FEE: "1",
    ARB_FEE_PROFIT_SHARE: "0.15",
    ARB_EVAL_RPC_TIMEOUT_MS: "2500",
    SWEEP_UNWIND_RETRY_BLOCKS: "6",
    ARB_POLL_MS: "400",
  };
  for (const [k, v] of Object.entries(want))
    assert.equal(env[k], v, `${k}: got ${env[k]}`);
  assert.match(env.ERIS_RPC_HEADERS ?? "", /X-ASCON-Key.*sentinel-rpc-key/);
  assert.equal(env.CF_ACCESS_CLIENT_ID, "sentinel-cf-id");
  assert.equal(env.CF_ACCESS_CLIENT_SECRET, "sentinel-cf-secret");
  assert.ok(
    lines.some((l) =>
      l.includes("npx tsx example/agents/band-taker/executor-runner.ts"),
    ),
    "runner not launched",
  );
});

test("run-executor2: script body keeps secrets behind $ASCON_* indirection", () => {
  const text = readFileSync(join(SCRIPTS_DIR, "run-executor2.sh"), "utf8");
  assert.match(text, /AGENT_PRIVATE_KEY="\$ASCON_AT_AGENT_PRIVATE_KEY"/);
  assert.match(text, /ERIS_RPC_HEADERS=.*\$ASCON_RPC_KEY/);
});

test("run-executor-flash: fast lane is flash-only and scored-wallet owned", () => {
  const text = readFileSync(join(SCRIPTS_DIR, "run-executor-flash.sh"), "utf8");
  assert.match(text, /executor-flash\.lock/);
  assert.match(text, /ARB_BASES=WETH,WBTC/);
  assert.match(text, /ARB_FLASH_BAND=1/);
  assert.match(text, /FLASH_FAST_PATH=1/);
  assert.match(text, /ARB_SKIP_OWNER_USDC_READ=1/);
  assert.match(text, /ARB_EVAL_RPC_TIMEOUT_MS=2500/);
  assert.match(text, /ARB_FEE_CAP_WEI=1000000000/);
  assert.match(
    text,
    /FLASH_BAND_SIZES_USD=12000,18000,21000,24000,30000,36000,42000(?=\s)/,
  );
  assert.match(text, /FLASH_SLIPPAGE_BPS=5(?![\d.])/);
  assert.match(text, /BAND_MAX_USDC=1/);
  assert.match(text, /BAND_MIN_PROFIT_USD=5(?![\d.])/);
  assert.match(text, /EDGE_ENABLED=0/);
  assert.match(text, /SWEEP_ENABLED=0/);
  assert.match(text, /SLEEVE_GUARD_ENABLED=0/);
  assert.match(text, /executor-flash\.jsonl/);
  assert.match(text, /ASCON_AT_AGENT_PRIVATE_KEY/);
  const runner = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "executor-runner.ts"),
    "utf8",
  );
  assert.match(
    runner,
    /skipOwnerUsdcRead[\s\S]{0,500}Promise\.resolve\(0n\)[\s\S]{0,500}functionName: "balanceOf"/,
    "the dedicated flash lane should not spend an RPC on unusable owner USDC",
  );
});

test("run-executor-wbtc: scaled sweep uses measured drift-limited rungs", () => {
  const text = readFileSync(join(SCRIPTS_DIR, "run-executor-wbtc.sh"), "utf8");
  // A 50bps arm can never fire under SWEEP_MODE_MAX_SPREAD_BPS=40; the
  // measured profitable band is 20-40bps, so the WBTC lane keeps the same
  // 20bps arm as the multi-base runner. Measured scaled-fill drift is
  // size-dependent, so a measured 3bps-per-$1k static coefficient keeps the largest
  // scaled rung inside the spread band below the atomic route while adaptive tightening can still
  // close it if exact round-trip drift worsens. Most competitor-visible spread
  // episodes last only one or two blocks, so WBTC probes K=2 persistence while
  // the multi-base runner now uses the same measured K=2 probe. Sub-20bps
  // unscaled WBTC entries were exactly the rescue-tail bucket, so only the
  // WBTC launcher tightens the base floor; WETH remains the control.
  // The same WBTC-only probe lets unscaled <=$1000 attempts accept one-block
  // flicker risk while every scaled rung still requires consecutive persistence.
  assert.match(text, /SWEEP_BASES=WBTC/);
  assert.match(text, /SWEEP_PERSIST_K=2/);
  assert.match(text, /SWEEP_PERSIST_M=2/);
  assert.match(text, /SWEEP_SMALL_PERSIST_BYPASS_USD=1000/);
  assert.match(text, /SWEEP_BASE_MIN_EDGE_BPS=20/);
  assert.match(text, /SWEEP_SCALE_SIZES_USD=1600,2400,2800,3200,4000/);
  assert.match(text, /SWEEP_SCALE_ARM_BPS=20/);
  assert.match(text, /SWEEP_SCALE_MAX_USD=4000/);
  assert.match(text, /BAND_MAX_USDC=4000/);
  assert.match(text, /SWEEP_SCALE_MIN_EDGE_BPS=18/);
  assert.match(text, /SWEEP_SCALE_DRIFT_BPS_PER_KUSD=3/);
  assert.match(text, /ADAPT_SWEEP_CAP_LOW_USD=800/);
  assert.match(text, /ARB_EVAL_RPC_TIMEOUT_MS=2500/);
  assert.match(text, /SWEEP_UNWIND_RETRY_BLOCKS=6/);
  assert.match(text, /ARB_FLASH_BAND=0/);
});

test("long-running lane launchers use the local coordinating RPC proxy", () => {
  const files = [
    "run-executor2.sh",
    "run-executor-wbtc.sh",
    "run-executor-lst.sh",
    "run-executor-lp.sh",
    "run-executor-lp-convert.sh",
    "run-executor-momentum.sh",
    "run-executor-beta.sh",
    "run-executor-flash.sh",
    "run-liq-watch.sh",
    "run-trove-watch.sh",
    "run-sweep-executor.sh",
    "run-sweep-executor-wbtc.sh",
  ];
  for (const file of files) {
    const text = readFileSync(join(SCRIPTS_DIR, file), "utf8");
    assert.ok(
      text.includes('RPC_URL="${RPC_URL:-http://127.0.0.1:8547}"'),
      `${file}: lane RPC is not coordinated through the local proxy`,
    );
  }
  const at = readFileSync(join(SCRIPTS_DIR, "run-at.sh"), "utf8");
  assert.ok(
    at.includes('ERIS_RPC_URL="${ERIS_RPC_URL:-http://127.0.0.1:8547}"'),
    "run-at.sh: bot RPC is not coordinated through the local proxy",
  );
});

test("scaled sweep launchers keep BAND_MAX_USDC above the largest rung", () => {
  for (const file of ["run-executor2.sh", "run-executor-wbtc.sh"]) {
    const text = readFileSync(join(SCRIPTS_DIR, file), "utf8");
    const ladder = text.match(/SWEEP_SCALE_SIZES_USD=([0-9,]+)/)?.[1];
    const cap = text.match(/BAND_MAX_USDC=([0-9]+)/)?.[1];
    assert.ok(ladder, `${file}: scaled ladder missing`);
    assert.ok(cap, `${file}: BAND_MAX_USDC missing`);
    const largest = Math.max(...ladder!.split(",").map(Number));
    assert.ok(
      Number(cap) >= largest,
      `${file}: BAND_MAX_USDC=${cap} silently disables the ${largest} rung`,
    );
  }
});

// ==========================================================================
// run-executor-lst.sh — LST-only third executor-runner lane
// ==========================================================================

function lstExecutorSandbox() {
  const sb = makeSandbox();
  const script = join(sb.tmp, "run-executor-lst.sh");
  sb.copyScript("run-executor-lst.sh", script);
  sb.stubNpx();
  sb.stub("flock", `echo "flock $*" >>"$STUB_LOG"; shift 2; exec "$@"`);
  sb.stub(
    "env",
    `while [[ "$1" == *=* ]]; do echo "env $1" >>"$STUB_LOG"; shift; done; exec "$@"`,
  );
  return { sb, script };
}

test("run-executor-lst: own key/executor/lock/logs, LST legs only", () => {
  const { sb, script } = lstExecutorSandbox();
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "sentinel-lst-key",
    LST_EXECUTOR_ADDRESS: "0x0000000000000000000000000000000000000003",
  });
  assert.equal(r.status, 0, r.stderr);
  const lines = sb.stubLines();
  const flock = lines.find((l) => l.startsWith("flock "));
  assert.ok(flock);
  // Disjoint lock from the other two executor-runner lanes.
  assert.match(flock!, /flock -n .*executor-lst\.lock env /);
  const env = Object.fromEntries(
    lines
      .filter((l) => l.startsWith("env "))
      .map((l) => l.slice(4).split("=", 2) as [string, string]),
  );
  const want: Record<string, string> = {
    AGENT_PRIVATE_KEY: "sentinel-lst-key",
    ARB_EXECUTOR_ADDRESS: "0x0000000000000000000000000000000000000003",
    ARB_BASES: "WETH",
    // Pair scan disabled by zeroing the tradeable principal cap (there is
    // no dedicated pair-scan off knob).
    BAND_MAX_USDC: "0",
    EDGE_ENABLED: "0",
    SWEEP_ENABLED: "0",
    ARB_THIN_BAND: "0",
    ARB_FLASH_BAND: "0",
    REDEEM_ENABLED: "0",
    EUSD_SLOW_ENABLED: "0",
    GMX_WATCH: "0",
    SLEEVE_GUARD_ENABLED: "0",
    ADAPT_ENABLED: "0",
    // The LST set is what stays live.
    LST_ENABLED: "1",
    LST_MAX_UNITS: "1",
    LST_ARB_ENABLED: "1",
    LST_ARB_SIZES_WETH: "0.1,0.25,0.5,1",
    LST_ARB_MAX_WETH: "1",
    LST_ARB_MIN_EDGE_BPS: "200",
    LST_ARB_MIN_NET_USD: "1",
    LST_ARB_MINT_DRIFT_PPM: "10",
    LST_CARRY_ENABLED: "1",
    LST_CARRY_MAX_SHARES_UNITS: "1",
    LST_CARRY_MAX_WETH: "0.5",
    LST_CARRY_MIN_SPREAD_BPS: "10",
    LST_CARRY_MIN_NET_USD: "1",
    LST_CARRY_FEE_BID_WEI: "100000000",
    LST_EXIT_ENABLED: "1",
    RECONCILE_ENABLED: "1",
    ARB_FEE_CAP_WEI: "500000000",
    MIN_ETH_WEI: "10000000000000000",
    MIN_ETH_REFUEL: "1",
    MIN_ETH_REFUEL_TARGET_WEI: "20000000000000000",
    ARB_POLL_MS: "400",
  };
  for (const [k, v] of Object.entries(want))
    assert.equal(env[k], v, `${k}: got ${env[k]}`);
  assert.match(env.ARB_LOG_PATH ?? "", /executor-lst\.jsonl$/);
  assert.match(env.ERIS_RPC_HEADERS ?? "", /X-ASCON-Key.*sentinel-rpc-key/);
  assert.equal(env.CF_ACCESS_CLIENT_ID, "sentinel-cf-id");
  assert.equal(env.CF_ACCESS_CLIENT_SECRET, "sentinel-cf-secret");
  assert.ok(
    lines.some((l) =>
      l.includes("npx tsx example/agents/band-taker/executor-runner.ts"),
    ),
    "runner not launched",
  );
});

test("run-executor-lst: executor address comes only from the env (no committed address)", () => {
  const text = readFileSync(join(SCRIPTS_DIR, "run-executor-lst.sh"), "utf8");
  // Like the WBTC lane, the contract rotates between segments — the launcher
  // must require LST_EXECUTOR_ADDRESS at runtime instead of pinning one.
  assert.match(text, /ARB_EXECUTOR_ADDRESS="\$\{LST_EXECUTOR_ADDRESS:\?/);
});

test("run-executor-lst: lock and log names are disjoint from the other executor lanes", () => {
  const text = readFileSync(join(SCRIPTS_DIR, "run-executor-lst.sh"), "utf8");
  // The single `exec flock -n` line carries the lane's own lock — never the
  // multi-base or WBTC lanes' locks.
  const execLine = text.split("\n").find((l) => l.startsWith("exec flock"))!;
  assert.match(execLine, /flock -n \S*executor-lst\.lock env/);
  assert.doesNotMatch(execLine, /executor-runner\.lock|executor-wbtc\.lock/);
  assert.match(text, /ARB_LOG_PATH=\S*executor-lst\.jsonl/);
  assert.match(text, /executor-runner\.ts >>\S*executor-lst\.out/);
});

test("run-executor-lst: script body keeps secrets behind $ASCON_* indirection", () => {
  const text = readFileSync(join(SCRIPTS_DIR, "run-executor-lst.sh"), "utf8");
  assert.match(text, /AGENT_PRIVATE_KEY="\$ASCON_LST_AGENT_PRIVATE_KEY"/);
  assert.match(text, /ERIS_RPC_HEADERS=.*\$ASCON_RPC_KEY/);
});

test("run-executor-lst: missing LST_EXECUTOR_ADDRESS fails fast", () => {
  const { sb, script } = lstExecutorSandbox();
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "sentinel-lst-key",
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /LST_EXECUTOR_ADDRESS.*deploy/);
});

// ==========================================================================
// run-executor-lp.sh — LP/maker lane launcher
// ==========================================================================

function lpExecutorSandbox() {
  const sb = makeSandbox();
  const script = join(sb.tmp, "run-executor-lp.sh");
  sb.copyScript("run-executor-lp.sh", script);
  sb.stubNpx();
  sb.stub("flock", `echo "flock $*" >>"$STUB_LOG"; shift 2; exec "$@"`);
  sb.stub(
    "env",
    `while [[ "$1" == *=* ]]; do echo "env $1" >>"$STUB_LOG"; shift; done; exec "$@"`,
  );
  return { sb, script };
}

test("run-executor-lp: launches under a non-blocking flock and forwards env", () => {
  const { sb, script } = lpExecutorSandbox();
  const r = run(sb, script, {
    ASCON_LP_AGENT_PRIVATE_KEY: "sentinel-lp-key",
    LP_LANE_ENABLED: "1",
    LP_REBALANCE_ON_START: "1",
    LP_FEE_RECIPIENT: "0x1111111111111111111111111111111111111111",
  });
  assert.equal(r.status, 0, r.stderr);
  const lines = sb.stubLines();
  const flock = lines.find((l) => l.startsWith("flock "));
  assert.ok(flock);
  assert.match(flock!, /flock -n .*executor-lp\.lock env /);
  const env = Object.fromEntries(
    lines
      .filter((l) => l.startsWith("env "))
      .map((l) => l.slice(4).split("=", 2) as [string, string]),
  );
  const want: Record<string, string> = {
    AGENT_PRIVATE_KEY: "sentinel-lp-key",
    LP_LANE_ENABLED: "1",
    LP_BUDGET_BPS: "10000",
    LP_MAX_NOTIONAL_WETH: "261.36",
    LP_MAX_NOTIONAL_USDC: "1161600",
    LP_HALF_WIDTH_SPACING: "10",
    LP_EDGE_BUFFER_SPACING: "3",
    LP_REBALANCE_ON_START: "1",
    LP_COLLECT_MIN_USD: "1000",
    LP_POLL_MS: "5000",
    LP_FEE_RECIPIENT: "0x1111111111111111111111111111111111111111",
    LP_MOVE_TO_SCORED_OWNER: "1",
  };
  for (const [k, v] of Object.entries(want))
    assert.equal(env[k], v, `${k}: got ${env[k]}`);
  assert.match(env.LP_LOG_PATH ?? "", /\.ascon\/executor-lp\.jsonl$/);
  assert.match(env.ERIS_RPC_HEADERS ?? "", /X-ASCON-Key.*sentinel-rpc-key/);
  assert.ok(
    lines.some((l) =>
      l.includes("npx tsx example/agents/band-taker/lp-lane.ts"),
    ),
    "lp-lane not launched",
  );

  writeFileSync(sb.stubLog, "");
  const disabled = run(sb, script, {
    ASCON_LP_AGENT_PRIVATE_KEY: "sentinel-lp-key",
    LP_MOVE_TO_SCORED_OWNER: "0",
  });
  assert.equal(disabled.status, 0, disabled.stderr);
  const disabledEnv = Object.fromEntries(
    sb
      .stubLines()
      .filter((l) => l.startsWith("env "))
      .map((l) => l.slice(4).split("=", 2) as [string, string]),
  );
  assert.equal(disabledEnv.LP_MOVE_TO_SCORED_OWNER, "0");
});

test("run-executor-lp: falls back to the shared key when no dedicated key is set", () => {
  const { sb, script } = lpExecutorSandbox();
  const r = run(sb, script, {});
  assert.equal(r.status, 0, r.stderr);
  const env = Object.fromEntries(
    sb
      .stubLines()
      .filter((l) => l.startsWith("env "))
      .map((l) => l.slice(4).split("=", 2) as [string, string]),
  );
  assert.equal(env.AGENT_PRIVATE_KEY, "sentinel-agent-key");
});

test("run-executor-lp: lock and log names are disjoint from the other executor lanes", () => {
  const text = readFileSync(join(SCRIPTS_DIR, "run-executor-lp.sh"), "utf8");
  const execLine = text.split("\n").find((l) => l.startsWith("exec flock"))!;
  assert.match(execLine, /flock -n \S*executor-lp\.lock env/);
  assert.doesNotMatch(execLine, /executor-runner\.lock|executor-wbtc\.lock|executor-lst\.lock/);
  assert.match(text, /LP_HALF_WIDTH_SPACING=10(?!\d)/);
  assert.match(text, /LP_EDGE_BUFFER_SPACING=3(?!\d)/);
  assert.match(text, /LP_LOG_PATH=\S*executor-lp\.jsonl/);
  assert.match(text, /lp-lane\.ts >>\S*executor-lp\.out/);
});

test("run-executor-lp: script body keeps secrets behind $ASCON_* indirection", () => {
  const text = readFileSync(join(SCRIPTS_DIR, "run-executor-lp.sh"), "utf8");
  // Dedicated LP key preferred; the shared AT key only as a documented
  // fallback so the lane launches on devnet before provisioning.
  assert.match(
    text,
    /AGENT_PRIVATE_KEY="\$\{ASCON_LP_AGENT_PRIVATE_KEY:-\$ASCON_AT_AGENT_PRIVATE_KEY\}"/,
  );
  assert.match(text, /ERIS_RPC_HEADERS=.*\$ASCON_RPC_KEY/);
});

test("run-executor-lp: the lane stays opt-in by default", () => {
  const text = readFileSync(join(SCRIPTS_DIR, "run-executor-lp.sh"), "utf8");
  assert.match(text, /LP_LANE_ENABLED="\$\{LP_LANE_ENABLED:-0\}"/);
});

test("run-executor-lp-convert: disjoint lock/log and opt-in by default", () => {
  const text = readFileSync(join(SCRIPTS_DIR, "run-executor-lp-convert.sh"), "utf8");
  const execLine = text.split("\n").find((l) => l.startsWith("exec flock"))!;
  assert.match(execLine, /flock -n \S*executor-lp-convert\.lock env/);
  assert.doesNotMatch(execLine, /executor-lp\.lock/);
  assert.match(text, /LP_INVENTORY_CONVERT_ENABLED="\$\{LP_INVENTORY_CONVERT_ENABLED:-0\}"/);
  assert.match(text, /LP_CONVERT_CLIP_USDC="\$\{LP_CONVERT_CLIP_USDC:-25000\}"/);
  assert.match(text, /LP_CONVERT_MIN_CLIP_USDC="\$\{LP_CONVERT_MIN_CLIP_USDC:-2500\}"/);
  assert.match(text, /LP_CONVERT_RPC_TIMEOUT_MS="\$\{LP_CONVERT_RPC_TIMEOUT_MS:-10000\}"/);
  assert.match(text, /LP_CONVERT_POLL_MS="\$\{LP_CONVERT_POLL_MS:-10000\}"/);
  assert.match(text, /LP_CONVERT_IDLE_POLL_MS="\$\{LP_CONVERT_IDLE_POLL_MS:-30000\}"/);
  assert.match(text, /LP_CONVERT_PAUSE_FILE="\$\{LP_CONVERT_PAUSE_FILE:-\/home\/ubuntu\/\.ascon\/lp-convert\.pause\}"/);
  assert.match(text, /LP_CONVERT_MAX_SLIPPAGE_BPS="\$\{LP_CONVERT_MAX_SLIPPAGE_BPS:-125\}"/);
  assert.match(text, /LP_CONVERT_EXECUTOR_ADDRESS="\$\{LP_CONVERT_EXECUTOR_ADDRESS:-\}"/);
  assert.match(text, /ASCON_LP_AGENT_PRIVATE_KEY:\?/);
  assert.doesNotMatch(text, /ASCON_LP_AGENT_PRIVATE_KEY:-\$\{ASCON_AT_AGENT_PRIVATE_KEY/);
  assert.match(text, /lp-inventory-convert\.ts >>\S*executor-lp-convert\.out/);
  assert.match(text, /either direction/);

  const src = readFileSync(
    join(SCRIPTS_DIR, "../../lp-inventory-convert.ts"),
    "utf8",
  );
  assert.match(src, /"weth-to-usdc"/);
  assert.match(src, /usdcToWeth \? token0 : token1/);
  assert.match(src, /usdcToWeth \? token1 : token0/);
});

test("watchdog: LP inventory converter is behind its own opt-in gate", () => {
  const text = readFileSync(join(SCRIPTS_DIR, "watchdog-executor.sh"), "utf8");
  assert.match(text, /EXEC_LP_CONVERT_OPS:-0/);
  assert.match(text, /executor-lp-convert\.lock/);
  assert.match(text, /run-executor-lp-convert\.sh/);
});

test("lp scored-capital: manager top-up and cron sweep keep only the LP dust float", () => {
  const manager = readFileSync(join(SCRIPTS_DIR, "lane-float-manager.sh"), "utf8");
  const sweep = readFileSync(join(SCRIPTS_DIR, "sweep-lanes-to-at.sh"), "utf8");
  for (const text of [manager, sweep]) {
    assert.match(text, /LP_USDC_FLOAT_DEFAULT=400000000/);
    assert.match(text, /LP_WETH_FLOAT_DEFAULT=100000000000000000/);
    assert.match(text, /FLOAT_USDC_LP/);
    assert.match(text, /FLOAT_WETH_LP/);
  }
  assert.match(manager, /\[ "\$name" = LP \] && udefault=\$LP_USDC_BASE/);
  assert.match(manager, /\[ "\$name" = LP \] && wdefault=\$LP_WETH_BASE/);
  assert.match(sweep, /LP\).*ufloat=\$\{FLOAT_USDC_LP:-\$LP_USDC_BASE\}/);
  assert.match(sweep, /wfloat=\$\{FLOAT_WETH_LP:-\$LP_WETH_BASE\}/);
});

// ==========================================================================
// run-liq-watch.sh — liquidation watcher env + kill switch
// ==========================================================================

function liqWatchSandbox() {
  const sb = makeSandbox();
  const script = join(sb.tmp, "run-liq-watch.sh");
  sb.copyScript("run-liq-watch.sh", script);
  sb.stubNpx();
  sb.stub("flock", `echo "flock $*" >>"$STUB_LOG"; shift 2; exec "$@"`);
  sb.stub(
    "env",
    `while [[ "$1" == *=* ]]; do echo "env $1" >>"$STUB_LOG"; shift; done; exec "$@"`,
  );
  return { sb, script };
}

test("run-liq-watch: launches under a non-blocking flock and forwards env", () => {
  const { sb, script } = liqWatchSandbox();
  const r = run(sb, script);
  assert.equal(r.status, 0, r.stderr);
  const lines = sb.stubLines();
  const flock = lines.find((l) => l.startsWith("flock "));
  assert.ok(flock);
  assert.match(flock!, /flock -n .*liq-watch\.lock env /);
  const env = Object.fromEntries(
    lines
      .filter((l) => l.startsWith("env "))
      .map((l) => l.slice(4).split("=", 2) as [string, string]),
  );
  const want: Record<string, string> = {
    AGENT_PRIVATE_KEY: "sentinel-agent-key",
    LIQ_WATCH_ENABLED: "1",
    LIQ_POLL_MS: "500",
    LIQ_MIN_COVER_USDC: "100",
    LIQ_WARN_HF: "1.1",
    LIQ_FEE_CAP_WEI: "5000000000",
    LIQ_PRIORITY_BID_WEI: "5000000000",
    LIQ_APPROVE_USDC: "100000",
  };
  for (const [k, v] of Object.entries(want))
    assert.equal(env[k], v, `${k}: got ${env[k]}`);
  // copyScript rewrote the deployment root — only the filename stays stable.
  assert.match(env.LIQ_LOG_PATH ?? "", /liq-watch\.jsonl$/);
  assert.match(env.ERIS_RPC_HEADERS ?? "", /X-ASCON-Key.*sentinel-rpc-key/);
  assert.equal(env.CF_ACCESS_CLIENT_ID, "sentinel-cf-id");
  assert.equal(env.CF_ACCESS_CLIENT_SECRET, "sentinel-cf-secret");
  assert.ok(
    lines.some((l) =>
      l.includes("npx tsx example/agents/band-taker/liquidation-watch.ts"),
    ),
    "watcher not launched",
  );
});

test("run-liq-watch: exported LIQ_WATCH_ENABLED=0 survives as the kill switch", () => {
  const text = readFileSync(join(SCRIPTS_DIR, "run-liq-watch.sh"), "utf8");
  // An ops-exported LIQ_WATCH_ENABLED=0 must reach the watcher — a hard-coded
  // =1 in the env line would silently override the kill switch.
  assert.match(text, /LIQ_WATCH_ENABLED="?\$\{LIQ_WATCH_ENABLED:-1\}"?/);
});

test("run-liq-watch: exported LIQ_WATCH_ENABLED=0 actually reaches the child env", () => {
  const { sb, script } = liqWatchSandbox();
  const r = run(sb, script, { LIQ_WATCH_ENABLED: "0" });
  assert.equal(r.status, 0, r.stderr);
  const lines = sb.stubLines();
  assert.ok(
    lines.some((l) => l === "env LIQ_WATCH_ENABLED=0"),
    `kill switch not forwarded:\n${lines.join("\n")}`,
  );
});

// ==========================================================================
// run-trove-watch.sh — trove watcher env + kill switch
// ==========================================================================

function troveWatchSandbox() {
  const sb = makeSandbox();
  const script = join(sb.tmp, "run-trove-watch.sh");
  sb.copyScript("run-trove-watch.sh", script);
  sb.stubNpx();
  sb.stub("flock", `echo "flock $*" >>"$STUB_LOG"; shift 2; exec "$@"`);
  sb.stub(
    "env",
    `while [[ "$1" == *=* ]]; do echo "env $1" >>"$STUB_LOG"; shift; done; exec "$@"`,
  );
  return { sb, script };
}

test("run-trove-watch: launches under a non-blocking flock and forwards env", () => {
  const { sb, script } = troveWatchSandbox();
  const r = run(sb, script);
  assert.equal(r.status, 0, r.stderr);
  const lines = sb.stubLines();
  const flock = lines.find((l) => l.startsWith("flock "));
  assert.ok(flock);
  assert.match(flock!, /flock -n .*trove-watch\.lock env /);
  const env = Object.fromEntries(
    lines
      .filter((l) => l.startsWith("env "))
      .map((l) => l.slice(4).split("=", 2) as [string, string]),
  );
  const want: Record<string, string> = {
    AGENT_PRIVATE_KEY: "sentinel-agent-key",
    TROVE_WATCH_ENABLED: "1",
    TROVE_TARGETS: "auto",
    TROVE_POLL_MS: "500",
    TROVE_MAX_TARGETS: "50",
    TROVE_MAX_LIQ: "8",
    TROVE_WARN_ICR: "1.3",
    TROVE_FEE_CAP_WEI: "5000000000",
    TROVE_PRIORITY_BID_WEI: "5000000000",
  };
  for (const [k, v] of Object.entries(want))
    assert.equal(env[k], v, `${k}: got ${env[k]}`);
  // copyScript rewrote the deployment root — only the filename stays stable.
  assert.match(env.TROVE_LOG_PATH ?? "", /trove-watch\.jsonl$/);
  assert.match(env.ERIS_RPC_HEADERS ?? "", /X-ASCON-Key.*sentinel-rpc-key/);
  assert.equal(env.CF_ACCESS_CLIENT_ID, "sentinel-cf-id");
  assert.equal(env.CF_ACCESS_CLIENT_SECRET, "sentinel-cf-secret");
  assert.ok(
    lines.some((l) =>
      l.includes("npx tsx example/agents/band-taker/trove-watch.ts"),
    ),
    "watcher not launched",
  );
});

test("run-trove-watch: exported TROVE_WATCH_ENABLED=0 survives as the kill switch", () => {
  const text = readFileSync(join(SCRIPTS_DIR, "run-trove-watch.sh"), "utf8");
  assert.match(text, /TROVE_WATCH_ENABLED="?\$\{TROVE_WATCH_ENABLED:-1\}"?/);
});

test("run-trove-watch: exported TROVE_WATCH_ENABLED=0 actually reaches the child env", () => {
  const { sb, script } = troveWatchSandbox();
  const r = run(sb, script, { TROVE_WATCH_ENABLED: "0" });
  assert.equal(r.status, 0, r.stderr);
  const lines = sb.stubLines();
  assert.ok(
    lines.some((l) => l === "env TROVE_WATCH_ENABLED=0"),
    `kill switch not forwarded:\n${lines.join("\n")}`,
  );
});

// ==========================================================================
// run-sweep-executor{,-wbtc}.sh — always-on sweep lanes split by base
// ==========================================================================

function sweepSandbox(name: string) {
  const sb = makeSandbox();
  const script = join(sb.tmp, name);
  sb.copyScript(name, script);
  sb.stubNpx();
  sb.stub("flock", `echo "flock $*" >>"$STUB_LOG"; shift 2; exec "$@"`);
  sb.stub(
    "env",
    `while [[ "$1" == *=* ]]; do echo "env $1" >>"$STUB_LOG"; shift; done; exec "$@"`,
  );
  return { sb, script };
}

test("run-sweep-executor: WETH-pinned lane under its own flock", () => {
  const { sb, script } = sweepSandbox("run-sweep-executor.sh");
  const r = run(sb, script, {
    ASCON_SWEEP_AGENT_PRIVATE_KEY: "sentinel-sweep-key",
    SWEEP_EXECUTOR_ADDRESS: "0x0000000000000000000000000000000000000001",
  });
  assert.equal(r.status, 0, r.stderr);
  const lines = sb.stubLines();
  const flock = lines.find((l) => l.startsWith("flock "));
  assert.ok(flock);
  assert.match(flock!, /flock -n .*sweep-runner\.lock env /);
  const env = Object.fromEntries(
    lines
      .filter((l) => l.startsWith("env "))
      .map((l) => l.slice(4).split("=", 2) as [string, string]),
  );
  const want: Record<string, string> = {
    AGENT_PRIVATE_KEY: "sentinel-sweep-key",
    SWEEP_EXECUTOR_ADDRESS: "0x0000000000000000000000000000000000000001",
    SWEEP_BASES: "WETH",
    SWEEP_MAX_USDC: "3200",
    SWEEP_MIN_NET_USD: "5",
    SWEEP_SLIPPAGE_BPS: "300",
    SWEEP_MAX_CANDIDATES: "6",
    SWEEP_FEE_CAP_WEI: "500000000",
    SWEEP_PRIORITY_BID_WEI: "300000000",
    SWEEP_APPROVAL_ROUNDS: "10",
    SWEEP_POLL_MS: "150",
    CF_ACCESS_CLIENT_ID: "sentinel-cf-id",
    CF_ACCESS_CLIENT_SECRET: "sentinel-cf-secret",
  };
  for (const [k, v] of Object.entries(want))
    assert.equal(env[k], v, `${k}: got ${env[k]}`);
  assert.match(env.SWEEP_LOG_PATH ?? "", /sweep-runner\.jsonl$/);
  assert.match(env.ERIS_RPC_HEADERS ?? "", /X-ASCON-Key.*sentinel-rpc-key/);
  assert.ok(
    lines.some((l) =>
      l.includes("npx tsx example/agents/band-taker/sweep-runner.ts"),
    ),
    "sweep-runner not launched",
  );
});

test("run-sweep-executor: missing SWEEP_EXECUTOR_ADDRESS fails fast", () => {
  const { sb, script } = sweepSandbox("run-sweep-executor.sh");
  const r = run(sb, script, {
    ASCON_SWEEP_AGENT_PRIVATE_KEY: "sentinel-sweep-key",
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /SWEEP_EXECUTOR_ADDRESS.*deploy/);
  // Nothing launched: the runner must never start without its executor.
  assert.equal(
    sb.stubLines().filter((l) => l.includes("sweep-runner.ts")).length,
    0,
  );
});

test("run-sweep-executor: sweep key stays behind $ASCON_* indirection", () => {
  const text = readFileSync(
    join(SCRIPTS_DIR, "run-sweep-executor.sh"),
    "utf8",
  );
  assert.match(text, /AGENT_PRIVATE_KEY="\$ASCON_SWEEP_AGENT_PRIVATE_KEY"/);
  assert.match(text, /ERIS_RPC_HEADERS=.*\$ASCON_RPC_KEY/);
});

test("run-sweep-executor-wbtc: WBTC lane uses its own key, executor, lock and logs", () => {
  const { sb, script } = sweepSandbox("run-sweep-executor-wbtc.sh");
  const r = run(sb, script, {
    ASCON_WBTC_SWEEP_AGENT_PRIVATE_KEY: "sentinel-wbtc-sweep-key",
    SWEEP_WBTC_EXECUTOR_ADDRESS: "0x0000000000000000000000000000000000000002",
  });
  assert.equal(r.status, 0, r.stderr);
  const lines = sb.stubLines();
  const flock = lines.find((l) => l.startsWith("flock "));
  assert.ok(flock);
  // Disjoint lock from the WETH sweep lane — the two instances coexist.
  assert.match(flock!, /flock -n .*sweep-runner-wbtc\.lock env /);
  const env = Object.fromEntries(
    lines
      .filter((l) => l.startsWith("env "))
      .map((l) => l.slice(4).split("=", 2) as [string, string]),
  );
  const want: Record<string, string> = {
    // The dedicated WBTC sweeper EOA — never the WETH sweep key or the shared key.
    AGENT_PRIVATE_KEY: "sentinel-wbtc-sweep-key",
    // Own SweepExecutor instance via its own env var name.
    SWEEP_EXECUTOR_ADDRESS: "0x0000000000000000000000000000000000000002",
    SWEEP_BASES: "WBTC",
    SWEEP_MAX_USDC: "3200",
    SWEEP_MIN_NET_USD: "5",
    SWEEP_SLIPPAGE_BPS: "300",
    SWEEP_MAX_CANDIDATES: "6",
    SWEEP_FEE_CAP_WEI: "500000000",
    SWEEP_PRIORITY_BID_WEI: "300000000",
    SWEEP_APPROVAL_ROUNDS: "10",
    SWEEP_POLL_MS: "150",
    CF_ACCESS_CLIENT_ID: "sentinel-cf-id",
    CF_ACCESS_CLIENT_SECRET: "sentinel-cf-secret",
  };
  for (const [k, v] of Object.entries(want))
    assert.equal(env[k], v, `${k}: got ${env[k]}`);
  assert.match(env.SWEEP_LOG_PATH ?? "", /sweep-runner-wbtc\.jsonl$/);
  assert.match(env.ERIS_RPC_HEADERS ?? "", /X-ASCON-Key.*sentinel-rpc-key/);
  assert.ok(
    lines.some((l) =>
      l.includes("npx tsx example/agents/band-taker/sweep-runner.ts"),
    ),
    "sweep-runner not launched",
  );
});

test("run-sweep-executor-wbtc: script body keeps secrets behind $ASCON_* indirection", () => {
  const text = readFileSync(
    join(SCRIPTS_DIR, "run-sweep-executor-wbtc.sh"),
    "utf8",
  );
  assert.match(text, /AGENT_PRIVATE_KEY="\$ASCON_WBTC_SWEEP_AGENT_PRIVATE_KEY"/);
  assert.match(text, /ERIS_RPC_HEADERS=.*\$ASCON_RPC_KEY/);
});

test("run-sweep-executor-wbtc: missing SWEEP_WBTC_EXECUTOR_ADDRESS fails fast", () => {
  const { sb, script } = sweepSandbox("run-sweep-executor-wbtc.sh");
  const r = run(sb, script, {
    ASCON_WBTC_SWEEP_AGENT_PRIVATE_KEY: "sentinel-wbtc-sweep-key",
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /SWEEP_WBTC_EXECUTOR_ADDRESS.*deploy/);
  assert.equal(
    sb.stubLines().filter((l) => l.includes("sweep-runner.ts")).length,
    0,
  );
});

test("run-sweep-executor-wbtc: the WETH lane's executor var does not satisfy it", () => {
  const { sb, script } = sweepSandbox("run-sweep-executor-wbtc.sh");
  // Env-name isolation: setting only SWEEP_EXECUTOR_ADDRESS (the WETH lane's
  // var) must still fail fast — the WBTC lane reads SWEEP_WBTC_EXECUTOR_ADDRESS
  // so the two instances can never silently share one contract.
  const r = run(sb, script, {
    ASCON_WBTC_SWEEP_AGENT_PRIVATE_KEY: "sentinel-wbtc-sweep-key",
    SWEEP_EXECUTOR_ADDRESS: "0x0000000000000000000000000000000000000001",
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /SWEEP_WBTC_EXECUTOR_ADDRESS.*deploy/);
});

test("run-sweep-executor-wbtc: stdout redirects to the lane's own .out file", () => {
  const text = readFileSync(
    join(SCRIPTS_DIR, "run-sweep-executor-wbtc.sh"),
    "utf8",
  );
  // The held-fd stream must land in sweep-runner-wbtc.out — a copy of the
  // WETH script that kept `sweep-runner.out` would collide two writers on
  // one file (and only one would get rotated correctly).
  assert.match(text, />>.*sweep-runner-wbtc\.out/);
  assert.match(text, /SWEEP_LOG_PATH=.*sweep-runner-wbtc\.jsonl/);
});

// ==========================================================================
// run-at.sh — bot env + required-secret guard
// ==========================================================================

function runAtSandbox() {
  const sb = makeSandbox();
  const script = join(sb.tmp, "run-at.sh");
  sb.copyScript("run-at.sh", script);
  sb.stub(
    "env",
    `while [[ "$1" == *=* ]]; do echo "env $1" >>"$STUB_LOG"; shift; done; exec "$@"`,
  );
  sb.stub("node", `echo "node $*" >>"$STUB_LOG"`);
  return { sb, script };
}

test("run-at: forwards band-taker env incl. BAND_FEE_CAP_GWEI and FROZEN", () => {
  const { sb, script } = runAtSandbox();
  const r = run(sb, script);
  assert.equal(r.status, 0, r.stderr);
  const env = Object.fromEntries(
    sb
      .stubLines()
      .filter((l) => l.startsWith("env "))
      .map((l) => l.slice(4).split("=", 2) as [string, string]),
  );
  const want: Record<string, string> = {
    ERIS_AGENT_ID: "at",
    ERIS_AGENT_DIR: "example/agents/band-taker",
    ERIS_CONFIG: "config/practice.yaml",
    ERIS_AGENT_FROZEN: "1",
    ERIS_AGENT_PRIVATE_KEY: "sentinel-agent-key",
    BAND_MAX_USDC: "3000",
    BAND_MIN_BPS: "100",
    BAND_FEE_CAP_GWEI: "0.5",
    // +100bps sell floor: probe must clear fair+1% so the 75bps slippage
    // window plus probe-vs-size impact cannot land a fill below fair.
    BAND_SELL_MIN_FAIR_BPS: "100",
    // In-flight coordination knobs (in-flight reservations + failure mute).
    BAND_SELL_FILL_BPS: "9300",
    BAND_PENDING_BLOCKS: "3",
    BAND_FAIL_TRIP: "3",
    BAND_FAIL_MUTE_BLOCKS: "60",
    CF_ACCESS_CLIENT_ID: "sentinel-cf-id",
    CF_ACCESS_CLIENT_SECRET: "sentinel-cf-secret",
  };
  for (const [k, v] of Object.entries(want))
    assert.equal(env[k], v, `${k}: got ${env[k]}`);
  assert.match(env.ERIS_MANIFEST ?? "", /\.ascon\/manifest\.json$/);
  assert.match(env.ERIS_RUN_DIR ?? "", /\.ascon\/devnet-logs$/);
  assert.match(env.NONCE_DIR ?? "", /\.ascon\/state\/nonce$/);
  assert.equal(env.NONCE_PENDING_REFRESH_MS, "60000");
  assert.match(env.ERIS_RPC_HEADERS ?? "", /X-ASCON-Key.*sentinel-rpc-key/);
  assert.ok(
    sb
      .stubLines()
      .some((l) =>
        l.includes("node --import tsx example/agents/at-runtime/bot.ts"),
      ),
  );
});

for (const missing of [
  "ASCON_AT_AGENT_PRIVATE_KEY",
  "ASCON_RPC_KEY",
  "ASCON_CF_ACCESS_CLIENT_ID",
  "ASCON_CF_ACCESS_CLIENT_SECRET",
]) {
  test(`run-at: missing ${missing} fails fast`, () => {
    const { sb, script } = runAtSandbox();
    const env = sb.env() as Record<string, string | undefined>;
    delete env[missing];
    const r = spawnSync("bash", [script], { env, encoding: "utf8" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, new RegExp(`${missing}.*missing|missing`));
  });
}

// --- gen-lane-env.sh — manifest -> deployment-pinned lane envs --------------

const MANIFEST_FIXTURE = {
  chain: { rpcUrl: "https://rpc.example/", blockTimeSec: 2 },
  contracts: {
    aave: {
      Pool: "0x00000000000000000000000000000000000000aa",
      PoolDataProvider: "0x00000000000000000000000000000000000000ab",
      AaveOracle: "0x00000000000000000000000000000000000000ac",
    },
    lst: { lstToken: "0x00000000000000000000000000000000000000ba" },
    liquity: {
      troveManager: "0x00000000000000000000000000000000000000ca",
      priceFeed: "0x00000000000000000000000000000000000000cb",
      stabilityPool: "0x00000000000000000000000000000000000000cc",
      sortedTroves: "0x00000000000000000000000000000000000000cd",
    },
  },
  tokens: {
    USDC: { address: "0x00000000000000000000000000000000000000da" },
    WETH: { address: "0x00000000000000000000000000000000000000db" },
  },
};

const runGenLaneEnv = (sb: Sandbox, manifest: unknown) => {
  const script = join(sb.tmp, "gen-lane-env.sh");
  sb.copyScript("gen-lane-env.sh", script);
  const mpath = join(sb.tmp, "manifest.json");
  writeFileSync(mpath, JSON.stringify(manifest));
  return spawnSync("bash", [script, mpath], {
    env: sb.env(),
    encoding: "utf8",
    timeout: 30_000,
  });
};

test("gen-lane-env: full manifest emits every pinned env", () => {
  const sb = makeSandbox();
  const r = runGenLaneEnv(sb, MANIFEST_FIXTURE);
  assert.equal(r.status, 0);
  for (const [k, v] of Object.entries({
    LIQ_POOL_ADDR: "0x00000000000000000000000000000000000000aa",
    LIQ_POOL_DATA_PROVIDER: "0x00000000000000000000000000000000000000ab",
    LIQ_ORACLE_ADDR: "0x00000000000000000000000000000000000000ac",
    LIQ_DEBT_ASSET: "0x00000000000000000000000000000000000000da",
    TROVE_MGR: "0x00000000000000000000000000000000000000ca",
    TROVE_FEED: "0x00000000000000000000000000000000000000cb",
    TROVE_SP: "0x00000000000000000000000000000000000000cc",
    TROVE_SORTED: "0x00000000000000000000000000000000000000cd",
    RPC_URL: "https://rpc.example/",
  }))
    assert.match(
      r.stdout,
      new RegExp(`^export ${k}='${v.replace(/[/.]/g, "\\$&")}'$`, "m"),
      `${k}: got ${r.stdout}`,
    );
  // collaterals: lst vault token first, then WETH.
  assert.match(
    r.stdout,
    /export LIQ_COLLATERALS='\["0x0+ba", "0x0+db"\]'/,
  );
});

test("gen-lane-env: eval output is export + quoted — no injection, no unexported vars", () => {
  const sb = makeSandbox();
  const evil = JSON.parse(JSON.stringify(MANIFEST_FIXTURE));
  evil.chain.rpcUrl = "https://x/$(touch /tmp/pwned-genlane)`touch /tmp/pwned2`";
  const r = runGenLaneEnv(sb, evil);
  assert.equal(r.status, 0);
  // Every emitted line is export KEY='…' — nothing executable survives.
  for (const line of r.stdout.trim().split("\n"))
    assert.match(line, /^export [A-Z_]+='.*'$/);
  // And eval'ing the output must not run the payload or leave unexported vars.
  const ev = spawnSync(
    "bash",
    ["-c", `eval "$1" && bash -c 'echo "$RPC_URL"'`, "x", r.stdout],
    { env: sb.env(), encoding: "utf8" },
  );
  assert.equal(ev.status, 0);
  assert.equal(ev.stdout.trim(), "https://x/$(touch /tmp/pwned-genlane)`touch /tmp/pwned2`");
  assert.ok(!existsSync("/tmp/pwned-genlane") && !existsSync("/tmp/pwned2"));
});

test("gen-lane-env: missing sections warn and omit, never invent", () => {
  const sb = makeSandbox();
  const r = runGenLaneEnv(sb, {
    chain: { rpcUrl: "https://rpc.example/" },
    contracts: {},
    tokens: {},
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^export RPC_URL=/m);
  assert.doesNotMatch(r.stdout, /LIQ_POOL_ADDR|TROVE_MGR/);
  assert.match(r.stderr, /missing/);
  // a missing file exits nonzero.
  const bad = spawnSync(
    "bash",
    [join(sb.tmp, "gen-lane-env.sh"), join(sb.tmp, "nope.json")],
    { env: sb.env(), encoding: "utf8", timeout: 30_000 },
  );
  assert.notEqual(bad.status, 0);
});

// --- fee-model-check.sh — whole-bid vs clearing verdict --------------------

const blocksList = (height: number, baseFee = 0) =>
  JSON.stringify({
    items: [
      { height, base_fee_per_gas: String(baseFee) },
      { height: height - 1, base_fee_per_gas: String(baseFee) },
    ],
  });
const blockTxs = (items: { mf: string; eff: string; tip?: string }[]) =>
  JSON.stringify({
    items: items.map((t) => ({
      max_fee_per_gas: t.mf,
      max_priority_fee_per_gas: t.tip ?? t.mf,
      gas_price: t.eff,
    })),
  });

const runFeeModelCheck = (sb: Sandbox, resps: Record<string, string>) => {
  const script = join(sb.tmp, "fee-model-check.sh");
  sb.copyScript("fee-model-check.sh", script);
  sb.stubCurl();
  sb.stubSleep();
  for (const [name, body] of Object.entries(resps)) sb.writeResp(name, body);
  return spawnSync("bash", [script, "2", "10"], {
    env: sb.env(),
    encoding: "utf8",
    timeout: 30_000,
  });
};

test("fee-model-check: every tx paying full maxFee prints whole-bid", () => {
  const sb = makeSandbox();
  const r = runFeeModelCheck(sb, {
    "resp.1": blocksList(100),
    "resp.fallback": blockTxs([
      { mf: "300000000", eff: "300000000" },
      { mf: "5000000000", eff: "5000000000" },
    ]),
  });
  assert.match(r.stdout, /fee-model=whole-bid n=4/);
});

test("fee-model-check: tip < maxFee while paying full maxFee is strong whole-bid", () => {
  const sb = makeSandbox();
  const r = runFeeModelCheck(sb, {
    "resp.1": blocksList(100),
    "resp.fallback": blockTxs([
      { mf: "300000000", tip: "100000000", eff: "300000000" },
    ]),
  });
  // baseFee=0 + tip < eff paid: EIP-1559 could never charge more than
  // baseFee+tip, so eff==mf here is only possible on a whole-bid chain.
  assert.match(r.stdout, /fee-model=whole-bid n=2 strong=2/);
});

test("fee-model-check: a cap-bound EIP-1559 tx is weak, not strong", () => {
  const sb = makeSandbox();
  // baseFee=90, tip=20, mf=100 → 1559 charge = 90+min(20,10) = 100 = mf:
  // identical to whole-bid output, so it must NOT count as strong.
  const r = runFeeModelCheck(sb, {
    "resp.1": blocksList(100, 90),
    "resp.fallback": blockTxs([
      { mf: "100", tip: "20", eff: "100" },
    ]),
  });
  assert.match(r.stdout, /fee-model=whole-bid n=2 strong=0/);
  assert.match(r.stdout, /basefee-nonzero=2/);
});

test("fee-model-check: txs paying under maxFee print clearing", () => {
  const sb = makeSandbox();
  const r = runFeeModelCheck(sb, {
    "resp.1": blocksList(100),
    "resp.fallback": blockTxs([
      { mf: "300000000", eff: "100000000" },
      { mf: "5000000000", eff: "100000000" },
    ]),
  });
  assert.match(r.stdout, /fee-model=clearing n=4/);
});

test("fee-model-check: mixed charging prints both counts", () => {
  const sb = makeSandbox();
  const r = runFeeModelCheck(sb, {
    "resp.1": blocksList(100),
    "resp.fallback": blockTxs([
      { mf: "300000000", eff: "300000000" },
      { mf: "5000000000", eff: "100000000" },
    ]),
  });
  assert.match(r.stdout, /fee-model=mixed whole=2 clearing=2/);
});

test("fee-model-check: an unreachable explorer prints ?", () => {
  const sb = makeSandbox();
  const r = runFeeModelCheck(sb, { "resp.fallback": "not json" });
  assert.match(r.stdout, /fee-model=\?/);
});

test("gen-lane-env: period extent emits PERIOD_START/END_BLOCK", () => {
  const sb = makeSandbox();
  const r = runGenLaneEnv(sb, {
    ...MANIFEST_FIXTURE,
    period: { startBlock: 1000, blocks: 360 },
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^export PERIOD_START_BLOCK='1000'$/m);
  assert.match(r.stdout, /^export PERIOD_END_BLOCK='1360'$/m);
});

test("gen-lane-env: token pins + extra sweep tokens + wall-clock end", () => {
  const sb = makeSandbox();
  const r = runGenLaneEnv(sb, {
    ...MANIFEST_FIXTURE,
    tokens: {
      USDC: { address: "0x00000000000000000000000000000000000000da" },
      WETH: { address: "0x00000000000000000000000000000000000000db" },
      WBTC: { address: "0x00000000000000000000000000000000000000dc" },
    },
    period: { startedAt: "2026-11-01T00:00:00Z", seconds: 720 },
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^export USDC_ADDRESS='0x00000000000000000000000000000000000000da'$/m);
  assert.match(r.stdout, /^export WETH_ADDRESS='0x00000000000000000000000000000000000000db'$/m);
  // Extra tokens = manifest tokens minus USDC/WETH, plus the LST vault token.
  assert.match(
    r.stdout,
    /^export SWEEP_EXTRA_TOKENS='WBTC:0x00000000000000000000000000000000000000dc LST:0x00000000000000000000000000000000000000ba'$/m,
  );
  // startedAt + 720s = 2026-11-01T00:12:00Z
  assert.match(r.stdout, /^export PERIOD_END_TS='1793491920'$/m);
});

test("gen-lane-env: a zero-second period emits no PERIOD_END_TS", () => {
  const sb = makeSandbox();
  const r = runGenLaneEnv(sb, {
    ...MANIFEST_FIXTURE,
    period: { startedAt: "2026-11-01T00:00:00Z", seconds: 0 },
  });
  assert.equal(r.status, 0);
  // end == start would open the forward window at once — emit nothing.
  assert.doesNotMatch(r.stdout, /PERIOD_END_TS/);
});

// --- lane-float-manager.sh — per-lane floats + epoch-end forwarding --------

function floatSandbox() {
  const sb = makeSandbox();
  const script = join(sb.tmp, "lane-float-manager.sh");
  sb.copyScript("lane-float-manager.sh", script);
  sb.stubSleep();
  // cast stub: block-number/balance/call read canned files; send only logs
  // (every lane's balance reads return the same canned value — fine: the
  // asserts count sends, not amounts).
  sb.stub(
    "cast",
    `echo "cast $*" >>"$STUB_LOG"
case "$1" in
  block-number) cat "$RESP_DIR/bn" ;;
  balance) cat "$RESP_DIR/ethbal" ;;
  call) cat "$RESP_DIR/bal" ;;
  wallet) echo "0xaddr-$4" ;;
  send) : ;;
esac`,
  );
  return { sb, script };
}

test("lane-float-manager: default poll stays below the RPC pressure threshold", () => {
  const text = readFileSync(join(SCRIPTS_DIR, "lane-float-manager.sh"), "utf8");
  assert.match(text, /LANE_FLOAT_POLL_SEC:-120/);
  assert.match(text, /LANE_FLOAT_END_POLL_SEC:-30/);
});

test("lane-float-manager: below-float lane is topped up from the AT key", () => {
  const { sb, script } = floatSandbox();
  sb.writeResp("bn", "100");
  sb.writeResp("bal", "0");
  sb.writeResp("ethbal", "0");
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "k1",
    LANE_FLOAT_ONCE: "1",
    PERIOD_END_BLOCK: "0",
  });
  assert.equal(r.status, 0, r.stderr);
  // USDC + WETH + ETH top-ups, all sent with the AT key.
  assert.equal(sb.countLines(/^cast send .*--private-key sentinel-agent-key/), 3);
});

test("lane-float-manager: failed balance reads do not trigger duplicate top-ups", () => {
  const { sb, script } = floatSandbox();
  sb.writeResp("bn", "100");
  sb.writeResp("bal", "");
  sb.writeResp("ethbal", "");
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "k1",
    LANE_FLOAT_ONCE: "1",
    PERIOD_END_BLOCK: "0",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(sb.countLines(/^cast send /), 0);
  assert.ok(sb.stubLines().every((l) => !l.includes("send-alloc")));
});

test("lane-float-manager: ETH between trigger and hysteresis target is left alone", () => {
  const { sb, script } = floatSandbox();
  sb.writeResp("bn", "100");
  sb.writeResp("bal", "0");
  sb.writeResp("ethbal", "30000000000000000"); // 0.03 ETH: above the 0.02 trigger
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "k1",
    LANE_FLOAT_ONCE: "1",
    PERIOD_END_BLOCK: "0",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!sb.stubLines().some((l) => l.includes(" --value ")), "unexpected ETH top-up");
});

test("lane-float-manager: higher ETH trigger raises the hysteresis target", () => {
  const { sb, script } = floatSandbox();
  sb.writeResp("bn", "100");
  sb.writeResp("bal", "0");
  sb.writeResp("ethbal", "10000000000000000"); // 0.01 ETH
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "k1",
    LANE_MIN_ETH_WEI: "50000000000000000", // 0.05 ETH, above the default target
    LANE_FLOAT_ONCE: "1",
    PERIOD_END_BLOCK: "0",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(
    sb.stubLines().some((l) => l.includes(" --value 60000000000000000 ")),
    "ETH top-up did not refill toward the raised trigger plus hysteresis",
  );
});

test("lane-float-manager: ETH float uses the larger hysteresis target", () => {
  const { sb, script } = floatSandbox();
  sb.writeResp("bn", "100");
  sb.writeResp("bal", "0");
  sb.writeResp("ethbal", "10000000000000000"); // 0.01 ETH: below trigger, target is 0.04 ETH
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "k1",
    LANE_FLOAT_ONCE: "1",
    PERIOD_END_BLOCK: "0",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(
    sb.stubLines().some((l) =>
      l.includes(" --value 30000000000000000 ") && l.includes("--private-key sentinel-agent-key")
    ),
    "ETH top-up did not refill to the 0.04-ETH hysteresis target",
  );
});

test("lane-float-manager: WBTC uses the scaled-sweep USDC float by default", () => {
  const { sb, script } = floatSandbox();
  sb.writeResp("bn", "100");
  sb.writeResp("bal", "0");
  sb.writeResp("ethbal", "0");
  const r = run(sb, script, {
    ASCON_WBTC_AGENT_PRIVATE_KEY: "k1",
    LANE_FLOAT_ONCE: "1",
    PERIOD_END_BLOCK: "0",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(
    sb.stubLines().some((l) =>
      l.includes("transfer(address,uint256)") && l.includes(" 4000000000 ")
    ),
    "WBTC USDC top-up did not use the 4,000-USDC scaled-sweep default",
  );
});

test("lane-float-manager: LP uses only the dust float by default", () => {
  const { sb, script } = floatSandbox();
  sb.writeResp("bn", "100");
  sb.writeResp("bal", "0");
  sb.writeResp("ethbal", "0");
  const r = run(sb, script, {
    ASCON_LP_AGENT_PRIVATE_KEY: "k1",
    LANE_FLOAT_ONCE: "1",
    PERIOD_END_BLOCK: "0",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(
    sb.stubLines().some((l) =>
      l.includes("transfer(address,uint256)") && l.includes(" 400000000 ")
    ),
    "LP USDC top-up did not use the 400-USDC default",
  );
});

test("lane-float-manager: LP WETH top-up uses the exact measured deficit", () => {
  const { sb, script } = floatSandbox();
  sb.stub(
    "cast",
    `echo "cast $*" >>"$STUB_LOG"
case "$1" in
  block-number) cat "$RESP_DIR/bn" ;;
  balance) cat "$RESP_DIR/ethbal" ;;
  call)
    case "$2" in
      0x04370d7F67549867eB93427B453FF5F6ceb0A27A) echo 0 ;;
      0x4806ddDB48da9285EED230C907075861a50A75f4) echo 99999999999999999 ;;
      *) echo 0 ;;
    esac ;;
  wallet) echo "0xaddr-$4" ;;
  send) : ;;
esac`,
  );
  sb.writeResp("bn", "100");
  sb.writeResp("ethbal", "30000000000000000");
  const r = run(sb, script, {
    ASCON_LP_AGENT_PRIVATE_KEY: "k1",
    LANE_FLOAT_ONCE: "1",
    PERIOD_END_BLOCK: "0",
    USDC_ADDRESS: "0x04370d7F67549867eB93427B453FF5F6ceb0A27A",
    WETH_ADDRESS: "0x4806ddDB48da9285EED230C907075861a50A75f4",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(
    sb.stubLines().some((l) =>
      l.includes("cast send 0x4806ddDB48da9285EED230C907075861a50A75f4 transfer(address,uint256)") &&
      l.includes(" 1 ")
    ),
    "LP WETH top-up did not refill the exact 1-wei deficit",
  );
});

test("lane-float-manager: explicit common USDC_FLOAT still governs LP", () => {
  const { sb, script } = floatSandbox();
  sb.writeResp("bn", "100");
  sb.writeResp("bal", "0");
  sb.writeResp("ethbal", "0");
  const r = run(sb, script, {
    ASCON_LP_AGENT_PRIVATE_KEY: "k1",
    LANE_FLOAT_ONCE: "1",
    PERIOD_END_BLOCK: "0",
    USDC_FLOAT: "500000000",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(
    sb.stubLines().some((l) =>
      l.includes("transfer(address,uint256)") && l.includes(" 500000000 ")
    ),
    "LP USDC top-up ignored an explicit common float",
  );
  assert.ok(
    !sb.stubLines().some((l) =>
      l.includes("transfer(address,uint256)") && l.includes(" 400000000 ")
    ),
    "LP USDC top-up used the wider default despite the explicit common float",
  );
});

test("lane-float-manager: fractional poll enters the fast end cadence before the window", () => {
  const { sb, script } = floatSandbox();
  sb.stub("sweep", `echo "sweep-ran" >>"$STUB_LOG"`);
  sb.writeResp("bn", "100");
  sb.writeResp("bal", "200000000000000000");
  sb.writeResp("ethbal", "9999999999999999999");
  sb.stub(
    "cast",
    `echo "cast $*" >>"$STUB_LOG"
case "$1" in
  block-number) n=$(cat "$RESP_DIR/bn"); echo $((n+20)) >"$RESP_DIR/bn"; echo "$n" ;;
  balance) cat "$RESP_DIR/ethbal" ;;
  call) cat "$RESP_DIR/bal" ;;
  wallet) echo "0xaddr-$4" ;;
  send) : ;;
esac`,
  );
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "k1",
    PERIOD_END_BLOCK: "140",
    LANE_FLOAT_POLL_SEC: "7.5",
    SWEEP_SCRIPT: join(sb.bin, "sweep"),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(sb.countLines(/^sleep 7\.5$/), 1);
  assert.equal(sb.countLines(/^sleep 30$/), 1);
});

test("lane-float-manager: inside the end window it sweeps then forwards ETH", () => {
  const { sb, script } = floatSandbox();
  sb.stub("sweep", `echo "sweep-ran" >>"$STUB_LOG"`);
  sb.writeResp("bn", "100");
  sb.writeResp("ethbal", "3000000000000000");
  // The manager keeps forwarding until the period end is actually reached —
  // the stub advances the block number past END on the second read.
  sb.stub(
    "cast",
    `echo "cast $*" >>"$STUB_LOG"
case "$1" in
  block-number) n=$(cat "$RESP_DIR/bn"); echo $((n+50)) >"$RESP_DIR/bn"; echo "$n" ;;
  balance) cat "$RESP_DIR/ethbal" ;;
  call) cat "$RESP_DIR/bal" ;;
  wallet) echo "0xaddr-$4" ;;
  send) : ;;
esac`,
  );
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "k1",
    PERIOD_END_BLOCK: "110", // 100 >= 110-24
    SWEEP_SCRIPT: join(sb.bin, "sweep"),
  });
  assert.equal(r.status, 0, r.stderr);
  // Two forward passes: bn=100 inside the margin, bn=150 past the end.
  assert.equal(sb.countLines(/^sweep-ran/), 2);
  // ETH forward goes from the LANE key to the AT address.
  assert.equal(
    sb.countLines(/^cast send 0x813Fdd41688A057C77eBd1C5A09Fe93D53FDD4ba --value .*--private-key k1/),
    2,
  );
  assert.match(r.stdout, /period end reached, forward done \(fails 0\)/);
});

test("lane-float-manager: a failed send past the end exits nonzero", () => {
  const { sb, script } = floatSandbox();
  sb.stub("sweep", `echo "sweep-ran" >>"$STUB_LOG"`);
  sb.writeResp("bn", "200");
  sb.writeResp("ethbal", "3000000000000000");
  sb.stub(
    "cast",
    `echo "cast $*" >>"$STUB_LOG"
case "$1" in
  block-number) cat "$RESP_DIR/bn" ;;
  balance) cat "$RESP_DIR/ethbal" ;;
  call) cat "$RESP_DIR/bal" ;;
  wallet) echo "0xaddr-$4" ;;
  send) exit 1 ;; # every send fails
esac`,
  );
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "k1",
    PERIOD_END_BLOCK: "110", // already past the end
    SWEEP_SCRIPT: join(sb.bin, "sweep"),
  });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(sb.countLines(/^sweep-ran/), 1);
});

test("lane-float-manager: LANE_FLOAT_ONCE inside the window forwards once then exits", () => {
  const { sb, script } = floatSandbox();
  sb.stub("sweep", `echo "sweep-ran" >>"$STUB_LOG"`);
  sb.writeResp("bn", "100");
  sb.writeResp("ethbal", "3000000000000000");
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "k1",
    LANE_FLOAT_ONCE: "1",
    PERIOD_END_BLOCK: "110", // inside the margin but not yet past it
    SWEEP_SCRIPT: join(sb.bin, "sweep"),
  });
  // One forward pass only — a ONCE cron launch must not hang until the end.
  assert.equal(r.status, 0, r.stderr);
  assert.equal(sb.countLines(/^sweep-ran/), 1);
  assert.equal(sb.countLines(/^cast send 0x813Fdd41688A057C77eBd1C5A09Fe93D53FDD4ba /), 1);
});

test("lane-float-manager: outside the window it does NOT sweep or forward", () => {
  const { sb, script } = floatSandbox();
  sb.stub("sweep", `echo "sweep-ran" >>"$STUB_LOG"`);
  sb.writeResp("bn", "10");
  // Above BOTH floats (USDC 4e8, WETH 1e17) so no top-up is due.
  sb.writeResp("bal", "200000000000000000");
  sb.writeResp("ethbal", "9999999999999999999");
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "k1",
    LANE_FLOAT_ONCE: "1",
    PERIOD_END_BLOCK: "10000",
    SWEEP_SCRIPT: join(sb.bin, "sweep"),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(sb.countLines(/^sweep-ran/), 0);
  assert.equal(sb.countLines(/^cast send /), 0); // balances above float: no sends
});

test("lane-float-manager: NONCE_DIR + send-alloc sends through the allocator", () => {
  const { sb, script } = floatSandbox();
  // can_alloc() needs the send-alloc script to exist under FLOAT_REPO (the
  // sandbox rewrites the default to sb.repo).
  const sa = join(
    sb.repo,
    "example/agents/band-taker/ops/scripts/send-alloc.ts",
  );
  mkdirSync(dirname(sa), { recursive: true });
  writeFileSync(sa, "// stub\n");
  sb.stub(
    "node",
    `echo "node $* NONCE_DIR=\${NONCE_DIR:-unset} PWD=\$(pwd) AT_SEND_KEY=\${AT_SEND_KEY:-unset} ERIS_RPC_HEADERS=\${ERIS_RPC_HEADERS:-unset}" >>"$STUB_LOG"`,
  ); // accept every send
  sb.writeResp("bn", "100");
  sb.writeResp("bal", "0");
  sb.writeResp("ethbal", "0");
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "k1",
    LANE_FLOAT_ONCE: "1",
    PERIOD_END_BLOCK: "0",
    NONCE_DIR: join(sb.tmp, "nonce"),
  });
  assert.equal(r.status, 0, r.stderr);
  // USDC + WETH + ETH top-ups all went through send-alloc — cast never sent.
  assert.equal(sb.countLines(/^node --import tsx .*send-alloc\.ts/), 3);
  assert.equal(sb.countLines(/^cast send /), 0);
  // NONCE_DIR must be EXPORTED to reach the helper's sharedNonceAllocator.
  assert.equal(
    sb.countLines(new RegExp(`NONCE_DIR=${join(sb.tmp, "nonce")}`)),
    3,
  );
  // The helper must run inside FLOAT_REPO (tsx resolves from cwd) and
  // receive the key + RPC auth env — regression for the silent cast fallback.
  assert.equal(sb.countLines(new RegExp(`PWD=${sb.repo} `)), 3);
  assert.equal(sb.countLines(/AT_SEND_KEY=sentinel-agent-key /), 3);
  assert.equal(sb.countLines(/ERIS_RPC_HEADERS=\{"X-ASCON-Key"/), 3);
});

test("lane-float-manager: alloc-send failure does NOT cast-retry the same amount", () => {
  const { sb, script } = floatSandbox();
  const sa = join(
    sb.repo,
    "example/agents/band-taker/ops/scripts/send-alloc.ts",
  );
  mkdirSync(dirname(sa), { recursive: true });
  writeFileSync(sa, "// stub\n");
  sb.stub("node", `echo "node $*" >>"$STUB_LOG"; exit 1`); // every send fails
  sb.writeResp("bn", "100");
  sb.writeResp("bal", "0");
  sb.writeResp("ethbal", "0");
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "k1",
    LANE_FLOAT_ONCE: "1",
    PERIOD_END_BLOCK: "0",
    NONCE_DIR: join(sb.tmp, "nonce"),
  });
  // Every top-up failed → exit reports the failures so a monitoring caller
  // can tell (e.g. a missed re-approve) instead of seeing a clean 0.
  assert.notEqual(r.status, 0);
  // A failed helper send may have been accepted anyway (lost response) —
  // the shell logs FAIL and never resends the same amount via cast.
  assert.equal(sb.countLines(/^cast send /), 0);
  assert.equal(sb.countLines(/^node --import tsx .*send-alloc\.ts/), 3);
});

test("sweep-lanes-to-at: NONCE_DIR + send-alloc sweeps through the allocator", () => {
  const sb = makeSandbox();
  const script = join(sb.tmp, "sweep-lanes-to-at.sh");
  sb.copyScript("sweep-lanes-to-at.sh", script);
  const sa = join(
    sb.repo,
    "example/agents/band-taker/ops/scripts/send-alloc.ts",
  );
  mkdirSync(dirname(sa), { recursive: true });
  writeFileSync(sa, "// stub\n");
  sb.stub(
    "node",
    `echo "node $* NONCE_DIR=\${NONCE_DIR:-unset} PWD=\$(pwd) AT_SEND_KEY=\${AT_SEND_KEY:-unset} ERIS_RPC_HEADERS=\${ERIS_RPC_HEADERS:-unset}" >>"$STUB_LOG"`,
  );
  sb.stub(
    "cast",
    `echo "cast $*" >>"$STUB_LOG"
case "$1" in
  call) cat "$RESP_DIR/bal" ;;
  wallet) echo "0xaddr-$4" ;;
  send) : ;;
esac`,
  );
  // USDC + WETH both above their floats → two sweeps, both via send-alloc.
  sb.writeResp("bal", "200000000000000000");
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "k1",
    NONCE_DIR: join(sb.tmp, "nonce"),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(sb.countLines(/^node --import tsx .*send-alloc\.ts/), 2);
  assert.equal(sb.countLines(/^cast send /), 0);
  // Sweeps sign with the LANE key (not the at key), from inside FLOAT_REPO.
  assert.equal(sb.countLines(new RegExp(`PWD=${sb.repo} `)), 2);
  assert.equal(sb.countLines(/AT_SEND_KEY=k1 /), 2);
  assert.equal(sb.countLines(/ERIS_RPC_HEADERS=\{"X-ASCON-Key"/), 2);
});

test("sweep-lanes-to-at: explicit drain sweeps below the WBTC float", () => {
  const sb = makeSandbox();
  const script = join(sb.tmp, "sweep-lanes-to-at.sh");
  sb.copyScript("sweep-lanes-to-at.sh", script);
  sb.stub("node", `echo "node $*" >>"$STUB_LOG"`);
  sb.stub(
    "cast",
    `echo "cast $*" >>"$STUB_LOG"
case "$1" in
  call) cat "$RESP_DIR/bal" ;;
  wallet) echo "0xaddr-$4" ;;
  send) : ;;
esac`,
  );
  sb.writeResp("bal", "1500000000"); // below the live 4,000-USDC WBTC float
  const r = run(sb, script, {
    ASCON_WBTC_AGENT_PRIVATE_KEY: "k1",
    SWEEP_DRAIN_ALL: "1",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(
    sb.stubLines().some((l) => l.includes(" 1500000000 ")),
    "period-end drain did not sweep the full sub-float WBTC balance",
  );
});

test("sweep-lanes-to-at: BETA keeps only the impact-capped trading float", () => {
  const sb = makeSandbox();
  const script = join(sb.tmp, "sweep-lanes-to-at.sh");
  sb.copyScript("sweep-lanes-to-at.sh", script);
  sb.stub("node", `echo "node $*" >>"$STUB_LOG"`);
  sb.stub(
    "cast",
    `echo "cast $*" >>"$STUB_LOG"
case "$1" in
  call) cat "$RESP_DIR/bal" ;;
  wallet) echo "0xaddr-$4" ;;
  send) : ;;
esac`,
  );
  sb.writeResp("bal", "51000000000");
  const r = run(sb, script, {
    ASCON_BETA_PRIVATE_KEY: "k1",
    PERIOD_END_BLOCK: "0",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(
    sb.stubLines().some((l) => l.includes(" 1000000000 ")),
    "BETA sweep did not return the excess above the 50,000-USDC float",
  );
});

test("sweep-lanes-to-at: WBTC keeps the scaled-sweep float and sweeps only the excess", () => {
  const sb = makeSandbox();
  const script = join(sb.tmp, "sweep-lanes-to-at.sh");
  sb.copyScript("sweep-lanes-to-at.sh", script);
  sb.stub("node", `echo "node $*" >>"$STUB_LOG"`);
  sb.stub(
    "cast",
    `echo "cast $*" >>"$STUB_LOG"
case "$1" in
  call) cat "$RESP_DIR/bal" ;;
  wallet) echo "0xaddr-$4" ;;
  send) : ;;
esac`,
  );
  sb.writeResp("bal", "4100000000");
  const r = run(sb, script, {
    ASCON_WBTC_AGENT_PRIVATE_KEY: "k1",
    PERIOD_END_BLOCK: "0",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(
    sb.stubLines().some((l) => l.includes(" 100000000 ")),
    "WBTC sweep did not leave exactly 4,000 USDC behind",
  );
});

test("sweep-lanes-to-at: momentum defaults to zero retained float", () => {
  const sb = makeSandbox();
  const script = join(sb.tmp, "sweep-lanes-to-at.sh");
  sb.copyScript("sweep-lanes-to-at.sh", script);
  const sa = join(
    sb.repo,
    "example/agents/band-taker/ops/scripts/send-alloc.ts",
  );
  mkdirSync(dirname(sa), { recursive: true });
  writeFileSync(sa, "// stub\n");
  sb.stub("node", `echo "node $*" >>"$STUB_LOG"`);
  sb.stub(
    "cast",
    `echo "cast $*" >>"$STUB_LOG"
case "$1" in
  call)
    case "$2" in
      0x04370d7F67549867eB93427B453FF5F6ceb0A27A) echo 2500000000 ;;
      *) echo 0 ;;
    esac ;;
  wallet) echo "0xaddr-$4" ;;
  send) : ;;
esac`,
  );
  const common = {
    ASCON_MOMENTUM_PRIVATE_KEY: "k1",
    NONCE_DIR: join(sb.tmp, "nonce"),
    MOMENTUM_SWEEP_USDC_FLOAT: "",
  };
  const sweptAll = run(sb, script, common);
  assert.equal(sweptAll.status, 0, sweptAll.stderr);
  assert.ok(
    sb.stubLines().some((l) => l.includes("--amount 2500000000")),
    "default momentum sweep did not return the full USDC balance",
  );

  writeFileSync(sb.stubLog, "");
  const retained = run(sb, script, {
    ...common,
    MOMENTUM_SWEEP_USDC_FLOAT: "01000000000",
  });
  assert.equal(retained.status, 0, retained.stderr);
  assert.ok(
    sb.stubLines().some((l) => l.includes("--amount 1500000000")),
    "configured momentum float did not leave exactly 1,000 USDC behind",
  );
});

test("sweep-lanes-to-at: LP keeps only the dust float and sweeps the excess", () => {
  const sb = makeSandbox();
  const script = join(sb.tmp, "sweep-lanes-to-at.sh");
  sb.copyScript("sweep-lanes-to-at.sh", script);
  const sa = join(
    sb.repo,
    "example/agents/band-taker/ops/scripts/send-alloc.ts",
  );
  mkdirSync(dirname(sa), { recursive: true });
  writeFileSync(sa, "// stub\n");
  sb.stub("node", `echo "node $*" >>"$STUB_LOG"`);
  sb.stub(
    "cast",
    `echo "cast $*" >>"$STUB_LOG"
case "$1" in
  call)
    case "$2" in
      0x04370d7F67549867eB93427B453FF5F6ceb0A27A) echo 1100000000 ;;
      0x4806ddDB48da9285EED230C907075861a50A75f4) echo 36000000000000000001 ;;
      *) echo 0 ;;
    esac ;;
  wallet) echo "0xaddr-$4" ;;
  send) : ;;
esac`,
  );
  const r = run(sb, script, {
    ASCON_LP_AGENT_PRIVATE_KEY: "k1",
    FLOAT_WETH_LP: "200000000000000000",
    NONCE_DIR: join(sb.tmp, "nonce"),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(sb.countLines(/^node --import tsx .*send-alloc\.ts/), 2);
  assert.ok(
    sb.stubLines().some((l) => l.includes("--amount 700000000")),
    "LP USDC sweep did not leave exactly 400 USDC behind",
  );
  assert.ok(
    sb.stubLines().some((l) => l.includes("--amount 35800000000000000001")),
    "LP WETH sweep did not leave exactly 0.2 WETH behind",
  );

  writeFileSync(sb.stubLog, "");
  const defaultRun = run(sb, script, {
    ASCON_LP_AGENT_PRIVATE_KEY: "k1",
    NONCE_DIR: join(sb.tmp, "nonce"),
  });
  assert.equal(defaultRun.status, 0, defaultRun.stderr);
  assert.ok(
    sb.stubLines().some((l) => l.includes("--amount 700000000")),
    "default LP USDC float did not leave exactly 400 USDC behind",
  );
  assert.ok(
    sb.stubLines().some((l) => l.includes("--amount 35900000000000000001")),
    "default LP WETH float did not leave exactly 0.1 WETH behind",
  );
});

test("lane-float-manager: relative NONCE_DIR is normalized to an absolute path", () => {
  const { sb, script } = floatSandbox();
  const sa = join(
    sb.repo,
    "example/agents/band-taker/ops/scripts/send-alloc.ts",
  );
  mkdirSync(dirname(sa), { recursive: true });
  writeFileSync(sa, "// stub\n");
  sb.stub(
    "node",
    `echo "node $* NONCE_DIR=\${NONCE_DIR:-unset}" >>"$STUB_LOG"`,
  );
  sb.writeResp("bn", "100");
  sb.writeResp("bal", "0");
  sb.writeResp("ethbal", "0");
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "k1",
    LANE_FLOAT_ONCE: "1",
    PERIOD_END_BLOCK: "0",
    // Relative to the script's cwd (ASCON_DIR) — inside the helper's cwd it
    // would resolve under FLOAT_REPO and split the shared nonce counter.
    NONCE_DIR: "state/nonce",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    sb.countLines(new RegExp(`NONCE_DIR=${join(sb.ascon, "state/nonce")}`)),
    3,
  );
  assert.equal(sb.countLines(/NONCE_DIR=state\/nonce/), 0);
});

test("lane-float-manager: unset NONCE_DIR defaults under ASCON_DIR and is exported", () => {
  const { sb, script } = floatSandbox();
  const sa = join(
    sb.repo,
    "example/agents/band-taker/ops/scripts/send-alloc.ts",
  );
  mkdirSync(dirname(sa), { recursive: true });
  writeFileSync(sa, "// stub\n");
  sb.stub(
    "node",
    `echo "node $* NONCE_DIR=\${NONCE_DIR:-unset}" >>"$STUB_LOG"`,
  );
  sb.writeResp("bn", "100");
  sb.writeResp("bal", "0");
  sb.writeResp("ethbal", "0");
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "k1",
    LANE_FLOAT_ONCE: "1",
    PERIOD_END_BLOCK: "0",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    sb.countLines(new RegExp(`NONCE_DIR=${join(sb.ascon, "state/nonce")}`)),
    3,
  );
});

test("lane-float-manager: relative FLOAT_REPO is normalized so the helper still runs", () => {
  const { sb, script } = floatSandbox();
  // FLOAT_REPO is resolved relative to ASCON_DIR (the script's cwd) — without
  // normalization the bash -c cd lands there but SEND_ALLOC stays relative
  // to the ORIGINAL cwd only by luck; assert the canonical path is used.
  const relRepo = join(sb.ascon, "repo");
  const sa = join(
    relRepo,
    "example/agents/band-taker/ops/scripts/send-alloc.ts",
  );
  mkdirSync(dirname(sa), { recursive: true });
  writeFileSync(sa, "// stub\n");
  sb.stub("node", `echo "node $* PWD=\$(pwd)" >>"$STUB_LOG"`);
  sb.writeResp("bn", "100");
  sb.writeResp("bal", "0");
  sb.writeResp("ethbal", "0");
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "k1",
    LANE_FLOAT_ONCE: "1",
    PERIOD_END_BLOCK: "0",
    NONCE_DIR: join(sb.tmp, "nonce"),
    FLOAT_REPO: "repo",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(sb.countLines(/^node --import tsx .*send-alloc\.ts/), 3);
  assert.equal(sb.countLines(new RegExp(`PWD=${relRepo}`)), 3);
  assert.equal(sb.countLines(/^cast send /), 0);
});

test("lane-float-manager: missing send-alloc.ts falls back to cast send", () => {
  const { sb, script } = floatSandbox();
  // No send-alloc.ts under the repo → can_alloc fails → cast send is the
  // documented fallback path and must keep working.
  sb.stub("node", `echo "node $*" >>"$STUB_LOG"`);
  sb.writeResp("bn", "100");
  sb.writeResp("bal", "0");
  sb.writeResp("ethbal", "0");
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "k1",
    LANE_FLOAT_ONCE: "1",
    PERIOD_END_BLOCK: "0",
    NONCE_DIR: join(sb.tmp, "nonce"),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(sb.countLines(/^cast send /), 3);
  assert.equal(sb.countLines(/^node /), 0);
});

test("lane-float-manager: alloc exit-2 (ambiguous) also avoids a cast resend", () => {
  const { sb, script } = floatSandbox();
  const sa = join(
    sb.repo,
    "example/agents/band-taker/ops/scripts/send-alloc.ts",
  );
  mkdirSync(dirname(sa), { recursive: true });
  writeFileSync(sa, "// stub\n");
  sb.stub("node", `echo "node $*" >>"$STUB_LOG"; exit 2`); // possibly-accepted
  sb.writeResp("bn", "100");
  sb.writeResp("bal", "0");
  sb.writeResp("ethbal", "0");
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "k1",
    LANE_FLOAT_ONCE: "1",
    PERIOD_END_BLOCK: "0",
    NONCE_DIR: join(sb.tmp, "nonce"),
  });
  assert.notEqual(r.status, 0);
  assert.equal(sb.countLines(/^cast send /), 0);
  assert.equal(sb.countLines(/^node --import tsx .*send-alloc\.ts/), 3);
  assert.match(r.stdout, /alloc-exit=2/);
});

test("sweep-lanes-to-at: alloc failure exits nonzero without a cast resend", () => {
  const sb = makeSandbox();
  const script = join(sb.tmp, "sweep-lanes-to-at.sh");
  sb.copyScript("sweep-lanes-to-at.sh", script);
  const sa = join(
    sb.repo,
    "example/agents/band-taker/ops/scripts/send-alloc.ts",
  );
  mkdirSync(dirname(sa), { recursive: true });
  writeFileSync(sa, "// stub\n");
  sb.stub("node", `echo "node $*" >>"$STUB_LOG"; exit 2`); // ambiguous
  sb.stub(
    "cast",
    `echo "cast $*" >>"$STUB_LOG"
case "$1" in
  call) cat "$RESP_DIR/bal" ;;
  wallet) echo "0xaddr-$4" ;;
  send) : ;;
esac`,
  );
  sb.writeResp("bal", "200000000000000000");
  const r = run(sb, script, {
    ASCON_LST_AGENT_PRIVATE_KEY: "k1",
    NONCE_DIR: join(sb.tmp, "nonce"),
  });
  // Every sweep failed → exit reports the failures so the caller retries,
  // but no cast resend of a possibly-accepted transfer.
  assert.notEqual(r.status, 0);
  assert.equal(sb.countLines(/^node --import tsx .*send-alloc\.ts/), 2);
  assert.equal(sb.countLines(/^cast send /), 0);
  assert.match(r.stdout, /alloc-exit=2/);
});

test("send-alloc.ts: --token without --amount is rejected", () => {
  const r = spawnSync(
    "node",
    [
      "--import",
      "tsx",
      join(SCRIPTS_DIR, "send-alloc.ts"),
      "--token",
      "0x0000000000000000000000000000000000000001",
      "--to",
      "0x000000000000000000000000000000000000dEaD",
      "--dry",
    ],
    { env: { ...process.env, AT_SEND_KEY: `0x${"1".repeat(64)}` }, encoding: "utf8" },
  );
  assert.equal(r.status, 1);
  assert.match(r.stderr, /need --to with --value/);
});

test("send-alloc.ts: missing --to is rejected", () => {
  const r = spawnSync(
    "node",
    [
      "--import",
      "tsx",
      join(SCRIPTS_DIR, "send-alloc.ts"),
      "--value",
      "1000",
      "--dry",
    ],
    { env: { ...process.env, AT_SEND_KEY: `0x${"1".repeat(64)}` }, encoding: "utf8" },
  );
  assert.equal(r.status, 1);
  assert.match(r.stderr, /need --to with --value/);
});

test("send-alloc.ts: missing AT_SEND_KEY is rejected before arg parsing", () => {
  const env = { ...process.env };
  delete env.AT_SEND_KEY;
  const r = spawnSync(
    "node",
    [
      "--import",
      "tsx",
      join(SCRIPTS_DIR, "send-alloc.ts"),
      "--to",
      "0x000000000000000000000000000000000000dEaD",
      "--value",
      "1",
      "--dry",
    ],
    { env, encoding: "utf8" },
  );
  assert.equal(r.status, 1);
  assert.match(r.stderr, /AT_SEND_KEY env is required/);
});

test("send-alloc.ts: --token wins over --value when both are given", () => {
  const r = spawnSync(
    "node",
    [
      "--import",
      "tsx",
      join(SCRIPTS_DIR, "send-alloc.ts"),
      "--token",
      "0x0000000000000000000000000000000000000001",
      "--to",
      "0x0000000000000000000000000000000000000002",
      "--amount",
      "42",
      "--value",
      "1000",
      "--dry",
    ],
    { env: { ...process.env, AT_SEND_KEY: `0x${"1".repeat(64)}` }, encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    kind: "erc20",
    token: "0x0000000000000000000000000000000000000001",
    to: "0x0000000000000000000000000000000000000002",
    amount: "42",
    gas: "100000",
  });
});

test("send-alloc.ts: --dry parses an ETH transfer", () => {
  const r = spawnSync(
    "node",
    [
      "--import",
      "tsx",
      join(SCRIPTS_DIR, "send-alloc.ts"),
      "--to",
      "0x000000000000000000000000000000000000dEaD",
      "--value",
      "1000",
      "--dry",
    ],
    { env: { ...process.env, AT_SEND_KEY: `0x${"1".repeat(64)}` }, encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    kind: "eth",
    to: "0x000000000000000000000000000000000000dEaD",
    value: "1000",
    gas: "21000",
  });
});

test("send-alloc.ts: --dry parses an ERC-20 transfer", () => {
  const r = spawnSync(
    "node",
    [
      "--import",
      "tsx",
      join(SCRIPTS_DIR, "send-alloc.ts"),
      "--token",
      "0x0000000000000000000000000000000000000001",
      "--to",
      "0x0000000000000000000000000000000000000002",
      "--amount",
      "42",
      "--dry",
    ],
    { env: { ...process.env, AT_SEND_KEY: `0x${"1".repeat(64)}` }, encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    kind: "erc20",
    token: "0x0000000000000000000000000000000000000001",
    to: "0x0000000000000000000000000000000000000002",
    amount: "42",
    gas: "100000",
  });
});

test("send-alloc.ts: --gas overrides the transfer gas default", () => {
  const r = spawnSync(
    "node",
    [
      "--import",
      "tsx",
      join(SCRIPTS_DIR, "send-alloc.ts"),
      "--token",
      "0x0000000000000000000000000000000000000001",
      "--to",
      "0x0000000000000000000000000000000000000002",
      "--amount",
      "42",
      "--gas",
      "65000",
      "--dry",
    ],
    { env: { ...process.env, AT_SEND_KEY: `0x${"1".repeat(64)}` }, encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).gas, "65000");
});

test("send-alloc.ts: rejects a call with neither --value nor --token", () => {
  const r = spawnSync(
    "node",
    [
      "--import",
      "tsx",
      join(SCRIPTS_DIR, "send-alloc.ts"),
      "--to",
      "0x000000000000000000000000000000000000dEaD",
      "--dry",
    ],
    { env: { ...process.env, AT_SEND_KEY: `0x${"1".repeat(64)}` }, encoding: "utf8" },
  );
  assert.equal(r.status, 1);
  assert.match(r.stderr, /need --to with --value/);
});
