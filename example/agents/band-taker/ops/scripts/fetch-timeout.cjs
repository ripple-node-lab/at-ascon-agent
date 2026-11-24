// Abort hung upstream RPC reads AND log each JSON-RPC method's latency so a
// deterministically hanging call can be identified from supervisor.log.
// Loaded via NODE_OPTIONS --require. viem issues reads through global fetch
// (undici); a request that never resolves would otherwise stall Promise.all
// in read.ts's snapshot() permanently.
const origFetch = globalThis.fetch;
const TIMEOUT_MS = Number(process.env.FETCH_TIMEOUT_MS || 20000);
if (typeof origFetch === "function" && typeof AbortSignal?.timeout === "function") {
  globalThis.fetch = (input, init = {}) => {
    const url = typeof input === "string" ? input : input?.url;
    if (!/ascon/.test(String(url))) return origFetch(input, init);
    let methods = "?";
    try {
      const body = init?.body;
      const s = typeof body === "string" ? body : body?.toString?.();
      const p = JSON.parse(s);
      methods = Array.isArray(p)
        ? p.length + "x:" + [...new Set(p.map((c) => c.method))].join(",")
        : p.method;
      const one = Array.isArray(p) ? (p.length === 1 ? p[0] : null) : p;
      if (one && one.method === "eth_call" && Array.isArray(one.params)) {
        const prm = one.params[0] || {};
        methods += " " + String(prm.to || "") + ":" + String(prm.data || "").slice(0, 10);
      }
    } catch {}
    const t0 = Date.now();
    // Always add our timeout: viem passes its own signal whose timer can
    // clear once headers arrive, leaving a stalled body read hanging. The
    // caller's signal still wins via AbortSignal.any.
    const signals = [AbortSignal.timeout(TIMEOUT_MS)];
    if (init.signal) signals.push(init.signal);
    const req = origFetch(input, { ...init, signal: AbortSignal.any(signals) });
    // Hard deadline on top of the abort: when undici's connection pool is
    // saturated by hung sockets, new requests queue and the abort signal is
    // not honored until they dispatch — observed as FAIL lines at 400-550s,
    // past the 480s staleness kill. Promise.race rejects at exactly
    // TIMEOUT_MS regardless of queue state; the orphaned socket still gets
    // the abort and closes whenever undici honors it.
    let timer;
    const raced = Promise.race([
      req,
      new Promise((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              Object.assign(new Error("hard fetch deadline"), {
                name: "DeadlineError",
              }),
            ),
          TIMEOUT_MS,
        ).unref();
      }),
    ]);
    // Drop the deadline timer as soon as the race settles so fast responses
    // don't leave a pending timer (and its unused DeadlineError) behind.
    const settled = raced.finally(() => clearTimeout(timer));
    settled.then(
      (r) =>
        process.stderr.write(
          `[rpc] ${methods} -> ${r.status} in ${Date.now() - t0}ms\n`,
        ),
      (e) =>
        process.stderr.write(
          `[rpc] ${methods} -> FAIL ${Date.now() - t0}ms ${e?.name || e}\n`,
        ),
    );
    return settled;
  };
}
