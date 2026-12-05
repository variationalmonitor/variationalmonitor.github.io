// A venue socket as Cloudflare's runtime gives it (round 14): a fetch with `Upgrade: websocket` returns a Response whose
// `webSocket` stays tied to the request's signal. When that signal aborts, the socket is torn down at that moment,
// even if the handshake finished long before. The deployed 91af126 passed AbortSignal.timeout(10000) to that fetch, so
// every venue socket closed ten seconds after it was asked for: about 72 connects a venue in 19 minutes, every bar with
// `sides` 0. Every stand-in for an upgraded fetch in these tests honours the signal this way, so that cannot come back
// unseen.
export function cfSocket(init = {}, { onSend = () => {} } = {}) {
  const l = {};
  const s = {
    closed: null, sent: [],
    accept() {},
    addEventListener(t, fn) { (l[t] ||= []).push(fn); },
    send(m) { if (s.closed) throw new Error("closed"); s.sent.push(m); onSend(m, s); },
    close(code = 1000, reason = "") { if (s.closed) return; s.closed = { code, reason, by: "relay" }; },
    // the far end: a message, or its close
    emit(t, e) { for (const fn of l[t] || []) fn(e); },
    end(code = 1006, reason = "") { if (s.closed) return; s.closed = { code, reason, by: "venue" }; s.emit("close", { code, reason }); },
  };
  const sig = init && init.signal;
  if (sig) {
    const die = () => s.end(1006, "the request's signal aborted");
    if (sig.aborted) die(); else sig.addEventListener("abort", die);
  }
  return s;
}

/** The upgrade response for a stand-in fetch: rejects if the signal aborts before the handshake ends (`ms` later), else
 *  a 101 whose socket closes whenever the signal aborts later on. */
export function cfUpgrade(init, ms = 0, opts) {
  return new Promise((ok, no) => {
    const sig = init && init.signal;
    if (sig && sig.aborted) return no(sig.reason);
    const x = setTimeout(() => ok({ status: 101, webSocket: cfSocket(init, opts) }), ms);
    if (sig) sig.addEventListener("abort", () => { clearTimeout(x); no(sig.reason); });
  });
}
