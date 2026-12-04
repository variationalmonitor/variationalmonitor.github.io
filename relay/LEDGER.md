# The relay keeps the token's ledger (design note, spec 48; approved 4 Dec 2026 with six amendments, being built on `relay4`)

The object already gets every transfer and claim once, in order. It applies each to tables in its own SQLite and sends
finished figures, in place of the hourly indexer and the browser's replay. EDGE, from the rehearsal's cached logs: day
one 187,526 transfers (92,398 claims, 96,495 addresses); fourteen days 529,195 transfers, 236,343 addresses; busiest
300 blocks 27,683 transfers.

## 1. Tables, counters, transitions

Amounts are integer base units (BigInt in JS, TEXT in SQLite): exact thresholds, no drift with summation order.

- `addr(a PK, bal, claimed, inn, sent, locked, ex, pool, kind, hour, bal_hour_start)`, indexed on `bal` and `claimed`.
  The flows are the reader's (`contrib()`); `kind` is wallet, contract, pool, vesting (with beneficiary), published
  exchange, learned deposit or unknown.
- `pending(dest, sender, amount)`, indexed on `dest`: recipients' tokens sent to an address not yet classified.
- `xfer(from, block, idx, to, amount)`, indexed on `(from, block)`: the wallet lookup's transfers out.
- `bal_h(a, hour, bal)`: an address's balance at the start of each hour it changes in (24-hour and 7-day changes).
- `series_h` (hourly claimed, held, holders, joined, left), `venues_m` (1,440 minutes to exchanges and DEXs), and
  `meta`: counters and the chain cursor, written in the same transaction as each batch of logs.

**Counters, never recomputed by scanning:** recipients and claimed with the median (an order-statistic structure in
memory, rebuilt from the `claimed` index on start); held, locked, exchange, pool, elsewhere; exited (held plus locked
under 0.1% of the claim); allocation bands with what each still holds; holders (balance over 1e-6), balance bands,
joined and left; to exchanges and DEXs over 24 hours; burned (tokens, and USD at the moment's price); the 100 largest
wallets' share (no code, not an exchange; re-ranked from the `bal` index at most every 10 s).

**Per transfer:** read both rows, take each one's split before and after, apply the differences to every counter,
write both rows. The batch commits with the cursor in one synchronous block.

**Easy to get wrong:**
- **Crossing 0.1% either way.** Tokens coming back lower `moved` (sent minus received), so held rises and a recipient
  can un-exit. Exited comes from the before and after split of both rows on every transfer.
- **A deposit address learned after it received tokens** (rule b). When `dest` forwards to a published exchange
  address, every `pending` row for it raises its sender's `ex` (held unchanged), the rows are deleted, and later
  transfers to it count as exchange.
- **A claim paid straight into a vesting contract.** The reader credits the contract, not its beneficiary; the relay
  must do the same to agree. Crediting the beneficiary would be the owner's call. `locked` arises only when a
  recipient sends to a vesting contract it owns.
- **A burn:** sent and elsewhere for the sender, burned rises, and the zero and `0x…dead` addresses are never holders.
- **A transfer to self:** `sent` and `inn` rise together and nothing moves; apply both sides.
- **Classification needs the chain** (a pool answers `token0`, a vesting contract its owner, a wallet has no code). It
  is looked up lazily, 100 to a batch, only for recipients' destinations and top-holder candidates; until it is known
  the transfer waits in `pending`.

## 2. Costs against Cloudflare's limits

- **Rows written: about 8 per transfer.** Two address rows, two `bal` index entries, one `claimed` entry on a claim,
  up to two lazy hourly balances, and `xfer` with its index (each index entry counts, by D1's rule, which Durable
  Object SQLite follows). That is about 185,000 rows in EDGE's busiest hour, 1.5 million on day one and 4.5 million in
  fourteen days, plus about 17,000 a day for `meta`.
- **Without the $5 plan** the 100,000 rows a day run out about 35 minutes into a launch like EDGE's. Then every write
  fails: the ledger, the relay's state save and `setAlarm` (billed as a row), so the whole relay stops, not only the
  ledger. Paid includes 50 million a month, so the fortnight costs $0.
- **Rows read:** about 3 per transfer (0.6 million on day one), the two top-100 lists every 5 s (3.5 million a day) and
  an hourly invariant scan (236,000 rows). That is borderline against Free's 5 million a day and nothing against
  Paid's 25 billion a month.
- **Storage at fourteen days: about 160 MB.** `addr` with its indexes about 60 MB, `xfer` about 70 MB, `bal_h` about
  30 MB. That is under the 1 GB per Free object and inside Paid's 5 GB-month.
- **CPU:** at the busiest hour a 5 s poll carries about 32 transfers, about 260 statements and 3 to 6 ms. A catch-up
  (4 ranges of 500 blocks) can carry 30,000, so apply at most 3,000 a tick with the cursor committed per block. The
  documented limit is 30 s an invocation; the docs are unclear for the Free plan (30 s on the Durable Objects page,
  while its FAQ points to Workers' 10 ms).
- **Snapshot: about 45 KB (14 KB gzipped)**, then diff frames of a few hundred bytes. Figures 3 KB, bands 2 KB, top
  100 recipients and holders 30 KB, fourteen days of hourly series 12 KB. Today: 328 KB, plus 44 MB of wallet files,
  plus up to 18 MB of events to replay.
- **Redeploy or eviction: next to nothing.** SQLite stays, and the cursor commits with the ledger, so nothing is
  applied twice or skipped. On start: `meta`, the median from the `claimed` index (about 100,000 rows, 0.2 s), the
  two lists. No chain re-read, and readers reconnect to finished figures.
- **Rebuild** from the facts' `from_block`, resumable from the cursor, about 1 request a second. A range is taken only
  when two endpoints return the same number of logs, empty included; otherwise halve it and ask a third. EDGE's day
  one is about 200 requests and 4 minutes (plus 15 to 30 s of CPU over ticks); fourteen days about 800 requests and
  15 minutes. With `from_block` set to the distributor's funding block, launch day never rebuilds.

## 3. What the page must change (for the page builder)

1. **Remove the token half of `Ledger`:** `index`, the token part of `transfer`, `reband`, `learnDeposit`, `toVenues`
   and `venuesAt`, `size`, `claimRow`, `topRows`, `claims`, the genesis part of `write`, `contrib`, `tier2`,
   `baseWatch` for holders, the transfer buffer and `learnToken`'s replay. Stop loading the recipients file and the
   256 wallet files. Keep the ticker, klines, `netBuy`, venues and the treasury.
2. **Read** from the snapshot `lg` (figures: `{block, ts, genesis, did, bands, holders, burn}`, in today's shapes),
   `lgl` (top recipients with their 24-hour change, top holders with their 7-day change) and `lgs` (hourly series).
   `d` frames carry changed parts of `lg` and closed points of `lgs`. `Latest claims` keeps reading events.
3. **Wallet lookup:** `GET /live/wallet/<address>` returns `{row, out: last 20 transfers out}` or 404, cached 10 s.
   The rehearsal uses `/live/r/<secret>/wallet/<address>`.
4. **Fallback:** the hourly publish job writes `var_live.json` from `/live/state.json`, figures only. A failure keeps
   the old file and never holds the build. The page reads it while its socket fails.
5. **Agreement test:** relay figures at EDGE's day-one and day-fourteen blocks against an unrounded reader base.

## 4. Risks and rehearsals

- **The one wallet off in `Recipients that exited`.** The recipients file rounds flows to 1e-4 (said in
  `site/js/varlive.js` `index()`), which moves a recipient sitting on the 0.1% line. An exact relay differs from a
  rounded reader by exactly such wallets. The fix is to compare against unrounded flows.
- **Silent divergence** (a range missed or applied twice: wrong figures for everyone, no error) is the one I would
  least like to meet on launch day. Against it: two-endpoint agreement per range, cursor and ledger in one commit, a
  check each poll that the last applied block's hash still stands, and an hourly alert check (balances sum to supply
  less burned, claimed equals the distributor's outflow, its `balanceOf` matches).
- **Classification lag:** a pool found late re-files `pending` rows, moving the figures once, correctly.
- **A reorg deeper than Ethereum's 2-block hold:** caught by the hash check, repaired by a rebuild from an hourly
  checkpoint.
- **One object does everything:** venues, ledger and frames. The per-tick cap keeps frames flowing.

**Rehearse:** EDGE's day one at 60x against the exact reader at both blocks; an eviction mid-batch; a stub endpoint
that answers ranges empty or short; a timed rebuild from the first block; two hours on Cloudflare's rehearsal object
with ENA, reading rows and CPU from the dashboard.

## 5. With three days

**Keep:** every figure on the four pages, both lists, the hourly series, the wallet row, the hourly invariant check,
the deposit rule and classification (without them `Sent to an exchange` and `Locked in vesting` are wrong).

**Cut:** the `xfer` table (the lookup links to the explorer instead: 2 rows a transfer and 70 MB saved); top holders'
7-day change (24 hours only); a rebuild tool beyond resuming (start from the funding block); the day-fourteen
agreement (day one only).
