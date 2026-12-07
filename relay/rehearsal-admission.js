// Upstream work shared with the public Treasury. An affected private rehearsal yields until independently
// verified public blocks advance again, then tries a normal-size turn in the interval after a public advance.
const YIELD_AGE_MS = 32000;
const STALE_MS = 55000;
const RECOVERY_AGE_MS = 25000;
const PROBE_MS = 5000;
const PRESSURE_MS = 10000;
const QUIET_AGE_MS = 15000;

export class RehearsalAdmission {
  constructor(saved, changed = () => {}) {
    const quiet = saved?.mode === "yielding" && Number.isSafeInteger(saved.block) && saved.block === saved.quietBlock;
    const yielding = saved?.mode === "yielding" && Number.isSafeInteger(saved.block) && Number.isSafeInteger(saved.ts) &&
      (quiet || Number.isSafeInteger(saved.badAt));
    const restricted = saved?.mode === "holding" || saved?.mode === "probing" || yielding;
    this.mode = yielding ? "open" : restricted ? saved.mode : "waiting";
    this.block = restricted && Number.isSafeInteger(saved.block) ? saved.block : null;
    this.ts = restricted && Number.isSafeInteger(saved.ts) ? saved.ts : null;
    this.badAt = restricted && Number.isSafeInteger(saved.badAt) ? saved.badAt : null;
    this.checkedAt = restricted && Number.isSafeInteger(saved.checkedAt) ? saved.checkedAt : null;
    this.failedChecks = restricted && Number.isSafeInteger(saved.failedChecks) ? saved.failedChecks : 0;
    const maximum = this.mode === "holding" ? 2 : 4;
    this.advances = restricted && Number.isInteger(saved.advances) && saved.advances >= 0 && saved.advances < maximum ? saved.advances : 0;
    this.until = 0;
    this.turn = null;
    this.pressure = [];
    this.quietBlock = quiet ? saved.quietBlock : null;
    this.awaitingBlock = (this.mode !== "probing" && !yielding) || saved.awaitingBlock !== false;
    this.changed = changed;
  }

  snapshot() {
    const mode = this.mode === "open" && (this.quietBlock !== null || this.badAt !== null) ? "yielding" : this.mode;
    return mode === "waiting" || mode === "open" ? null : { mode, block: this.block, ts: this.ts, badAt: this.badAt,
      checkedAt: this.checkedAt, failedChecks: this.failedChecks, advances: this.advances, quietBlock: this.quietBlock, awaitingBlock: this.awaitingBlock };
  }

  setMode(mode) {
    const was = this.mode;
    if (was === mode) return;
    this.mode = mode;
    if (was !== "waiting" || mode !== "open") this.changed();
  }

  throttle(host, now) {
    this.pressure = this.pressure.filter(x => x.at > now - PRESSURE_MS);
    // Four recent responses across two physical hosts show more than a single saturated connection.
    // Bound retained observations even when many concurrent requests each fail.
    if (this.pressure.length === 12) this.pressure.shift();
    this.pressure.push({ host, at: now });
  }

  pressured(now) {
    const recent = this.pressure.filter(x => x.at > now - PRESSURE_MS);
    return recent.length >= 4 && new Set(recent.map(x => x.host)).size >= 2;
  }

  hold() {
    if (this.mode === "holding") return;
    this.awaitingBlock = true;
    this.setMode("holding");
    this.advances = 0;
    this.until = 0;
    this.turn = null;
  }

  verified() {
    if ((this.mode !== "open" && this.mode !== "probing") || !this.awaitingBlock) return;
    this.awaitingBlock = false;
    this.changed();
  }

  update(now) {
    if (this.ts === null) return;
    const age = now - this.ts * 1000;
    if (age >= STALE_MS || (age >= 36000 && this.failedChecks >= 2)) this.hold();
  }

  resetCheck() {
    this.checkedAt = null;
    this.failedChecks = 0;
  }

  observe(now, head = null, healthy = false, check = null) {
    if (head !== null && this.checkedAt !== null &&
        (!check || check.at < this.checkedAt || (check.at === this.checkedAt && check.fails !== this.failedChecks))) {
      this.update(now);
      return;
    }
    if (head !== null && this.block !== null && (head.n < this.block || head.ts < this.ts)) { this.hold(); this.advances = 0; }
    const advanced = head !== null && (this.block === null || head.n > this.block);
    if (advanced && healthy && this.quietBlock !== null) { this.quietBlock = null; this.changed(); }
    if (head !== null) { this.block = head.n; this.ts = head.ts; }
    if (check && (this.checkedAt === null || check.at > this.checkedAt)) {
      this.checkedAt = check.at;
      this.failedChecks = check.fails;
    }
    if (healthy && advanced && this.badAt !== null) {
      this.badAt = null;
      this.changed();
    }
    if (!healthy) {
      if (this.badAt === null) {
        this.badAt = now;
        if (this.mode === "open") this.changed();
      }
      this.advances = 0;
      if (this.mode === "probing") this.hold();
    }
    this.update(now);
    if (!advanced || !healthy || now - head.ts * 1000 > RECOVERY_AGE_MS) return;
    if (this.mode === "waiting") { this.setMode("open"); return; }
    if (this.mode === "open") return;
    this.advances++;
    if (this.mode === "holding" && this.advances >= 2) { this.setMode("probing"); this.advances = 0; }
    if (this.mode === "probing") {
      if (this.advances >= 4) { this.setMode("open"); return; }
      this.until = now + PROBE_MS;
      this.turn = null;
    }
  }

  allowed(now, tick, use = false) {
    this.update(now);
    if (this.mode === "open") {
      if (this.quietBlock === null && now - this.ts * 1000 >= QUIET_AGE_MS && this.pressured(now)) {
        this.quietBlock = this.block;
        this.changed();
      }
      return !this.softYield(now);
    }
    if (this.mode !== "probing" || now >= this.until || (this.turn !== null && this.turn !== tick)) return false;
    if (use) this.turn = tick;
    return true;
  }

  softYield(now) {
    return this.quietBlock !== null || this.badAt !== null || now - this.ts * 1000 >= YIELD_AGE_MS;
  }

  refreshFirst(now, tick) {
    if (this.mode === "open") return this.softYield(now);
    return this.mode !== "probing" || now >= this.until || (this.turn !== null && this.turn !== tick);
  }
}
