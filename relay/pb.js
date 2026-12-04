// A minimal protocol-buffers reader, enough for MEXC's public spot stream (its only binary format). Decodes one message
// into {field number: [values]}: varints as Numbers (exact up to 2^53, which holds every timestamp it sends), lengths as
// Uint8Array (the caller decides whether a field is a string or a nested message). Fixed 32/64-bit fields are skipped.

export function fields(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const out = {};
  let i = 0;
  const varint = () => {
    let v = 0, mul = 1, byte;
    do {
      if (i >= b.length) throw new Error("protobuf: truncated varint");
      byte = b[i++];
      v += (byte & 0x7f) * mul;
      mul *= 128;
    } while (byte & 0x80);
    return v;
  };
  while (i < b.length) {
    const key = varint(), no = Math.floor(key / 8), wire = key % 8;
    let value;
    if (wire === 0) value = varint();
    else if (wire === 2) {
      const n = varint();
      if (i + n > b.length) throw new Error("protobuf: truncated field");
      value = b.subarray(i, i + n);
      i += n;
    } else if (wire === 1) { i += 8; continue; }
    else if (wire === 5) { i += 4; continue; }
    else throw new Error(`protobuf: wire type ${wire}`);
    (out[no] || (out[no] = [])).push(value);
  }
  return out;
}

const dec = new TextDecoder();
export const str = (f, no) => (f[no] && f[no][0] instanceof Uint8Array ? dec.decode(f[no][0]) : undefined);
export const num = (f, no) => (f[no] ? (f[no][0] instanceof Uint8Array ? +dec.decode(f[no][0]) : f[no][0]) : undefined);
