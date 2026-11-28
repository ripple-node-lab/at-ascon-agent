// Unit tests for eval-lanes.ts — the read-wave ordering (EvalLanes), the RPC
// concurrency limiter, env parsing, and attempt behind the parallelized
// per-block eval pipeline.
// Run: node --import tsx --test example/agents/band-taker/eval-lanes.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  attempt,
  EvalLanes,
  isIdempotentRpcMethod,
  isRateLimitError,
  makeRpcLimiter,
  parseEvalConcurrency,
  rateLimitBackoffMs,
  runWithRateLimitRetry,
} from "./eval-lanes.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- EvalLanes

test("run flushes lanes in unit order despite out-of-order completion", async () => {
  const emitted: string[] = [];
  const lanes = new EvalLanes((l) => emitted.push(l));
  const results = await lanes.run([
    async () => {
      await sleep(30); // finishes last, must still emit first
      lanes.writeLine("u0-a");
      lanes.writeLine("u0-b");
      return "r0";
    },
    async () => {
      lanes.writeLine("u1-a"); // finishes first
      return "r1";
    },
    async () => {
      await sleep(10);
      lanes.writeLine("u2-a");
      return "r2";
    },
  ]);
  assert.deepEqual(emitted, ["u0-a", "u0-b", "u1-a", "u2-a"]);
  assert.deepEqual(results, ["r0", "r1", "r2"]); // results in unit order too
});

test("run preserves line order within one unit", async () => {
  const emitted: string[] = [];
  const lanes = new EvalLanes((l) => emitted.push(l));
  await lanes.run([
    async () => {
      for (let i = 0; i < 5; i++) lanes.writeLine(`line${i}`);
    },
  ]);
  assert.deepEqual(emitted, ["line0", "line1", "line2", "line3", "line4"]);
});

test("a nested wave flushes into the enclosing lane, not the file", async () => {
  const emitted: string[] = [];
  const lanes = new EvalLanes((l) => emitted.push(l));
  await lanes.run([
    async () => {
      lanes.writeLine("outer0-start");
      await lanes.run([
        async () => lanes.writeLine("inner0"),
        async () => lanes.writeLine("inner1"),
      ]);
      lanes.writeLine("outer0-end");
    },
    async () => lanes.writeLine("outer1"),
  ]);
  // Same order the serial nested loops produced: inner lines land between the
  // outer unit's own lines, and the whole outer unit precedes the next.
  assert.deepEqual(emitted, [
    "outer0-start",
    "inner0",
    "inner1",
    "outer0-end",
    "outer1",
  ]);
});

test("a rejected unit propagates and every lane still flushes", async () => {
  const emitted: string[] = [];
  const lanes = new EvalLanes((l) => emitted.push(l));
  await assert.rejects(
    lanes.run([
      async () => {
        lanes.writeLine("u0");
        return 1;
      },
      async () => {
        lanes.writeLine("u1");
        throw new Error("nope");
      },
      async () => {
        lanes.writeLine("u2");
        return 3;
      },
    ]),
    /nope/,
  );
  // The failing unit leaves the lines it produced; later units already ran
  // (Promise.all cannot unstart them), so their lines flush too.
  assert.deepEqual(emitted, ["u0", "u1", "u2"]);
});

test("writeLine emits immediately outside any lane", () => {
  const emitted: string[] = [];
  const lanes = new EvalLanes((l) => emitted.push(l));
  lanes.writeLine("direct");
  assert.deepEqual(emitted, ["direct"]);
});

test("runInLane buffers into the caller-owned lane until flushed", async () => {
  const emitted: string[] = [];
  const lanes = new EvalLanes((l) => emitted.push(l));
  const lane: string[] = [];
  const value = await lanes.runInLane(lane, async () => {
    lanes.writeLine("held");
    return "v";
  });
  assert.equal(value, "v");
  assert.deepEqual(emitted, []); // nothing reached the sink yet
  assert.deepEqual(lane, ["held"]);
  for (const line of lane) lanes.writeLine(line);
  assert.deepEqual(emitted, ["held"]);
});

test("run on an empty wave resolves empty and emits nothing", async () => {
  const emitted: string[] = [];
  const lanes = new EvalLanes((l) => emitted.push(l));
  assert.deepEqual(await lanes.run([]), []);
  assert.deepEqual(emitted, []);
});

test("two EvalLanes instances are independent", async () => {
  const a: string[] = [];
  const b: string[] = [];
  const lanesA = new EvalLanes((l) => a.push(l));
  const lanesB = new EvalLanes((l) => b.push(l));
  const laneB: string[] = [];
  await Promise.all([
    lanesA.run([async () => lanesA.writeLine("A0")]),
    lanesB.runInLane(laneB, async () => lanesB.writeLine("B0")),
  ]);
  assert.deepEqual(a, ["A0"]);
  assert.deepEqual(b, []);
  assert.deepEqual(laneB, ["B0"]);
});

// ----------------------------------------------------------- makeRpcLimiter

test("limiter caps in-flight calls and drains every waiter", async () => {
  const withSlot = makeRpcLimiter(2);
  let inFlight = 0;
  let maxSeen = 0;
  const release: (() => void)[] = [];
  const started: number[] = [];
  const tasks = Array.from({ length: 6 }, (_, i) =>
    withSlot(async () => {
      started.push(i);
      inFlight++;
      maxSeen = Math.max(maxSeen, inFlight);
      await new Promise<void>((r) => release.push(r));
      inFlight--;
      return i;
    }),
  );
  await sleep(15); // let all tasks arrive
  assert.deepEqual(started, [0, 1]); // only the cap is running
  assert.equal(maxSeen, 2);
  release.shift()!(); // free one slot
  await sleep(10);
  assert.deepEqual(started, [0, 1, 2]); // exactly one waiter proceeded
  // Drain: each release wakes one waiter, which pushes its own gate —
  // release one per tick until every task has started and been freed.
  while (release.length > 0 || started.length < 6) {
    release.shift()?.();
    await sleep(3);
  }
  assert.deepEqual(await Promise.all(tasks), [0, 1, 2, 3, 4, 5]);
  assert.equal(maxSeen, 2);
});

test("cap 1 runs strictly in submission order", async () => {
  const withSlot = makeRpcLimiter(1);
  const order: number[] = [];
  await Promise.all(
    [0, 1, 2, 3, 4].map((i) =>
      withSlot(async () => {
        order.push(i);
        await sleep(3);
      }),
    ),
  );
  assert.deepEqual(order, [0, 1, 2, 3, 4]);
});

test("a rejected call releases its slot and the error propagates", async () => {
  const withSlot = makeRpcLimiter(1);
  await assert.rejects(
    () =>
      withSlot(async () => {
        throw new Error("boom");
      }),
    /boom/,
  );
  // The slot was released — a follow-up call runs without deadlock.
  assert.equal(await withSlot(async () => "ok"), "ok");
});

test("limiter returns each call's value", async () => {
  const withSlot = makeRpcLimiter(3);
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) => withSlot(async () => i * 10)),
  );
  assert.deepEqual(results, [0, 10, 20, 30, 40, 50, 60, 70]);
});

test("minGapMs spaces dispatches without breaking the cap", async () => {
  const withSlot = makeRpcLimiter(3, 25);
  const starts: number[] = [];
  const tasks = Array.from({ length: 8 }, (_, i) =>
    withSlot(async () => {
      starts.push(Date.now());
      return i;
    }),
  );
  await Promise.all(tasks);
  // Every dispatch lands at least ~the gap after the previous one — allow a
  // few ms of timer slack but never the sub-millisecond burst the knob exists
  // to prevent.
  for (let i = 1; i < starts.length; i++) {
    assert.ok(
      starts[i] - starts[i - 1] >= 20,
      `dispatch ${i} only ${starts[i] - starts[i - 1]}ms after previous`,
    );
  }
});

test("minGapMs=0 keeps the unpaced burst behavior", async () => {
  const withSlot = makeRpcLimiter(3, 0);
  const starts: number[] = [];
  await Promise.all(
    Array.from({ length: 3 }, (_, i) =>
      withSlot(async () => {
        starts.push(Date.now());
        return i;
      }),
    ),
  );
  assert.ok(starts[2] - starts[0] < 20);
});

test("high-priority sends use the reserved slot ahead of queued reads", async () => {
  const withSlot = makeRpcLimiter(2, 0, 1);
  const starts: string[] = [];
  const gates: (() => void)[] = [];
  const gate = () => new Promise<void>((r) => gates.push(r));

  const firstRead = withSlot(async () => {
    starts.push("read-0");
    await gate();
  });
  const queuedRead = withSlot(async () => {
    starts.push("read-1");
    await gate();
  });
  await sleep(10);
  assert.deepEqual(starts, ["read-0"]); // normal reads stop at concurrency-reserve

  const send = withSlot(async () => {
    starts.push("send");
    await gate();
  }, 1);
  await sleep(10);
  assert.deepEqual(starts, ["read-0", "send"]); // jumped the queued normal read

  gates[1]?.(); // finish the send: the reserved slot is not enough for read-1
  await sleep(10);
  assert.deepEqual(starts, ["read-0", "send"]);
  gates[0]?.(); // finish read-0, allowing the queued read into the normal lane
  await sleep(10);
  assert.deepEqual(starts, ["read-0", "send", "read-1"]);
  gates[2]?.();
  await Promise.all([firstRead, queuedRead, send]);
});

test("calls that fail mid-drain do not strand the remaining waiters", async () => {
  const withSlot = makeRpcLimiter(2);
  let inFlight = 0;
  let maxSeen = 0;
  const done: number[] = [];
  const tasks = Array.from({ length: 10 }, (_, i) =>
    withSlot(async () => {
      inFlight++;
      maxSeen = Math.max(maxSeen, inFlight);
      await sleep(2);
      inFlight--;
      if (i % 3 === 0) throw new Error(`fail-${i}`);
      done.push(i);
      return i;
    }),
  );
  const settled = await Promise.allSettled(tasks);
  assert.equal(settled.filter((s) => s.status === "rejected").length, 4);
  assert.deepEqual([...done].sort((a, b) => a - b), [1, 2, 4, 5, 7, 8]);
  assert.equal(maxSeen, 2);
});

// ------------------------------------------------ rate-limit retry helpers

test("isRateLimitError matches the gateway's 429 phrasings", () => {
  assert.ok(
    isRateLimitError(
      new Error("ContractFunctionExecutionError: Request exceeds defined limit"),
    ),
  );
  assert.ok(isRateLimitError(new Error("HTTP request failed. Status: 429")));
  assert.ok(isRateLimitError(new Error("RpcRequestError: rate limit -32005")));
  assert.ok(isRateLimitError(new Error("too many requests")));
  assert.ok(!isRateLimitError(new Error("execution reverted")));
  assert.ok(!isRateLimitError(new Error("network timeout")));
  assert.ok(!isRateLimitError("plain string"));
});

test("isIdempotentRpcMethod only excludes eth_send*", () => {
  assert.ok(isIdempotentRpcMethod("eth_call"));
  assert.ok(isIdempotentRpcMethod("eth_getBlockByNumber"));
  assert.ok(isIdempotentRpcMethod("eth_estimateGas"));
  assert.ok(isIdempotentRpcMethod(undefined));
  assert.ok(!isIdempotentRpcMethod("eth_sendRawTransaction"));
  assert.ok(!isIdempotentRpcMethod("eth_sendTransaction"));
});

test("rateLimitBackoffMs grows exponentially and stays bounded", () => {
  for (let i = 0; i < 8; i++) {
    const base = 150 * 2 ** i;
    for (let j = 0; j < 20; j++) {
      const ms = rateLimitBackoffMs(i);
      assert.ok(ms >= base && ms < base + 100, `attempt ${i}: ${ms}ms`);
    }
  }
});

test("runWithRateLimitRetry retries 429s and resolves", async () => {
  let calls = 0;
  const v = await runWithRateLimitRetry(
    async () => {
      calls++;
      if (calls < 3) throw new Error("Request exceeds defined limit");
      return "ok";
    },
    { retries: 3 },
  );
  assert.equal(v, "ok");
  assert.equal(calls, 3);
});

test("runWithRateLimitRetry is bounded — gives up after the budget", async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      runWithRateLimitRetry(
        async () => {
          calls++;
          throw new Error("429 too many requests");
        },
        { retries: 2 },
      ),
    /429 too many requests/,
  );
  assert.equal(calls, 3); // initial + 2 retries
});

test("runWithRateLimitRetry does not retry non-rate-limit errors", async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      runWithRateLimitRetry(async () => {
        calls++;
        throw new Error("execution reverted");
      }),
    /execution reverted/,
  );
  assert.equal(calls, 1);
});

test("runWithRateLimitRetry never retries eth_send*", async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      runWithRateLimitRetry(
        async () => {
          calls++;
          throw new Error("Request exceeds defined limit");
        },
        { method: "eth_sendRawTransaction", retries: 5 },
      ),
    /exceeds defined limit/,
  );
  assert.equal(calls, 1);
});

// ----------------------------------------------------- parseEvalConcurrency

test("parseEvalConcurrency: sane integers pass through", () => {
  assert.equal(parseEvalConcurrency("6"), 6);
  assert.equal(parseEvalConcurrency("1"), 1);
  assert.equal(parseEvalConcurrency("25"), 25);
  assert.equal(parseEvalConcurrency(" 8 "), 8);
});

test("parseEvalConcurrency: malformed/non-finite values fall back to 6", () => {
  for (const raw of ["abc", "NaN", "Infinity", "-Infinity", "", "   "]) {
    assert.equal(parseEvalConcurrency(raw), 6, `raw=${JSON.stringify(raw)}`);
  }
  assert.equal(parseEvalConcurrency(undefined), 6);
});

test("parseEvalConcurrency: clamps non-positive and floors fractions", () => {
  assert.equal(parseEvalConcurrency("0"), 1);
  assert.equal(parseEvalConcurrency("-5"), 1);
  assert.equal(parseEvalConcurrency("0.4"), 1);
  assert.equal(parseEvalConcurrency("8.9"), 8);
  assert.equal(parseEvalConcurrency("3.0"), 3);
});

// ------------------------------------------------------------------ attempt

test("attempt wraps success as { ok, value }", async () => {
  assert.deepEqual(await attempt(Promise.resolve(7)), { ok: true, value: 7 });
});

test("attempt wraps rejection as { ok: false, err } without throwing", async () => {
  const out = await attempt(Promise.reject(new Error("rpc down")));
  assert.equal(out.ok, false);
  if (!out.ok) assert.match(String(out.err), /rpc down/);
});

test("attempt preserves non-Error rejections", async () => {
  const out = await attempt(Promise.reject("plain string"));
  assert.deepEqual(out, { ok: false, err: "plain string" });
});
