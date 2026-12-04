// MEXC's binary frames for a local run's stand-in (a preview's stub can speak MEXC as it speaks Bybit and Bitget): the
// protocol-buffers wrapper MEXC pushes (PushDataV3ApiWrapper: 1 channel, 3 symbol, 6 send time) around a miniTicker (309)
// or a one-minute kline (308), the field numbers relay/venues.js reads. Never part of the deployed relay.
//
//   import { mexcTicker, mexcKline } from "../relay/e2e/mexc_pb.mjs";
//   socket.send(mexcTicker({ symbol: "VARUSDT", price: 0.42, volume: 1234567.8, ts }));     // volume: 24-hour quote volume
//   socket.send(mexcKline({ symbol: "VARUSDT", start: minuteMs, o, h, l, c, amount, ts }));  // amount: the minute's quote volume

const enc = new TextEncoder();
function varint(n) {
  const out = [];
  let v = Math.floor(n);
  do { let b = v % 128; v = Math.floor(v / 128); if (v > 0) b |= 0x80; out.push(b); } while (v > 0);
  return out;
}
const key = (no, wire) => varint(no * 8 + wire);
const vfield = (no, n) => [...key(no, 0), ...varint(n)];
function bfield(no, bytes) { const b = bytes instanceof Uint8Array ? [...bytes] : bytes; return [...key(no, 2), ...varint(b.length), ...b]; }
const sfield = (no, s) => bfield(no, enc.encode(String(s)));

function wrap(channel, symbol, ts, no, body) {
  return Uint8Array.from([...sfield(1, channel), ...sfield(3, symbol), ...vfield(6, ts), ...bfield(no, body)]);
}

/** spot@public.miniTicker.v3.api.pb@<symbol>@24H: 1 symbol, 2 price, 7 volume (quote, 24 hours), 8 quantity (base). */
export function mexcTicker({ symbol, price, volume, quantity = 0, ts }) {
  const body = [...sfield(1, symbol), ...sfield(2, price), ...sfield(7, volume), ...sfield(8, quantity)];
  return wrap(`spot@public.miniTicker.v3.api.pb@${symbol}@24H`, symbol, ts, 309, body);
}

/** spot@public.kline.v3.api.pb@<symbol>@Min1: 1 interval, 2 window start (s), 3 open, 4 close, 5 high, 6 low, 7 volume
 *  (base), 8 amount (quote), 9 window end (s). */
export function mexcKline({ symbol, start, o, h, l, c, volume = 0, amount, ts }) {
  const s = Math.floor(start / 1000);
  const body = [...sfield(1, "Min1"), ...vfield(2, s), ...sfield(3, o), ...sfield(4, c), ...sfield(5, h), ...sfield(6, l), ...sfield(7, volume), ...sfield(8, amount), ...vfield(9, s + 60)];
  return wrap(`spot@public.kline.v3.api.pb@${symbol}@Min1`, symbol, ts, 308, body);
}
