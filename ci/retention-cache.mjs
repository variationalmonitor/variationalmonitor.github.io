// Authenticated encryption for payout-owner state kept in a GitHub Actions cache.
// The relay-provided key is read from stdin. Input and output paths never contain the key.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";

const [mode, source] = process.argv.slice(2);
const MAGIC = Buffer.from("VM-GENESIS-RETENTION\0v1");
const MAX_BYTES = 32 * 1024 * 1024;
const key = readFileSync(0);
try {
  if (key.length !== 32 || statSync(source).size > MAX_BYTES) throw new Error();
  const input = readFileSync(source);
  if (mode === "encrypt") {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(MAGIC);
    const data = Buffer.concat([cipher.update(input), cipher.final()]);
    process.stdout.write(Buffer.concat([MAGIC, nonce, cipher.getAuthTag(), data]));
  } else if (mode === "decrypt") {
    const n = MAGIC.length;
    if (!input.subarray(0, n).equals(MAGIC) || input.length < n + 28) throw new Error();
    const decipher = createDecipheriv("aes-256-gcm", key, input.subarray(n, n + 12));
    decipher.setAAD(MAGIC);
    decipher.setAuthTag(input.subarray(n + 12, n + 28));
    const decrypted = Buffer.concat([decipher.update(input.subarray(n + 28)), decipher.final()]);
    process.stdout.write(decrypted);
  } else {
    throw new Error();
  }
} catch {
  process.exitCode = 1;
}
