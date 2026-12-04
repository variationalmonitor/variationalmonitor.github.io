// A JSON-RPC endpoint for the relay's tests, answering from recorded logs (tests/relay-chain.test.mjs,
// tests/relay-docs.test.mjs). Not a test file itself.
const hex = (n) => "0x" + n.toString(16);

/** A JSON-RPC endpoint answering from recorded logs: heads, logs by address/topics/range, block times. */
export function recordedChain({ logs, head, headTs, times = {}, refuseOver = Infinity, calls = [], code = {}, hashes = null }) {
  const match = (l, f) => {
    if (f.address && l.address.toLowerCase() !== String(f.address).toLowerCase()) return false;
    const n = parseInt(l.blockNumber, 16);
    if (n < parseInt(f.fromBlock, 16) || n > parseInt(f.toBlock, 16)) return false;
    return (f.topics || []).every((t, i) => t === null || (Array.isArray(t) ? t.includes(l.topics[i]) : l.topics[i] === t));
  };
  const answer = ({ id, method, params }) => {
    calls.push(method);
    if (method === "eth_getBlockByNumber") {
      if (params[0] === "latest") return { id, result: { number: hex(head), timestamp: hex(headTs) } };
      // with `hashes` every block has a header and a hash (hashes[block], else one made from its number), which a test
      // may change to stand for a block replaced
      const t = times[params[0]];
      // (a block past this endpoint's head is not held yet: null, as a lagging endpoint answers)
      if (hashes) return { id, result: parseInt(params[0], 16) > head ? null : { number: params[0], timestamp: t ?? hex(headTs), hash: hashes[params[0]] || "0x" + parseInt(params[0], 16).toString(16).padStart(64, "0") } };
      return { id, result: t === undefined ? null : { number: params[0], timestamp: t } };
    }
    if (method === "eth_getLogs") {
      const f = params[0];
      if (parseInt(f.toBlock, 16) - parseInt(f.fromBlock, 16) + 1 > refuseOver) return { id, error: { code: -32005, message: "block range is too large" } };
      return { id, result: logs.filter((l) => match(l, f) && parseInt(l.blockNumber, 16) <= head) };
    }
    // an address in `code` has code ("0x6080", or its own `code`: an EIP-7702 delegation, say) and answers the calls it lists
    if (method === "eth_getCode") { const c = code[params[0]]; return { id, result: !c ? "0x" : typeof c.code === "string" ? c.code : "0x6080" }; }
    if (method === "eth_call") {
      const c = code[params[0].to];
      if (!c) return { id, error: { code: 3, message: "execution reverted" } };
      return { id, result: c[params[0].data] };
    }
    return { id, error: { code: -32601, message: "no such method" } };
  };
  return async (url, init) => {
    const body = JSON.parse(init.body);
    const out = Array.isArray(body) ? body.map(answer) : answer(body);
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  };
}

