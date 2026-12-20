# AGENTS.md: Variational Monitor

Read this before changing anything. It describes the system as it runs on 1 Dec 2026. `README.md` is the public
description of the site; this file is for whoever changes the code.

## What is live

- https://varmonitor.xyz/ is the site: the second version, live since 23 Nov 2026 and served by Cloudflare under
  the owner's domain since 30 Nov 2026. The first address, https://variationalmonitor.github.io/, serves the same
  build until `forward.yml` has been run and forwards to the new one after that.
- `site/` is the page (plain ES modules, ECharts, cards driven by `site/js/catalog.js`). `pipeline/` builds the data
  files. `qa/gate.py` checks them and the rendered page. `ci/` holds the logic of the jobs.
- `public/`, `tools/`, `config/` and `data/` belong to the first version. Nothing live reads them. Do not build on them.
- The public repository's `main` is the code. Private repository `variationalmonitor/monitor-archive`, branch
  `data`, is the store (raw readings, sealed days, source caches and on-chain state). Only jobs write it. Both hosts
  serve the same generated public package.

## Private archive access

The public repository's `private-archive` Actions environment allows `main` only. Its secret
`VM_ARCHIVE_WRITE_TOKEN` is a fine-grained token with Contents read/write on the private archive only.
`ci/archive.py` scopes it to the archive HTTPS URL in the Git child environment and verifies the exact
fetch and push destination. The GitHub metadata check requires the exact repository ID and name and private
visibility. Temporary transport errors and HTTP 408, 500, 502, 503 and 504 can retry up to three metadata requests
within 30 seconds. A rate limit waits for GitHub's retry or reset hint only if it fits that budget. Confirmed
identity, visibility and access failures stop the operation. Failure diagnostics include the check stage, safe
status and attempt count. Keep Actions disabled on the private repository. The standby's Mac Git credential
and the recorder's read token are independent. Rotate them through their own credential stores.

`onchain/checkpoint/` holds the latest resumable index state after a passing numbers gate; `onchain/state/`
holds the periodic fallback and `onchain/seed/` the verified version and depth bootstrap files. The publishing
job restores checkpoint state from the private checkout. The public Actions cache is for dependencies.
Public gate artifacts and issues contain verdicts and counts. Detailed gate diagnostics stay in job scratch or
in the standby's local logs. The same public package is checked for both hosts, including the Mac path. Legacy
snapshots and state may remain in public Git history or old downloads. Recover an archive from an authenticated
clone and never restore from an old public deployment for a rollback.

During the cutover, drain old collector, publisher and restore runs through a recorded final UTC boundary and stop
the old Mac standby. Run the one-time authenticated import while those writers are quiet. Compare the final public
branch tip with the import marker and verify every boundary before enabling private writers. Check one captured
boundary, one publish, one recorder lookup and an authenticated restore on the private store. After those checks,
prevent creation of the old public ref, delete it, retire old public cache and artifact copies, and check that the
old Cloudflare archive URLs no longer serve data. Roll back to a site-only deployment if a site release fails.

## The jobs

- `tick.yml`: the collector, one short run per reading, started by a timer outside GitHub (see "The collector").
- `capture.yml`: the old collector, a loop that stayed alive for hours and restarted itself. Retired and disabled on
  25 Nov 2026; kept only for going back.
- `publish.yml`: builds the data files, runs the gate, deploys. It runs after every on-the-hour reading and on a push.
  If the gate fails nothing is deployed, the last good site stays up, and an issue labelled `qa-gate` opens.
  An issue labelled `report-alert` opens when a biweekly update is overdue or could not be fully read.
- The standby (`ci/standby.py`): a launchd agent on the owner's Mac that runs the collector's and the publish job's
  own code when GitHub runs neither, and only while the Mac is awake (see "The standby").
- `restore.yml`: by hand only. Brings home the readings the recorder took while the collector could not (see
  "The recorder").

## Rules that must not be broken

1. A push to `main` that touches `site/`, `pipeline/`, `qa/`, `ci/` or `publish.yml` builds, gates and deploys in
   about five minutes (a push also runs the layout-shift check; an hourly publish takes about three, and runs the push's
   full check too when its code has no recorded pass of it, `ci/full_check.py`). Run both test suites first. Never
   weaken a gate check to get a pass.
2. Never commit to `data` by hand; only the jobs write it, the standby included when GitHub runs no jobs. Never
   rewrite history on `main`.
3. Only the collector calls the Omni stats API (`ci/capture.py`), on GitHub or, when GitHub does not run it, in the
   standby on the owner's Mac. One exception: the recorder (`recorder/worker.js`) calls it once for a boundary, and
   only when the collector's reading of that boundary is not on `data` six minutes after it, or once when the owner
   sets its probe flag. Do not call it from tests, local scripts or new jobs: tests use stored readings and stubs.
   Never use Omni's private API and never work around its bot check.
4. No figures, series or names taken from another analytics provider's dashboard. Rebuild from primary sources.
   The one exception is files Variational's own team gives the owner: they are the venue's own data, not another
   provider's. This never extends to a third party's dashboard, even one built on Variational's data.
   The team's files remain sealed everywhere, including in the private archive and public site package. `main` holds them sealed (`pipeline/supplied/<source>/*.enc`, `pipeline/supplied/seal.py`) with
   a note in clear that holds no value from them; the clear copy is git-ignored. The key is the repository secret
   `VM_SUPPLIED_KEY` (the publish job's build and gate steps only) and, on the owner's Mac, the file
   `~/.config/variational-monitor/supplied.key` (mode 600; `VM_SUPPLIED_KEY_FILE` names another). Never print, log or
   commit it. Without the key the build stops; it never falls back to another source. `ci/confidential.py` keeps a clear
   team file and any key file out of the store's commit (`ci/datastore.py commit-push`) and out of the site's `/store/`
   copy (`ci/store_copy.py pack`), by name and by content, from the fingerprints in the clear notes (never the files).
5. No job that stays alive for hours or restarts itself, and no new `schedule:` trigger. A tick run waits about
   three minutes for its reading and exits. GitHub's own schedule fires about 2% of this repository's slots, so it
   is not a timer anyway.
6. Never write a token, key, account id or email address into the repository.
7. History of volume and open interest, per UTC day: from 17 Oct 2026 it is sealed from copies of the Omni stats
   API, a public relay's until 22 Nov 2026 (`pipeline/sources/relay.py`), the collector's after, and never restated
   from another source. From 24 Jan to 16 Oct 2026 it is the daily rows per market Variational's team gave the owner
   on 1 Dec 2026 (`pipeline/sources/variational.py`, source `variational`): archived readings of the same API, so the
   page calls them "Omni API"; the day is the sum of its rows, and our approximate days (12, 16, 25 Sep and 8 Oct
   2026) take their volume and open interest. Before 24 Jan 2026 (22 Jan aside, our own snapshot) daily volume is
   Variational's reported two-week total averaged per day and open interest the reported figure on report dates.
   DefiLlama is never a source of Omni's own volume or open interest (owner, 2 Dec 2026): it gives only the other
   venues' open interest (`peers_oi`). Nothing per market is estimated before 24 Jan 2026. Before the first TradFi listing
   (19 May 2026, `classify.first_tradfi`: the earliest TradFi `listed` date in `classification.json`) every market
   was crypto: crypto is the day's total and TradFi zero, whatever the total's source. CoinGecko is for token market data once the token trades. On Market Share it is also the source of the other
   venues' volume and open interest (owner, 30 Nov 2026), never of Omni's own figures, which stay on the site's series
   (`volume_daily.json`, `oi_daily.json`, `peers_oi.json`, the Omni snapshots) because CoinGecko left Omni's TradFi
   markets out on 44 days in 2026.
8. A workflow never pastes text a caller chooses (a dispatch's input, a field of the event) into a step's script. It
   goes through the step's `env` and the script quotes the variable; a reason outside the three known ones (`hourly`,
   `report`, `manual`) is never written anywhere. `tests/test_workflow_inputs.py` holds it for every workflow file. Why:
   until 4 Dec 2026 `publish.yml` pasted the dispatch's `reason` into two scripts, one of them in the step that holds
   `VM_SUPPLIED_KEY` (an outside audit's finding, fixed the same day), so whoever could start the workflow could have
   run commands with that key and the job's write access.

## Rules for anything a reader sees

- Minimum words. Explanations live only in the info popover of a card. No source lines on cards.
- A figure or chart has one home. Only Overview may repeat what another page shows.
- Never the middle dot character. No colons in card titles.
- "Gross revenue", not "spreads paid"; the popover says once that Variational reports it as spreads paid.
- Never a time axis with empty slots. Bars start at zero; line charts scale to the data.
- The site credit is "by Ponyo", with "Independent analytics, not affiliated with Variational" in the footer.
- An info popover says what the figure is, then how it is calculated, then any limit on coverage. Third person,
  about 50 words at most, the same words for the same thing on every card. Nothing about how the page or the pipeline
  works (no "your browser", "reading", "pull", "the site's own"). The owner's standard: professional, accurate,
  descriptive, concise.
- A figure backed out from another through an assumed relationship says "Implied" in its title, not only in the
  popover: gross revenue from the Protocol Treasury's collections (its share of each spread), FDV from Polymarket
  prices. Plain arithmetic on reported or observed figures (a ratio, a sum, an average, an annualised figure) does
  not. One exception, the owner's decision on 4 Dec 2026: Overview's `Gross revenue` (`ov.revenue`) draws the daily
  figure implied from the treasury's collections and keeps the title `Gross revenue` ("the chart title should be kept
  gross revenue and you verify it with the biweekly reports in the backend, cuz 1) i want daily updates on revenue
  and 2) its basically very accurate"). Its info text says what the title does not; every other card keeps
  "Implied" (`fin.daily`, the three per-account cards).
- Navigation names in Title Case, card titles in sentence case. Figures in one colour: the currency sign and the
  magnitude suffix are never toned differently from the digits.
- No icons beside navigation items, no countdown to the next update, no video, no sentence under a card title. The
  navigation logo is the owner's 17 Dec 2026 choice, the official blue mark with "Variational Monitor" in
  Inter on one line. Any change requires the owner's approval.
- Two tiles or chart headlines on one page never print the same figure: one measure printed twice, under two
  definitions that are the same number by construction (a tile adding a column up, a chart headline reading the last
  point of its running total), blocks the gate. The rendered check reads the text and the unrounded value each
  printed figure carries (`card.js` sets `data-value` and `data-unit` on `.hl-v`; a waterfall's bar ends keep theirs in
  its model): the same text with values agreeing to the cent (a share or a ratio to the four decimals its files carry)
  blocks, and so does a figure with no value; the same text from different values only warns, "printed alike by
  chance" (`qa/residency.mjs`). Pairs are judged one by one (5 Dec 2026): when three cards print the same text, each
  pair blocks or warns on its own values. A figure printed with under three digits blocks when the two values agree and
  the value has three digits at that precision ($42 from 42.00 twice); counts and zeros under three digits warn. Two
  cards that measure nearly the same thing will collide sooner or later, so do not add the second one. There is one
  waiver, granted by the owner and listed in `qa/accept.json`: the on-chain and the reported Protocol Treasury holdings
  tiles. It covers that pair only: a third card equal to either blocks. A waiver is needed only for a blocking pair.
  Only the owner grants a waiver; never add one.
- Comparisons with other venues stay symmetric: no block of cards about a single rival, and no card whose only point
  is to check one source against another.
- The owner decides what is on the site. Nothing existing is removed, merged or replaced without his word, and a
  new card or a design change is shown to him as a preview before it ships.

## The collector (short runs since 25 Nov 2026)

Why: one job per reading is smaller and simpler than a job that never ends, and a failed run costs one reading,
not hours. It also uses about 3.5 minutes of runner time per reading in place of a runner held around the clock.

How it works:
- A Cloudflare Worker named `variational-monitor-timer` (`timer/worker.js`, `timer/wrangler.toml`) fires at minutes
  27 and 57 of every hour and asks GitHub to start `tick.yml`.
- The run waits for :00 or :30, takes one reading with the same code the loop uses (`ci/capture.py once`), commits
  it to `data`, asks `publish.yml` to run after an on-the-hour reading, and exits.
- The Worker holds one secret, `GITHUB_TOKEN`: a fine-grained token limited to this organisation with one
  permission, Actions read and write (start, stop and read workflow runs). It expires on 24 Nov 2027 and must be
  renewed before then. The owner sets it in the Cloudflare dashboard; it is not in this repository or on any disk
  here.
- The Worker has no public address. Its schedule and code are in `timer/`; `wrangler deploy` from that folder
  updates it. Its runs and errors show in the Cloudflare dashboard under Workers & Pages.
- A reading whose push to `data` fails is pushed again for up to 25 minutes after its boundary (`settle` in
  `ci/capture.py`). If it still is not on the branch the run ends red and that reading is lost.
- A tick run captures only when the repository variable `VM_CAPTURE` is exactly `tick` and no run of `capture.yml`
  is queued or in progress (`ci/tick_mode.sh`). Otherwise it is a shadow: it waits like a real run, calls nothing,
  writes nothing, and prints one line with its timing.

State: switched on 25 Nov 2026 at 03:00 UTC, after 28 shadow runs had matched the loop's timing. `VM_CAPTURE` is
`tick` and `capture.yml` is disabled. The loop took its last reading at 03:00 UTC; ticks have taken every reading
since 03:30 UTC and dispatch the hourly publish.

Going back to the loop: `gh variable delete VM_CAPTURE`; `gh workflow enable capture.yml`;
`gh workflow run capture.yml`, and only when no tick run is active.

`tick.yml`, `ci/capture.py`, `ci/datastore.py`, `ci/tick_mode.sh`, `timer/` and the repository variables
`VM_PUBLISH` and `VM_CAPTURE` decide whether readings are taken, and a missed reading is lost for good. Change them
only with tests and a rehearsal against a copy of the `data` branch, and say so in the commit message.

The comparison read (branch `exec-collector`, 2 Dec 2026; not switched on): the repository variable `VM_COMPARE`, passed
by `tick.yml` to `ci/capture.py once`. Unset or `off` (the default) leaves the tick exactly as it was. `shadow` reads
every market Omni shares with Hyperliquid or Lighter (`pipeline/capture_compare.py`: crypto perpetuals by symbol, the
pairs of `venues.json`, `compare_pairs.json` and `hl_pairs.json`'s TradFi perpetuals, at most 50 a group by Omni
volume) beside the venue panel, from the panel's own market lists, funding and marks, and logs one line (markets per
group, Hyperliquid requests and weight against its cap of 300 a reading, failures, Lighter books and funding, matched
samples, seconds, how long it held the tick, bytes it would write); it writes nothing. `on` also adds the samples
(`build_samples` rows at $1K, $100K and $1M, and one funding line per market; no books) to `compare/<day>.jsonl.gz`,
one gzip member per reading, which goes out in the reading's commit. It plans its markets at once and reads the venues
only once it has the Omni copy to pair with, as the nine are paired: the refresh's fresh copy when the refresh finds
one (`refresh(..., on_fresh=)` hands it over right before its sampler starts, adding no Omni request), else the tick's
own reading as soon as the refresh rule does not fire or gives up (`release_compare`). On 2 Dec 2026 the shadow paired
with the first reading, 43 to 77 s stale, and matched 4 of 324 Hyperliquid samples. The tick waits for it at most 10 s
after that hand-over (`BUDGET_S`); it never raises into the tick and never changes the reading, the nine samples, the
capture log entry or summary line or the exit code (`tests/test_capture_compare.py` checks all three modes, a failure,
an overrun, a read that cannot start, a refused Lighter websocket and a stale first reading the refresh replaces, byte
for byte). Its Hyperliquid books are capped at 300 weight a reading, a quarter of the 1200 a minute an IP may spend; the
tick's own books and panel come on top (about 80 and 240). Lighter, beside Hyperliquid: one websocket on the read-only
path `/stream?readonly=true` (Lighter's documented connection for restricted regions; the plain `/stream` answered
HTTP 400 on GitHub's runners on every reading, so the nine pairs' Lighter books there have always come by REST;
`lighter.ws_books`, the nine pairs' socket, connects on the same path, with its REST fallback unchanged), an
order_book subscription per market and one market_stats subscription; for what it does not deliver, REST
orderBookOrders, the largest markets by Omni volume first, at most 20 a reading (`LT_REST_CAP`, the rest left out and
counted in the line), and one funding-rates request when no market_stats came. Lighter allows a Standard account 60
requests per rolling minute per IP: the rest of the tick sends at most 23 (nine-pair capture 11, its refresh 11, panel
1), this read at most 22. Over REST `lighter_funding` (the last payment) is null and `lighter_funding_next` (Lighter's
estimate of the next payment, which is what funding-rates gives) is filled; the websocket fills both. The standby never
runs it (its children do not get the variable). Switch: `gh variable set VM_COMPARE --body shadow`, later `on`; back:
`gh variable delete VM_COMPARE`.

## The standby (1 Dec 2026)

Why: GitHub flagged the owner's other organisation without notice and its jobs simply stopped, while the repository
could still be read. If that happens here the readings and the hourly build stop. The owner's Mac takes over, best
effort: a laptop sleeps for hours, so it is correct while awake and silent otherwise.

What it is: `ci/standby.py`, started by a launchd agent at minutes 8, 27, 38 and 57 (local time, the same minutes in
UTC on a whole-hour time zone). Everything lives in `~/variational-monitor-standby`: `code/` (its own clone of `main`,
moved to `origin/main` at the start of each run), `store/` (a depth-1 clone of the private archive's `data`),
`mode`, `state.json`,
`standby.log` (plain lines with UTC times, rotated at 2 MB) and `output/` (the last full output of each step). It
never touches the owner's working checkout.

When it acts:
- NORMAL. At :08 and :38 it judges the boundary just passed. GitHub is quiet when the live site answers, no `tick.yml`
  run for the boundary reached in progress or completed (a run still queued after 8 minutes, a `startup_failure`, or a
  hidden or unreachable organisation count as not started), the boundary's snapshot is not on `origin/data`, and no
  `publish.yml` run started since the boundary (a failed gate on GitHub is not quiet). Not quiet: one log line. Quiet:
  TAKEOVER, a notification, a catch-up. When `gh` cannot be used on the Mac, nothing is judged. At :27 and :57 it exits.
- TAKEOVER. At :27 and :57, a minute before the boundary, it asks whether GitHub's tick run for it has started; if so
  it does nothing. Otherwise it runs `ci/tick_mode.sh` and `ci/capture.py once --no-push`, commits the reading in
  `store/` and pushes it, and after an on-the-hour reading builds, gates (page render; `--no-shift` only for code with a
  recorded pass of the full page check in `store/`, else the full check, `ci/full_check.py`) and deploys to
  Cloudflare with the store copy on a pass. At :08 and :38 it catches up when the site lacks the last on-the-hour
  reading or the boundary just passed has no snapshot: `ci/recorder.py restore` first once the recorder is on `main`
  with its KV namespace id, a late reading only within 10 minutes of the boundary, then build, gate, deploy. Back to
  NORMAL, with a second notification, when GitHub's tick runs succeeded for two boundaries in a row.
- Every run holds a lock and stops at a hard deadline 26 minutes after its boundary, a minute before the next tick.
  A push that GitHub refuses leaves the commits in `store/`; the next run pushes them, and lays them onto the branch's
  new tip through `ci/datastore.py commit-push` when it moved meanwhile.
- Before its first git command in `code/` or `store/`, a run removes the lock files a git process cut short left in
  that clone's `.git/` (`shallow.lock`, `index.lock`, `HEAD.lock`, any `*.lock` under `refs/` and the like) and logs
  which: only while it holds the lock, only in those two clones, in SHADOW too. On 1 Dec 2026 a `shallow.lock` left by
  a run stopped after the Mac slept made every depth-1 fetch of `data` fail for 7.6 hours.
- Not as on GitHub: no `qa-gate` or `report-alert` issue; Cloudflare only, with wrangler's own login on the Mac
  (`ci/cf_deploy.py --login`; the account id comes from `wrangler whoami` at run time and is never written); the
  installed Chrome for the page checks. `WORKFLOW_STEPS` in `ci/standby.py` lists every step of `tick.yml` and
  `publish.yml` and what the standby does with it, and `tests/test_standby.py` fails when a workflow changes without
  it. Change the standby only with its tests and a `rehearse`.

The standby uses the Mac's `gh` login through Git's credential helper for archive fetches and pushes.
Keep `code/` on the public repository. Before switching an existing standby, stop its launchd agent and check
`ci/standby.py status` for pending commits. Preserve the current store and its `refs/standby/base`; change only the
store clone's origin fetch URL and remove any separate push URL after verifying the private archive. Start the
revised standby in SHADOW, check archive access, rehearse the build without deploy, then arm it.

Commands, from a checkout of `main` that has it:

    bash ci/standby/install.sh                    folders, clones, the agent loaded in SHADOW mode
    /usr/bin/python3 ~/variational-monitor-standby/code/ci/standby.py status
    /usr/bin/python3 ~/variational-monitor-standby/code/ci/standby.py arm        live; disarm goes back to SHADOW
    /usr/bin/python3 ~/variational-monitor-standby/code/ci/standby.py rehearse   build and gate now; --deploy deploys
    bash ci/standby/install.sh uninstall          the agent removed, the folders kept

SHADOW makes every decision and logs what it would do; it never takes a reading, commits, pushes, deploys or
notifies. `arm` and `disarm` put the state back to NORMAL.

State: installed on the owner's Mac on 1 Dec 2026 at 07:16 UTC. Its first launchd run (07:38 UTC) judged GitHub not
quiet from a completed tick run and the snapshot on `origin/data`, which shows `gh` and git work under launchd. One
rehearsal with a deploy passed at 07:41 UTC (build 22 s, gate PASS, deploy 9 s with wrangler's own login; the live
site then carried that build). Armed (LIVE) at 07:42 UTC. Not seen yet: a real takeover, a reading taken on the Mac,
a push to `data` that GitHub refuses, the notification. wrangler's login on the Mac can lapse; a deploy then fails,
is logged, and the site stays on its last build until `wrangler login` is run again.

## The recorder (1 Dec 2026)

Why: the collector and the hourly build run on GitHub. If GitHub stops running this organisation's jobs, readings
stop. The build can catch up later; a missed reading cannot. The recorder takes the reading when the collector did
not, on Cloudflare's Free plan, and touches none of the collector's files.

How it works:
- A Cloudflare Worker named `variational-monitor-recorder` (`recorder/worker.js`, `recorder/wrangler.toml`) fires at
  minutes 6 and 36. It has no public address. It uses the Worker secret `VM_ARCHIVE_READ_TOKEN`, a fine-grained
  GitHub token with Contents read on `variationalmonitor/monitor-archive` only, to check each candidate snapshot
  with an authenticated HEAD request. A present reading suppresses the backup. After all candidates return 404 it
  checks the authenticated `data` ref. An accessible ref with no reading, a network timeout, rate limit or server
  failure allows one backup reading. A missing, rejected or unauthorized credential or a hidden `data` ref fails
  the run before any Omni call. A GitHub outage reported as a 404 for the ref also stops the backup until access
  returns. The Worker downloads no archived readings.
- When missing: one GET of `STATS_URL`, under its own name (`User-Agent: variational-monitor-recorder
  (+https://varmonitor.xyz)`). It never passes for the collector's curl or for a browser: if the API refuses it, it is
  not to be disguised (rule 3), and the owner asks the team. A 200 body is kept as it came (no parsing, no compression)
  in the KV namespace bound as `RECORDS`, keyed by the UTC minute its response ended, with its boundary, start and end
  time, status and size, for 30 days. Any other answer stores nothing and logs one line. Nothing is retried.
- A call from the Worker carries Cloudflare's `CF-Worker` header, which names the zone that owns the Worker, so the
  API's operator can see where it comes from (Cloudflare documents the value for a Worker on a route, `varmonitor.xyz`
  here, but not for one without a route, as this one is).
- Its log lines are in the dashboard (Workers Logs, 3 days); a failed KV write fails the run.
- Cost on the Free plan: the account's third cron trigger of five; at most 48 KV writes a day of 1,000, and one KV
  read a run for the probe flag; a reading is about 400 KB unpacked, so 30 days without the collector would hold
  about 580 MB of the 1 GB.

The probe, to show once that the API answers the Worker: from `recorder/`, `wrangler kv key put probe 1 --binding
RECORDS --remote`; after the next :06 or :36, `wrangler kv key get probe-result --binding RECORDS --remote --text`.
That run clears the flag, then makes its one call whether or not the collector's snapshot is there, and writes the
time, status, byte count, content-type and content-encoding (never the body). A missing reading is still recorded
from that call.

Bringing readings home: after an outage, `gh workflow run restore.yml` between minutes 06 and 22 or 36 and 52.
The backup reader accepts the main-only restore workflow's short-lived GitHub Actions identity and reads saved
Recorder backups from its sole KV binding. `-f dry_run=true` reads and validates missing backups without touching
the archive. When every saved reading is already covered, it validates one retained body if there is one. The
public workflow shows counts only. A zero `would write` and zero `sampled` run did not validate any body.
For every recorded reading whose boundary has no snapshot on
`data` it writes the snapshot as `tick()` writes it, under the recorder's minute, and a capture log line marked
`"source": "recorder"`, and commits through `ci/datastore.py`. A boundary that has a snapshot is left alone. Locally,
`ci/recorder.py` reads through wrangler and its own login: `ci/recorder.py list --store
<checkout>`, `ci/recorder.py restore --store <folder>`. The account id is never printed. The venue order-book samples
a collector run takes (`exec/`, `books/`, `panel/`) cannot be recovered after an outage: only the Omni reading is.

A recorded reading is about six minutes late and keeps its true minute (`20261201T0006Z`); the collector's own rule
counts any stamp in the half hour for that boundary. A 00:06 reading closes its day exactly (within the ten-minute
tolerance, `offset_minutes` 6.0) and opens the next, so six minutes of volume move from one day to the next and the
two still sum. A day sealed approximately before the restore is sealed again, exactly, once the reading is in. A day
sealed exactly is never rewritten, so a reading restored after its day was sealed is missing from that day's bid-ask
medians: run the restore before the next hourly publish when the outage crossed 00:00 UTC. Intraday points and the
volume anchors sit at the true minute.

State: deployed on 1 Dec 2026 at 07:15 UTC from the owner's Mac; the KV namespace exists and its id is in
`recorder/wrangler.toml`. The probe ran at 07:36 UTC: the API answered the Worker with HTTP 200 and 409,989 bytes of
JSON, the collector's 07:30 snapshot was seen on the branch, and nothing was recorded. No real recording yet. After a change to `recorder/`, from that folder, logged in to the account whose id is the
secret `CLOUDFLARE_ACCOUNT_ID`:

    wrangler secret put VM_ARCHIVE_READ_TOKEN
    wrangler deploy
    wrangler kv key list --binding RECORDS --remote          # what it holds

Recovery from the Mac uses Wrangler's own login. A local run
against stubs, never the real API: `wrangler dev --test-scheduled --var STATS_URL:<stub> --var ARCHIVE_API_STUB:<loopback-stub>
--persist-to <dir>`, then `/cdn-cgi/handler/scheduled?cron=6,36+*+*+*+*`, and `ci/recorder.py restore --kv-local
<dir>` reads what it stored. Every named export of `worker.js` must be a function, or workerd will not start it.

## The relay

On 17 Dec 2026 at 07:34 UTC, Cloudflare deployed relay version `69997ab7` from commit `8387cf1`,
relay tree `5142576064a52755c585900fbaa9d2d21900de07`. The previous version is `12ba6101`.
Startup and operator refresh reject malformed launch times even if the public switch is set.
The public launch remains off. The watch and operator settings were unchanged.

On 7 Dec 2026 at 04:47 UTC, Cloudflare deployed the rehearsed $VAR relay with the Treasury archive repair.
Version `7e7c7a09` serves the `relay/` tree `d6fddbe6769e1cbb1b7ab461f4934df18a6405ef`; the previous version is
`7c3754cb`. The release is dormant. Only an explicit instruction from the owner to arm the public launch authorizes
setting the Boolean `public_armed` to `true` in the existing public OPS `launch` record with verified launch facts.
A TGE date or a documentation change alone cannot arm it. The read-only `/live/var-arm` endpoint reports the decision.
Treasury continues independently. Arming uses configuration and takes effect on the relay's normal operator poll.

On 7 Dec 2026 at 04:02 UTC, Cloudflare moved all live relay traffic to version `7c3754cb`. The previous version
was `4f820901`. That release’s `relay/` source tree was `7f4e0499d848c4cc8774304432f0fc803d121e17`
(`git rev-parse HEAD:relay`). Treasury can use Pocket as an additional archive source and still requires agreement
from two sources. The public token tabs were dormant at the time of the GitHub sync.

On 5 Dec 2026 at 16:42 UTC, Cloudflare served version `e802cc4a` from `646f5b1`. Its rollback target was `55de561e` from `c6be905`.
When no official time is available, an observed execution on any followed venue can establish the first trading minute.
The opening price uses the selected venue's final supported close in the first five-minute bucket. Missing evidence
leaves the price unavailable. The chain readers recover from a temporary endpoint refusal without dropping their place.
The rehearsal login and socket expiry procedure is below. Both independent reviews cleared these bytes. The upgrade
and rollback passed 14 checks and 187,045 recorded transfers matched the independent ledger. The deployed public relay
kept its epoch, continued ticking and advanced the treasury reader with no open alerts. The token ledger was dormant.

At 16:16 UTC the preceding version `55de561e` replaced `0d33e87d`. Its isolated rehearsal connected eleven exchanges
but withheld the first trade after a complete positive-volume minute. The temporary keys were removed. Version
`e802cc4a` corrects that case and recovers the preceding version's saved opening state. For a corrected official
time, a gap in the earlier history still leaves the opening unavailable.

Previous deployment on 5 Dec 2026 at 08:00:41 UTC: `relay5` at `2587885` (version `0d33e87d`; before it `relay5` at
`91af126`, version `36d1558c`, from 05:20:41 UTC). Rounds 11 to 15 lie between the two: the
operator's keys in force from the first tick after an eviction; the wallet lookup 503 unless the figures are live;
"live" measured against the chain reader's safe block; every unusable part of `launch` said once
(`src.launch_problems`); and what the token-side rehearsal of 5 Dec 2026 (05:47 to 06:08 UTC, USDT on Arbitrum as the
stand-in; figures exact against an independent reading of the chain) showed: a backlog read from the first poll (a
slow range halved, never below what last worked), address lookups split across the endpoints, a share above 1 sent
null and told, the last ten lines to the owner in `src.alerts.recent`, nothing about the price's reference told
while venues join. And the fault that rehearsal's saved state gave away: `openSocket`'s bound was an
`AbortSignal.timeout(10000)` on the upgrade request (round 2, item 4), which on Cloudflare stays tied to the socket
and tore every venue socket down ten seconds after it was asked for (about 72 connects a venue in 19 minutes, every
bar's buys and sells set aside, a false "Binance stopped sending" line); the bound now ends with the handshake and
the venue stand-ins tie a socket's life to its request's signal, so the old code fails them. A fresh reviewer's two
passes on `91af126..2587885`: no fault a reader can see and none where the owner is not told; two smaller ones
open (round 16: the catch-up's pace at one latency, a test that cannot fail). `relay/e2e/upgrade.mjs` passed from
`91af126` and back (14 checks). After the deploy: the epoch kept, the clock moving, the ledger dormant, no alert.
Earlier the same day: `relay5` at `91af126` (before it `relay4` at `f8a2414`, version `eff4e810`). It is the answer to an outside audit's findings on the ledger:
ten builder rounds and nine review passes by three independent reviewers (4 and 5 Dec 2026). The ledger is now a
function of a log of transfers and the launch facts (a fact that changes a classification replays the log; readers
keep the last complete figures, frozen, until one swap), a tick's steps have deadlines, and `lg.status` says what is
so. Reviewed how: the last three passes found nothing wrong in a figure a reader is sent nor in the commits under
review (400 random sequences of stops, evictions, deploys and late facts; 2,253 random histories, replay equal to
facts from the start), and two older, operator-only corners each time. It was deployed for a private rehearsal
with two of those known and open (round 11: the switch `ledger` "off" is not in force for up to a minute after an
eviction; a wake that follows no token tells the owner nothing): the coordinator's call, since the ledger is dormant
for readers. Before any launch fact is set the bar is again a review pass with nothing new. `relay/e2e/upgrade.mjs`
passed from the deployed relay4 and back (14 checks). After the deploy: the epoch kept (`b33725e6f058`), the clock
moving, `src.chain` and `src.ledger` null, no alert; the treasury reader stood still once more, 05:21:36 to 05:23:29
UTC (five polls: `arb1.arbitrum.io` answering HTTP 429 while the other public endpoint refuses ranges beyond its
reach; since 17:09 UTC 4 Dec `arb1` refused 1,168 of 3,813 requests). Until then: `relay4` at `f8a2414`, from 4 Dec
2026 17:09:31 UTC (before it `relay3` at `b50897b`, from 11:16 UTC). The ledger (spec 48), spec 49 (workerd's SQLite, the reader limit, the edge path for reconnects) and the fixes of
five review rounds are all in it; an independent reviewer's last word on that commit was "nothing new". The ledger is
dormant until the launch facts name a token (`src.chain` and `src.ledger` are null). The object woke on relay3's saved
state with the same epoch. The watch was not part of that deploy. It was deployed again on 4 Dec 2026 at 23:04:43 UTC
(version `3526ab43`, from `f76837f`) with the outside audit's B35 and B36: every read and the Telegram send have a
deadline, the build's check and the relay's check run side by side so neither can silence the other, a message counts
as sent only once Telegram took it (a refused one is tried again at the next check, dated from the first), and "back"
needs a tick that is recent (`tests/watch.test.mjs`). Its 23:15 UTC run was read in its live log: `Ok`, "checked: The
data on varmonitor.xyz is 15 min old". Operator keys in `OPS`
as of the deploy: `ledger_rows_day` = 4000000 (the account is on the Workers Paid plan since 4 Dec 2026) and
`rehearsal_reset`. `relay/` and `watch/` in this repository are byte for byte what is deployed; keep it so: a change to
either is reviewed and deployed, or it does not go to `main`.

Why: the `$VAR` page is to be live from the token's first minute, with volume summed over every exchange that lists
it. If each reader's browser read the exchanges and the chain itself, a reader in a country an exchange blocks would
see a lower total than everyone else, a thousand open pages would ask the free chain endpoints about 35,000 times a
minute, and the page's CSP would have to open to every venue. One process reads everything once and every reader is
sent the same numbers; the CSP stays `connect-src 'self'`.

Rule 5 (no job that stays alive, no `schedule:` trigger) is about GitHub jobs: a runner held for hours, a loop that
restarts itself. The relay is not a job. It is one Cloudflare Durable Object, which Cloudflare keeps in memory while it
has work and bills by wall time; it holds its outbound sockets to the venues and the readers' sockets in one place, it
wakes itself with an alarm (no cron trigger, no GitHub schedule), and when it is evicted or restarted it rebuilds from
its own storage. No runner is held and nothing on GitHub changes.

How it works:
- A Cloudflare Worker named `variational-monitor-relay` (`relay/worker.js`, `relay/wrangler.toml`), routed at
  `varmonitor.xyz/live/*` only (a route runs in front of the site's custom domain; no workers.dev, no preview
  addresses), with one Durable Object class, `Relay` (SQLite-backed, the only kind the Free plan has), one instance
  named `live`. `GET /live/stream` is a WebSocket (Hibernation API); `GET /live/state.json` is the same snapshot with the
  last 100 events, `Cache-Control: public, max-age=2`, for the build job and a browser without a socket; anything else
  is 404. No write path of any kind.
- Venues (`relay/venues.js`): an adapter per exchange's public spot stream, no key: Bybit, Binance, OKX (candles on its
  business endpoint, a second socket), Upbit, Bithumb (no candle stream: the minute is built from its trades), Coinbase
  (trades too; its ticker gives 24-hour volume in the base asset only, so its USD figure is that times its own last
  price, marked `basis: "base"`), KuCoin (a public connect token from `bullet-public` first), Gate, Bitget, MEXC
  (protocol buffers, `relay/pb.js`) and Hyperliquid spot (trades and `activeAssetCtx`). Each subscribes to the ticker
  and the one-minute candle of one symbol, pings on the venue's interval, re-sends its subscription every minute while
  a symbol not yet trading sends nothing, drops a socket quiet for 90 s, and reconnects after 2 s doubling to 60 s,
  one socket at a time (Cloudflare counts at most six connections waiting for headers). KRW is converted with the
  venue's own KRW-USDT trade, never an outside rate; USDT, USDC and the other dollar stablecoins in `PAR` count one for
  one. `Volume, 24h` is spot only, the sum of every venue heard from in the last ten minutes; the reference venue is the
  one with the most volume at the moment and its last trade is the price. The one-minute bar is the reference venue's
  prices with every venue's volume in that minute, closed when the reference venue closes it or the market's clock (the
  venues' own timestamps) passes its end plus 5 s. Every adapter is tested against a recorded sample of its venue's real
  messages (`relay/fixtures/venues/`, BTC, 4 Dec 2026).
- Buys and sells (`relay2`, spec 45): each venue's public trades with the taker's side (Bybit `publicTrade`, OKX
  `trades`, Upbit and Bithumb `trade`, Coinbase `matches`, KuCoin `/market/match`, Gate `spot.trades`, Bitget `trade`,
  Hyperliquid `trades`), or the candle's own taker-buy volume where it carries one (Binance's kline `Q`: equal, to the
  cent, to its trades with `m` false). Each trade's quote volume goes into its minute's buys or sells, once per trade id,
  converted to USD as the volume is (KRW at the venue's own KRW-USDT). The side was proven per venue against a recorded
  sample of its own trades (`relay/fixtures/venues/<venue>_trades.jsonl`, `tests/relay-sides.test.mjs`): it agrees with
  the tick rule on Bybit 83.6% of 336 trades, Binance 86.2% of 1,511 (the `m` flag that defines `Q`), OKX 81.6% of
  190, Upbit 96.2% of 208, Bithumb 87.6% of 170, Coinbase 92.1% of 278 (its `side` is the maker's; the taker's is the
  other, and read as sent it agrees on under 20%), KuCoin 98.0% of 295, Gate 85.7% of 217, Bitget 76.7% of 215 and
  Hyperliquid 82.1% of 168 (on HYPE/USDC: UBTC trades too thinly). MEXC's aggregated deals agree on 44
  to 58% (BTC, SOL, PEPE) and its plain deals stream answers "Blocked": MEXC reports no sides, is not subscribed to its
  deals and is not counted in the coverage. A dropped socket loses the trades until it streams again: every minute a
  venue was down in (and the minute it first joins in) is a gap, its trades kept but the venue not counted for that
  minute; nothing is filled in.
- The chain (`relay/chain.js`): public JSON-RPC endpoints, at least two per chain (`CHAINS`: Arbitrum, Ethereum, Base,
  Optimism, BSC, HyperEVM), the last that answered first, the next on any failure; a range an endpoint refuses is
  halved; an empty `eth_getLogs` answer is asked again of another endpoint and kept once a second endpoint answers
  empty too (`relay4`, spec 49; from `relay2` until then every other endpoint was asked, which tripled the treasury
  reader's requests on its empty "out" filter) (`relay2`;
  the reader as deployed at `ea666df` keeps an empty answer and moves past the range for good, so a throttled endpoint,
  or one a little behind the head, could cost it a payment until the next hourly base; the page builder's treasury
  readers hold the same rule since `4e8a3ad`). From a block on: the token's `Transfer` logs (`burn: true` on those to the burn address or zero) and every log
  of the distributor (`claim_topics` narrows them), every 5 s, Ethereum two blocks behind the head. With no starting
  block it reads from about an hour back (`lookback`).
- The Protocol Treasury (`0x5e91…d645` on Arbitrum, USDC in and out), from the moment the relay starts, every 20 s: it
  is paid about once a minute, a few transactions at a time, each carrying one transfer per pool. The relay sums a
  transaction's transfers into one `tin` event (usd, n, tx); the page lists a transaction as a row, so its figures are
  unchanged. A transfer out is a `tout` event with where it went.
- The launch facts: one JSON object the operator sets from the owner's Mac in the KV namespace bound as `OPS`, key
  `launch` (the rehearsal's `rehearsal_launch`); the object reads it once a minute and the operator's facts win over
  what the docs gave. Every fact the relay reads (4 Dec 2026), what it is for, where a public source gives it, and what
  a reader of the page sees while it is missing ("null" is null in `lg`, `lgl` or `lgs`, which the page hides by its
  own rule; never a 0 standing in for an unknown):
  - `public_armed`: explicit owner authorization for the public $VAR pages. Only the Boolean `true` opens the public launch.
  - `at`: the launch time. Variational's announcement or docs. Missing: the venues open at once when named; the docs
    are read every ten minutes instead of every minute in the day before.
  - `venues` ([{venue, symbol}]): each exchange's spot market. The exchanges' listing announcements. Missing: no price,
    volume, buys and sells (`tk`, `bar`, `market` null).
  - `chain`, `token`: the token's chain and contract. Variational's docs (the relay also finds the token in their `$VAR`
    section and accepts it once it is a VAR ERC-20), the explorer. Missing: no chain reader, no ledger: `lg`, `lgl`, `lgs`
    null.
  - `decimals`: the token's decimals. The contract's `decimals()` on the explorer. Missing: the relay reads it from the
    chain.
  - `distributor`: the claim contract. Variational's docs or tokenomics page; the explorer (the contract claimers are
    paid from). Missing: every claim figure null (genesis, did, bands, the largest recipients, the series' claimed and
    held shares, a wallet's claim); claim events are not read.
  - `claim_topics`: the distributor's event topic, narrowing the claim events. The distributor's verified source on the
    explorer. Missing: every distributor log is sent as a claim event (the ledger does not use them).
  - `from_block`: where the chain reader starts and where claims and flows count from, the reader's window (ten blocks
    before the distributor's first payment, or its funding block). The explorer (the distributor's funding
    transaction). Missing: the reader starts about an hour back and every claim figure is null.
  - `token_block`: the block the token contract was created in; the ledger reads balances from there (before
    `from_block`, balances only), so holders are whole. The explorer (the contract's creation transaction). Missing:
    holders null (count, bands, change, the largest holders, the largest wallets, the series' holders, joined, left, a
    wallet's balance).
  - `supply`: the total supply in whole tokens. The contract's `totalSupply()` on the explorer, or the tokenomics page.
    Missing: every share of supply null (the burn's, the balance bands', the largest holders', the largest wallets').
  - `exclude` (list): addresses the distributor pays that are not claims (where unclaimed tokens are swept). The
    distributor's documentation, or the explorer when the sweep happens. Missing: every claim figure null. Given empty
    (`[]`): claims count, and an address added later is re-filed.
  - `exchange` (list): an exchange's own contracts beyond the published addresses (edgeX's spot contract was one). The
    issuer's or exchange's documentation. Missing: where moved tokens went (did's exchange, pool and elsewhere), the 24
    hours to exchanges and DEXs, the largest recipients' `where`, a wallet's `where`, and the largest wallets null.
  - `pools` (list): DEX pools the chain cannot tell (no `token0()`/`token1()`: another chain's Uniswap v4 pool contract,
    Balancer, Curve); a pool that answers `token0()` is found on the chain by itself, and Uniswap v4's pool contract on
    Ethereum is known. The DEX's deployments page, the explorer. Missing: as `exchange`, and the largest holders' `what`.
  - `vesting` ({contract: beneficiary}): vesting contracts of another shape than OpenZeppelin's VestingWallet (which the
    chain identifies, with its owner and end). The issuer's tokenomics or vesting page, the explorer. Missing: what is
    still held null (genesis held, held_share, exited; did's locked, exchange, pool, elsewhere; the bands' still held;
    the largest recipients' held, 24-hour change, exited and where; the series' held share; a wallet's held and where)
    and the largest holders' `what`.
  - `burn` (list): where tokens are burned besides `0x…dead`, which always counts. The tokenomics page or the buyback
    contract's source. Missing: the burn null. Also marks the transfers sent as `burn` events.
  - `names` ({address: label}): what a largest holder is called (edgeX names its "Airdrop Contract" and "edgeX Spot
    Contract"). The issuer's own pages. Missing: "DEX pool", "Vesting contract", "Contract" or nothing.
  Not facts: the exchanges' published addresses come from `pipeline/config/exchange_addresses.json` for the token's
  chain, one file for the pipeline and the relay, bundled into the Worker at deploy (never a second copy edited by hand);
  Uniswap v4's pool contract on Ethereum is a constant (`relay/classify.js`); pools that answer `token0()` and
  OpenZeppelin vesting contracts are found on the chain. The venues open ten minutes before `at` (at once when there is
  no `at`).
  Operator's notes on the lists: adding an address to a list, or giving a list that was missing, needs nothing more
  than the edited `launch` value (the ledger re-files on its next tick). Taking an address off a list does not undo
  what was filed under it: it stays in force (`src.ledger.dropped` lists it) until the ledger is rebuilt
  from its first block, about 15 minutes for a fortnight like EDGE's:
  `wrangler kv key put ledger "rebuild $(date -u +%FT%TZ)" --binding OPS --remote` (the rehearsal's key is
  `rehearsal_ledger`). The same command repairs a ledger stopped by a replaced block.
- The operator's reset (`relay2`): a new value in the KV key `reset` (any text, applied once per value and kept across
  restarts) makes the object drop its ticker, bars, events and venue state, close every reader's socket (code 1012; the
  page reconnects and gets a snapshot of the new epoch), open the venues afresh and read the token again from the facts'
  `from_block`; the treasury reader carries on from its block, so nothing old is sent again. `src.reset.at` says when.
  A rehearsal never needs the Worker deleted again:
  `wrangler kv key put reset "$(date -u +%FT%TZ) rehearsal over" --binding OPS --remote`. Nothing reachable from the
  public address writes to the namespace; the Worker answers two paths, both reads.
- Alerts (`relay3`, spec 47). The relay raises its own alarms, since it is the one awake every few seconds: once the
  venues are open (the launch facts name them and their ten-minute lead has passed) it sends the owner a line through
  the watch's `Notify` entrypoint, the service binding it already has, when a venue's feed has been down five minutes
  ("Bybit's feed has been down for 5 minutes (last error: ...); the 24h volume leaves it out from 10 minutes, and buys
  and sells skip it", and "Bybit's feed is back after 7 minutes"), when the price's reference exchange changes because
  the larger one stopped (not when another grows past it), when the treasury reader fails six reads in a row or the
  token's chain reader twelve (about two minutes and one), and when the docs have gone unread for an hour (each with
  its "back" line). Since the review's third round (5 Dec 2026) the two readers' lines go before the venues open too
  (the treasury's figure is live before the launch), and a read that finds the endpoints stuck or far apart counts as a
  failed one; the venues' and the docs' lines still wait for the venues. Rate limits (`alert()`, kept in the object's storage): a kind (venue, reader, docs) starts at most
  once in 30 minutes; a "back" goes only after its own start went; at most ten messages an hour in all, the eleventh
  saying the rest are held until the hour is out. A venue that drops and returns every few minutes for six hours sends
  about a dozen lines, not fifty. `src.alerts` lists the troubles told and the count this hour; `src.ticks.last_at` is
  the time of the last tick, kept with `src` across a wake.
- The watch (`watch/worker.js`) checks the relay and the site's publication time at :15 and :45 UTC. It reads `/live/state.json` (three tries, 5 s apart): unreachable, or `src.ticks.last_at` more than five
  minutes old, is "The live relay has stopped: ...". One message when it stops and one when it is back ("The live relay
  is back: ... it had stopped about 40 min ago"), remembered under the key `watch` in the relay's KV namespace, which the
  watch now binds as `OPS` (no secret; it reads and writes nothing else there); without that binding, one message an
  hour while it lasts.
  A single missed hourly publish is silent. When data exceeds `stale_after_minutes` (120 minutes), the first
  scheduled check and one every six hours while stale report the age and whether the site answers. The link
  (`PUBLISH_RUNS_URL`) leads to Publish history. The watch cannot tell which step failed. An unreadable
  `meta.json` is reported once an hour, on the :15 run. Since 5 Dec 2026 (audit
  B35, B36): every read has a deadline (10 s for an answer and its body, `LIMITS`), the build's check and the relay's
  run side by side so one that never answers cannot silence the other, the memo says told only once Telegram took the
  message (a refused one goes again on the next run, dated from the first), and "back" needs a tick under five minutes
  old, not just an answer.
- The Cloudflare rehearsal runs the same relay class in the separate object named `rehearsal`, with its own memory,
  `rehearsal_launch`, `rehearsal_reset` and operator key `rehearsal`. Readers use the fixed paths
  `/live/rehearsal/state.json`, `/live/rehearsal/stream` and `/live/rehearsal/wallet/<address>`.
  Open `https://varmonitor.xyz/token/var#rehearsal-login` and enter the operator key in the private password field.
  The form sends it in a same-origin POST body to `/live/rehearsal/session`. A successful response sets a signed,
  read-only, 30-minute Secure HttpOnly SameSite=Strict cookie scoped to `/live/rehearsal/`. The tab stores only the
  mode flag. Operator clients follow the same POST and retain the cookie in memory. Keep both values out of URLs,
  logs and shell arguments. An expired session requires a new sign-in. Private responses use `no-store`; private
  readers never fall back to the public relay or hourly token file.
- Source `src.role` identifies the rehearsal object. Private alerts carry the rehearsal prefix. The object closes
  prior readers on observing a rotation or removal, including a change observed while authorising a read. It stops
  sending on an expired session or a key that has gone a minute without successful validation. Retire the temporary
  key and launch facts after each phase, write a new rehearsal reset, check the private state returns 404, and confirm
  the live object's epoch, clock, treasury cursor and dormant token state.
- For each rehearsal generate a fresh temporary key in the operator's `rehearsal.secret` with file mode 0600. Write
  rehearsal values with Wrangler's `--path` and a short TTL. The main object's operator keys are separate.

- The stand-in token (proposal, spec 47 item 8): for the venue side HYPE, trading on all eleven (4 Dec 2026): Bybit,
  Binance, Bitget and MEXC `HYPEUSDT`, OKX and KuCoin `HYPE-USDT`, Gate `HYPE_USDT`, Upbit and Bithumb `KRW-HYPE`,
  Coinbase `HYPE-USD`, Hyperliquid `@107`. For the chain side ENA on Ethereum (`0x57e114b691db790c35207b2e685d4a43181e6061`,
  18 decimals) from about an hour back (`from_block` = head less 300): about 280 transfers an hour (4 Dec 2026), read
  at about 25 requests a minute (the head every 5 s, a range for each block, the re-ask of an empty range, block times
  where the endpoint gives none), plus the rehearsal object's own treasury reads (3 to 9 a minute). No claim
  contract both real and active was found: EDGE's distributor (`0x12f2…dffad`) logged nothing in the last 300 blocks,
  and reading it from its launch on 31 Mar 2026 would be about 1.78 million blocks, about 3,600 range reads plus up to
  7,100 re-asks of the empty distributor ranges over 75 minutes (some 140 requests a minute across the three public
  endpoints): not proposed. Without a distributor the claim tiles stay at zero in the rehearsal.
- Found by itself (`relay/docs.js`): it reads `https://docs.variational.io/llms-full.txt` (the address
  `pipeline/sources/docs.py` reads, about 1 MB, 170 KB gzipped) every ten minutes; every minute only from 24 hours
  before `at` until a token is accepted, and for an hour after the sections it watches change (no `at`: ten minutes).
  Variational's team reads this dashboard and the relay names itself in its User-Agent, so the footprint stays small.
  It asks conditionally (`If-None-Match`, `If-Modified-Since` from the last copy's `ETag` and `Last-Modified`; a 304
  changes nothing), but their host sends neither validator and answered `If-Modified-Since` with a full 200 (4 Dec
  2026), so in practice each read is a whole copy and a SHA-256 of the two watched sections tells a change. It looks
  for addresses in the `$VAR` section and, in case the token is listed there instead, `Mainnet Contracts`. An address counts only once a chain (the one its
  explorer link names first) shows an ERC-20 there whose symbol is exactly `VAR`; it is stored with the docs' address,
  section, line and time, and the owner is told once through the watch Worker's Telegram path: a service binding to
  its `Notify` entrypoint (`watch/entry.js`), no new secret. A failed message is tried again on the next four docs
  rounds.
  Addresses that are not VAR ERC-20s (the four on Mainnet Contracts) are listed as seen and checked again hourly.
- A second, different VAR address later is never switched to by itself: a docs edit (a mistake, or a takeover of the
  docs) must not be able to point the live page at another contract. It is kept in `launch.conflicts` with where and
  when it was seen, the owner is told once, and the page keeps the first until the owner sets `token` in `OPS`.
- The token's ledger (`relay4`, spec 48: `relay/ledger.js`; the design and its costs in `relay/LEDGER.md`; built in
  steps, deployed with `f8a2414`). The object applies every transfer once, in order, to tables in its own SQLite: `lg_addr` (per
  address its balance and the reader's flows: claimed, received from elsewhere, sent, and of what it sent what went to a
  vesting contract it owns, to an exchange, into a DEX pool; and what the address is), `lg_pending` (recipients' tokens
  sent to an address not known to be an exchange's), `lg_vmin` (a day of minutes of recipients' tokens to exchanges and
  DEX pools), `lg_burn`, and `lg_meta` (every counter and the cursor, one row, written in the same transaction as the
  range). Amounts are integer base units (BigInt; TEXT in SQLite, the balance and the claim zero-padded to 40 digits so
  their indexes order by size). Each figure means what the rehearsal reader means (`preview/rehearsal.py` `build()`): a
  claim is the distributor paying anyone but `exclude`; a claim is split as the reader's `contrib()` splits it (tokens
  received from elsewhere leave first; what left the claim is locked, exchange, pool or elsewhere by where the address
  sent its tokens), each part rounded down to a base unit and the fifth taking the rest, so the parts sum to the claim;
  exited is held plus locked under 0.1% of the claim, compared without rounding; a claim paid into a vesting contract
  credits the contract (the reader's rule, kept); rule (b) moves a destination's pending rows to exchange when it
  forwards to a published address, and later transfers to it count as exchange. Transfers before `flows_from` (the
  reader's window: ten blocks before the distributor's first payment) move balances, and so holders, only. Counters are
  kept by each transfer's difference (both rows' split before and after), never by a scan; the median comes from the
  claims in order, rebuilt from the claim index on start. A range commits with the cursor or not at all: one that would
  leave a gap throws, one already applied is skipped, a failed batch rolls back the storage and the memory with it.
- The lists, absent and late (the coordinator's rule, 4 Dec 2026). While a list a figure depends on is absent from the
  launch facts, that part is null, not 0 (`Ledger.parts`; which part needs which list is under "The launch facts"
  above); a list given empty is a list. When a list grows (the operator edits `launch`), the object reads it on its next
  tick and the ledger re-files what already went to the new addresses (`setLists()`, `refile()`): every transfer to a
  pool, exchange contract or vesting contract named late is filed again by what it is now, with the senders' minutes to
  exchanges and DEXs and rule (b)'s pending rows; a vesting contract's owner's history and every closed hour of the
  series take the locked part from when it was sent; a payment that was no claim leaves the claims, the recipient's
  history and the series, and becomes the distributor's own; a burn address named late burns what went to it (the
  dollars of those burns unknown) and leaves the holders, their bands and the hourly holders, joined and left. Each is
  tested to equal a run that had the list from the first block, in every figure, list, hourly point, wallet row,
  movement, minute and history row (`tests/relay-ledger-lists.test.mjs`), and through the relay object with the pool
  named in the launch facts after its range was applied. An address taken off a list stays in force until a rebuild
  (the operator's notes under "The launch facts"). The largest wallets' holding kept at each hour's end is not re-filed
  when an `exchange` or `burn` address is named late (which addresses count among the wallets changed, and the ranking
  of past hours is not kept). No chart draws that series: its only use is `lg.holders.wallets_top.change_7d`, which
  would show a drop that never happened. So from such a re-filing until its starting hour is after it (seven days) the
  change is null and the page hides it; the share itself is right at once (`tests/relay-ledger-lists.test.mjs`). The
  movements (`lg_xfer`, each transfer once: a claim under its recipient, any other under its sender, with
  the class it was filed under and whether the sender had claimed then) are what the re-filing and the wallet lookup
  read; an index on the other address costs a row written per transfer.
- The ledger's agreement test through the door production uses (`tests/relay-ledger-worker.test.mjs`, the bar since the
  page builder found, 4 Dec 2026, that step 2's worker handed the ledger no lists): the relay object's own
  `openLedger()`, opened from launch facts as the operator would write them for EDGE (the lists, `token_block`,
  `supply`, edgeX's names), the published addresses from the bundled file, pools and vesting contracts found by the
  relay's own lookups, every range read by the chain reader and taken once two endpoints agree, 3,000 transfers a tick,
  and the balances read from the token's first block by the ledger itself. A stand-in chain serves EDGE from the fixture
  (`tests/relay-edge-chain.mjs`; the published addresses and Uniswap's pool contract in full, as the chain has them).
  At 31 Mar 2026 24:00 UTC and 14 Apr 2026 00:00 UTC every figure agrees with the reader as in the test below, the
  wallet rows of the largest recipients with the fixture's own transfers; about a minute.
- The wallet lookup (step 6): `GET /live/wallet/<address>` (the rehearsal's `/live/rehearsal/wallet/<address>`). The
  Worker lets only a well-formed address (`0x` and 40 hex characters) reach the object; anything else is the same 404 as
  any unknown path, from the Worker. Answers are cached at the edge for 10 s and an unknown address's 404 for a minute,
  keyed by the address in lower case (the rehearsal's never cached, `noindex`). The object answers from its ledger: the
  address's row by key and its latest 20 movements (`lg_xfer` by key, newest first), two statements and at most 21 rows,
  so nothing a caller sends makes it scan; 404 for an address that is neither a recipient nor a holder; 503 (no-store,
  `Retry-After`) while the ledger is off, not open or has applied nothing, or when the object cannot answer (`relay5`,
  the audit's B25: a 404 is cached for a minute and says the address has no record). The answer: `{address, block, as_of, recipients, cats, kinds, transfers_kept: 20, row}`, the row in the
  shape of the reader's wallet files (`preview/rehearsal.py` `write_wallets()`): `[rank, received, held (in the address
  or a vesting contract it owns), where its claim is in thousandths (held, locked, exchange, pool, elsewhere), its
  movements in all, its latest 20 movements [unix time, tokens, kind code (claim, exchange, pool, wallet, contract,
  locked), to without 0x], its balance]`, and for a holder that claimed nothing `[null, 0, 0, null, 0, [], balance]`.
  Differences from the files: claims of equal size share a rank (the reader breaks ties by address, which would need a
  scan); a movement's time is its block's own (the files place it between hours); 20 movements, not 50; null where a
  list is missing (`where` without `exchange` and `pools`, a balance without `token_block`).
- The rebuild (step 7): the operator's word (`ledger` set to a new value starting `rebuild`) empties every ledger table
  and opens the ledger again, reading from its first block (the token's `token_block`, else `from_block`) with the same
  agreement, caps and lookups as always; its cursor commits with each range, so an eviction or a deploy mid-way resumes
  where it was, and the chain reader's queued ranges are applied once it reaches them. Its figures read as of the block
  it has reached (`lg.status` "behind", `lg.ts`) until it catches up; one line to the owner. Measured on EDGE's
  fortnight through the relay's own code (the stand-in chain, two endpoints): 178 ticks, so about 15 minutes at the 5 s
  tick, 2,676 requests (about three a second, kind lookups included), the slowest tick 1.6 s on Node, 2.3 million table
  rows written, and 293 MB of SQLite at day fourteen (movements 77 MB and their index on the other address 60 MB,
  addresses 50 MB, history 48 MB, pending rows 23 MB and their index 11 MB, the claim index 22 MB). Kinds are looked up
  again in a rebuild (keeping them would rewrite every address row).
- Day fourteen (step 8): the worker-path test above compares every figure at 14 Apr 2026 00:00 UTC too (213,808
  recipients, 18,544 holders, 628 deposit addresses, 12 burns, the largest wallets' 7-day change); the direct test below
  stays at day one.
- The ledger's agreement test (`tests/relay-ledger.test.mjs`): EDGE from the token's deployment (block 24,488,809) to
  31 Mar 2026 24:00 UTC (block 24,781,026: 187,364 transfers, 96,432 addresses), applied in ranges of up to 3,000
  transfers with an eviction half way, against the reader's own `build()` at that block with `round()` the identity
  (`relay/e2e/ledger_fixture.py`, run offline on the rehearsal's cache and reproducible byte for byte; the fixture,
  `relay/fixtures/ledger/edge.json.gz`, 5.4 MB, keeps addresses as their first and last six hex characters). Recipients
  92,328, exited 65,094 (the one wallet the page's agreement test found off was the recipients file's 1e-4 rounding),
  holders 28,697, every band's count and the same 389 deposit addresses learned agree exactly (`relay5`'s B18 learned
  507 for a while; round 3's rule learns the reader's 389 again, matched by an independent replay); every token sum within a
  thousandth of a token (the reader's float sums move in the fifth decimal with the order of Python's sets). The same
  fixture holds 14 Apr 2026 00:00 UTC for the day-fourteen test: run by hand, it agrees too (213,808 recipients, 18,544
  holders, 628 deposit addresses, 12 burns). Measured on day one (Node's SQLite, one range per block, as a live poll sees
  them): 1.45 table rows written per transfer (the distributor's row once a block), about 3.3 with the index entries,
  0.56 rows read, the slowest block 19 ms for 446 transfers, 41.6 MB of SQLite (addresses 17.6 MB, the claim index 9.3,
  pending rows 7.1 and their index 3.5, the balance index 4.0). With step 3's history and series: 2.3 table rows
  written per transfer, about 4.2 with the index entries (790,000 for the day), 55.5 MB; the movements (`lg_xfer`, a row
  and its index entry a transfer) add 2.
- The lists and the hourly series (step 3). `lg_hist`: at an address's first change in an hour, its balance, claim and
  what of its claim it still holds as the hour began; how it stood at any hour's start is the first record at or after
  that hour, else how it stands now. That is one row per address per hour it changes in: 0.82 a transfer on day one,
  0.88 over the fortnight (465,244 rows), whether the holders' change reaches back seven days or one, so the seven days
  the owner has seen stay: what they cost over 24 hours is storage only. The history is kept whole, not pruned (corrected
  4 Dec 2026 after the review: a daily prune was built in step 3 and taken out when re-filing a late list came to need
  every hour's record): 465,244 rows, about 48 MB, at day fourteen.
  `lg_series`: each hour's end (claimed, still held, holders, joined, left), from the first claim's hour, the hour in
  progress as it stands, a quiet hour carrying the levels. The largest recipients by claim (re-ranked from the claim
  index, ties by address) with `held_24h`, `claimed_24h` and `change_24h` since the hour 24 hours back began (the claim
  left out, as the reader does), the largest holders (never zero or a burn address) with `change_7d` since the hour seven
  days back began: exact at a whole hour, the reader's as-of times; in between they reach back to that hour's start.
  Holders' `change_24h`, `since_launch` and `at_launch` come from the series. Agreement: every row of both lists (the
  same addresses at every claim size and balance, each figure) and every hour of the series agree with the reader at
  day one (in the test) and day fourteen (by hand).
- What an address is (step 4, `relay/classify.js`), as the reader decides it: before a range is applied, every
  destination whose kind the ledger does not know yet (zero and the burn addresses aside) is looked up on the chain, 100
  calls to a batch at the latest block: no code, or only an EIP-7702 delegation (`0xef0100` and an address), is a
  wallet; a contract whose `token0()` or `token1()` is the token is a DEX pool; one whose `start()`, `duration()` and
  `end()` answer and agree (OpenZeppelin's VestingWallet) is a vesting contract, with its `owner()` and its end; any
  other is a contract. The kind is written with the address's row (no extra row). A lookup that fails leaves the range
  queued and the next poll tries again, in order (at most `LEDGER_QUEUE`, 360 ranges, half an hour). Every destination
  is looked up, not only recipients', because an address that sends before it claims needs its flows filed right too:
  on EDGE's day one about 96,000 addresses, about 1,000 batched requests over the day, two a minute in its busiest hour.
  Uniswap v4's one pool contract on Ethereum (`0x0000…4444…8a90`, the reader's) is a pool; another chain's, and anything
  else the chain cannot say, are launch facts: `exchange` (an exchange's own contracts, like edgeX's spot contract),
  `pools`, `vesting` ({contract: beneficiary}) and `names` ({address: label}, a largest holder's `what`). A vesting
  contract locks only until its end (the reader counts it only while its end is after the as-of time): when the end
  passes, what its owner sent it moves from locked to the owner's other places and the contract is a plain contract.
  The published exchange addresses (spec 42 rule (a)) are `pipeline/config/exchange_addresses.json`'s for the token's
  chain, bundled into the Worker (the reader's 17,690 for Ethereum: `publishedOn()`), so a new list reaches the relay
  with its next deploy. A largest holder's `what`: a name from the facts, else "DEX pool", "Vesting contract", "Contract" or
  nothing for a wallet (an EIP-7702 account is a wallet here, where the reader's older kinds cache, read before
  delegations, could say "Contract"). The 100 largest wallets' share (`lg.holders.wallets_top`): of the 400 largest
  holders that are not an exchange's (its contracts, its published addresses, the deposit addresses learned), those that
  are wallets, as the reader's `largest_wallets()` ranks them, re-ranked with the lists every 30 s; its holding is kept at
  each hour's end in the series, so `change_7d` is exact once the series is longer than seven days. Once an hour the
  candidates' code is read again: a smart wallet deployed after it first received tokens is a contract from then on, as
  the reader, which reads code when it runs, counts it. Agreement: the holders' `what` and the wallets tile agree with
  the reader at day one (in the test) and at day fourteen (by hand, `change_7d` -0.0033416829577115476 both).
- The guards (step 5, `feedLedger()` in `relay/worker.js`, `agreedRange()` in `relay/chain.js`). A range is applied only
  once two different endpoints agree on its transfers, empty included, each log's block, index and block hash compared
  (the chain reader's own answer counts as one; another endpoint is asked in the same request for the logs and the
  hashes; a third breaks a disagreement, and a lying endpoint is outvoted). The chain reader's ranges are queued; ranges
  the queue lost (a restart, the switch off, more than `LEDGER_QUEUE`) or that no two endpoints agreed on, the ledger
  reads itself from its cursor (from the facts' `from_block` before it has applied anything), up to the reader's
  block, halving a range refused or disputed. With each range the hash of the last block it applied is read again: a
  different hash (a block replaced deeper than the two held back) stops it, "a rebuild repairs it". At most
  `LEDGER_CAP` (3,000) transfers a tick, the rest waiting, cut at a block boundary. Amendment 1: the ledger's step is
  kept apart from the rest of the tick. A read or a lookup that fails leaves it `behind` (tried again next poll; the
  owner is told after ten minutes, `LEDGER_BEHIND_MS`); applying that fails stops it at its last good block (the
  transaction rolled back), and so does a replaced block: `lg.status` "stopped" with the reason in `lg.note`, its figures
  keeping their own time in `lg.ts` (so the page can say `As of`), one message to the owner ("The token's ledger
  stopped at block N (...). Its figures stay as of HH:MM UTC and the page says so; the price, volume, treasury and
  everything else carry on. ..."), tried again every minute (`LEDGER_RETRY_MS`) and at once on a new value of the OPS
  key, and one message when it applies again. Amendment 2: the operator's switch, OPS key `ledger` (the rehearsal's
  `rehearsal_ledger`), read once a minute: "off" pauses the ledger (`lg.status` "off"; it reads nothing, applies
  nothing), any other value runs it, and a new value tells a stopped ledger to try at once:
  `wrangler kv key put ledger off --binding OPS --remote`, then `wrangler kv key put ledger "on $(date -u +%FT%TZ)"
  --binding OPS --remote`. The hourly check (`AUDIT_MS`): every address scanned against the counters (all balances,
  the zero address's included, sum to nothing; the claims, recipients, holders and the five places claimed tokens are
  agree with the scan) and the distributor's balance at the ledger's block against the chain's `balanceOf`; when they
  differ, one plain line with the numbers ("The token's ledger fails its hourly check at block N: the distributor holds
  X on the chain and Y in the ledger. Nothing was corrected; its figures carry on."); it corrects nothing. A scan reads
  every address row: about 100,000 rows an hour on day one, 240,000 at day fourteen. `src.ledger` adds `status`,
  `since`, `queue`, `switch` and the last check (`audit`). `lg` adds `status` ("live", "behind", "stopped", "off") and
  `note` (why, when not live).

What readers are sent (`relay/hub.js`; `relay/reader.js` is a reader the page can lift):
- On connect a snapshot: `{"t":"snap","v":1,"epoch","seq","at","launch","tk","bar","bars","heads","market","src","lg",
  "lgl","lgs","first","cover","gap","events","more"}` (`first` since `relay5`), then `more` frames `{"t":"catch","ev"}`. After it, `{"t":"d","seq","ev",...}` frames
  with only what changed, at most every 500 ms; `{"t":"hb"}` after 30 s of nothing. Readers send nothing.
- `ev` is `[[seq, kind, data], ...]`: `transfer` {block, index, ts, from, to, tokens, tx[, burn]} (the page's
  `Ledger.transfer` input), `claim` {block, index, ts, tx, topics, data}, `tin` {block, index, ts, usd, n, tx}
  (`Ledger.treasuryIn`), `tout` {block, index, ts, usd, tx, to}, `bar` {start, o, h, l, c, v, closed, ref} plus, from
  `relay2` and when any configured venue reports sides, `buy`, `sell` and `net` (the minute's taker buys and sells in
  USD across venues, net = buy - sell: `Ledger.netBuy(start, net)`), `sides` (the venues counted, streaming the whole
  minute) and `gaps` (venues that lost trades in it) (`Ledger.kline`). State: `tk` {price, turnover, ts, ref, venues:
  {venue: [price, volume_24h_usd]}} (`Ledger.ticker`), from `relay2` with `net_24h`, `buy_24h`, `sell_24h` (the rolling
  24 hours of minutes: the closed bars held, saved with them across a restart, and the forming one), `net_from` (the
  first minute counted, ms: later than 24 hours back while less is held), `sides` (the venues reporting sides now, for
  the tile's coverage label) and `side_gaps_24h` (venue-minutes in the window that lost trades); `bar` (the forming
  minute, with the same buy, sell, net, sides and gaps), `heads` {chain: {n, ts}, treasury: {n, ts}}
  (`Ledger.treasuryAt(heads.treasury.ts)`), `market` (every venue's figures, basis, fx, freshness, and `sides`: whether
  it reports them), `src` (each source's status: a venue's `sides`, `gaps` (reconnects that lost trades) and `rest`;
  `docs` with the last read's time and status, kept across a wake since `relay2`; `reset`), `launch`.
- `lg` (`relay4`, spec 48 step 2): the ledger's figures as of its last block, in the shapes of the page's base file
  (tokens to the cent, shares to six places, as `preview/rehearsal.py` writes them): `{block, ts, genesis: {tokens,
  claimed, share, recipients, held, held_share, median, exited, exited_share, to_venues_24h, to_venues_share}, did:
  {at, rows: [{key, label, tokens, share}]}, bands: {rows: [{label, recipients, tokens, share, held_share}], median,
  edges}, holders: {count, bands: [{label, holders, tokens, share}]}, burn: {tokens, usd, share, last_24h, per_hour,
  per_day, spent_24h: null, transfers, from, treasury, list: the latest 100, newest first, [{ts, tokens, tx}]}}`. Whole in
  the snapshot, in `state.json` (what the hourly fallback file is written from) and in a resume's last frame; a `d` frame
  carries only the parts (top-level keys) that changed, which the reader merges (`relay/reader.js`); a part gone comes
  as null and `{"lg": null}` clears it. null until the ledger has applied a range. Not sent: `to_venues_minutes` (the
  relay rolls the 24 hours itself). A burn's dollars are at the relay's price when it applied the burn. `ts` is the time
  of the range's last block: its last log's where it has one, else the head's less 12 s a block on Ethereum (`slot` in
  `CHAINS`). `src.ledger` {block, at, transfers, rows_written, rows_read, error}. Two optional launch facts feed it:
  `exclude` (addresses the distributor pays that are not claims) and `supply` (whole tokens, for the shares of supply).
  Until the rebuild (step 7) reads the balances from the token's deployment, holders count only what moved since the
  ledger's first block (`from_block`). Holders' `change_24h`, `since_launch` and `at_launch` (from the hourly series)
  are in `lg.holders` from step 3.
- `lgl` (step 3): the two lists, `{at, recipients: [{address, tokens, held, share, held_24h, claimed_24h, change_24h,
  exited, where: {held, locked, exchange, pool, elsewhere}}], holders: [{address, balance, share, change_7d, what}]}`, a
  hundred rows each, in the shapes of the base's `top` and `holders.top`; re-ranked at most every 30 s (`LIST_MS`; about
  400 rows read each time), whole in a snapshot, by part (`recipients`, `holders`, `at`) in a `d` frame. About 37 KB
  (5 KB gzipped). `lgs` (step 3): the hourly series in the shape of the base's `hourly` without its market line, `{ts,
  claimed_share, held_share, holders, joined, left}`, every hour from the first claim's to the one in progress; whole in a
  snapshot, and in a `d` frame by its tail, `{at: k, <each array from index k>}`, which the reader puts in place of its
  arrays from k (usually the hour in progress: one point each). About 1.3 KB on day one, 17 KB at day fourteen.
- The connect address carries the reader's place: `?chain=<block>[.<log index>]&treasury=<block>[.<index>]&bar=<the
  start of its last closed minute, ms>` (its base's on first load), plus `epoch` and `seq` on a reconnect. Same epoch
  and a seq still held: a resume, the missed events in order. Otherwise a snapshot with every chain event after the
  reader's position (all held, when it gives none: a page without a base starts from the relay's first block), the
  treasury's after its own (the last 50 transactions without one) and the closed bars after its minute (up to a day's
  without one); `gap` names a domain whose position is older than what is held.
- The base the page carries on from is built by the existing hourly publish job, no new job, so the ring must hold at
  least an hour and a half of launch-day events. EDGE's busiest 90 minutes (31 Mar 2026, to 19:15 UTC, from its
  transfer logs) had 34,464 transfers and 19,987 claims, each claim also a distributor log: about 54,500 events (plus
  90 bars and some 180 treasury transactions) of the 150,000 the ring holds, and about 18 MB (276 bytes a transfer, 443
  a claim log) of its 40 MB. The size cap binds first: at that pace the ring holds about 3.3 hours. Its busiest single
  hour, to 18:54 UTC, had 22,969 transfers and 16,402 claims. The ring holds 150,000 events (EDGE's first six hours had
  76,103 transfers). A reader applies an event only past its last position, so nothing is applied twice.
- Before the venues open and before a token is followed (no outbound socket, no timer) the object may hibernate between
  alarms; its state is saved each tick, so the epoch and readers' places survive exactly. With a token or venues it saves
  every 30 s; after a restart the epoch goes on with its seqs and versions skipped past the saved ones (second round of
  the review, 5 Dec 2026), readers resume (from the edge's copy, which carries what came since the restore for five
  minutes), and the chain is read again from the saved block.

Cost, from Cloudflare's published prices (4 Dec 2026): an object in memory is billed 128 MB of wall time, so one
always on is 0.125 GB x 86,400 s = 10,800 GB-s a day: the Free plan gives 13,000 a day, the Paid plan 400,000 a month
(37 such days). Before the venues open it hibernates between 20 s alarms and is billed only while a tick runs: measured
locally, 0.85 to 0.98 s a tick and 2.5 to 3.7 s for a tick that reads the docs: with the docs every ten minutes about
4,200 s and 530 GB-s a day. Alarms
are requests (4,320 a day at 20 s, 17,280 at 5 s) and each `setAlarm` a row written. A page open is one Worker request
and one Durable Object request (the socket); readers send nothing, outgoing messages are free, and readers add no
duration. A launch day of 50,000 page opens: about 50,000 Worker requests and 67,000 Durable Object requests (with the
5 s alarms), inside the Free plan's 100,000 a day each only if reconnects stay under about one per open; on the Paid
plan nothing beyond the $5 (10 million Worker and 1 million Durable Object requests a month included). Not documented:
whether the messages the object receives on its own sockets to the venues count as incoming WebSocket messages (20 to
one request); if they do, BTC on Bybit and Binance alone (290 to 390 messages a minute) would be 21,000 to 28,000
requests a day, so the Paid plan is for launch week. A page without a socket should read `state.json` at most every 30 s: each read is
a Worker request even when the cache answers.

Local runs only, never deployed (`wrangler dev --var`): `VENUE_URLS` {"venue": "ws://..."}, `VENUE_REST` {"kucoin":
"http://.../bullet-public", "coinbase": "http://..."} (a venue's REST address: KuCoin's connect token, so a stub can
hand back its own socket address; Coinbase's stats base), `CHAIN_RPC` {"chain": ["http://..."]}, `DOCS_URL`, `LAUNCH` (the operator's facts without KV), `TREASURY=off`, and the cadences `TICK_MS`,
`IDLE_TICK_MS`, `CHAIN_MS`, `TREASURY_MS`, `DOCS_MS` and `DOCS_SLOW_MS` (the docs' fast and slow cadence; the end-to-end
run sets both to 2000), `FRAME_MS`, `LOOKBACK`. `relay/e2e/stub.mjs` plays the page's EDGE
replay at sixty times speed as a Bybit stream, a synthetic Upbit (a quarter of the volume, in KRW), a JSON-RPC chain
(one block per market second, every seventh request a 503) and the docs (the address appears at market minute 2);
`relay/e2e/readers.mjs` connects two readers, drops one and brings it back, opens a third late, and fails unless all
three end identical and equal to the recording. A stub that speaks MEXC builds its binary frames with
`relay/e2e/mexc_pb.mjs` (`mexcTicker`, `mexcKline`: the wrapper and field numbers the adapter reads). Run
`wrangler dev -c relay/wrangler.toml -c watch/wrangler.toml` so
the service binding connects (the watch without its secrets only logs the message). Port 8787 on the owner's Mac is
another dashboard: use another.

Deploying, from the owner's Mac (the reviewer's call; nothing here has been created in any account):

    cd watch && wrangler deploy                                  # the Notify entrypoint first (watch/entry.js)
    cd relay && wrangler kv namespace create variational-monitor-relay    # once; its id into relay/wrangler.toml
    cd relay && wrangler deploy
    curl -s https://varmonitor.xyz/live/state.json               # wakes the object; it sets its own alarm
    wrangler kv key put launch '{"at":"...","venues":[{"venue":"bybit","symbol":"VARUSDT"}]}' --binding OPS --remote

Before the first deploy the reviewer sets `LOCATION_HINT` (a var in `relay/wrangler.toml`: `apac`, `weur`, ...) to a
region where the configured venues answer: Binance refuses connections from some countries, and without a hint
Cloudflare places the object near the first request, which it then keeps. After deploying, read
`https://varmonitor.xyz/live/state.json` and check `src.venues`: every configured venue `up`, its `messages` rising and
no `last_error`; a venue refused from the object's region shows there. Every named export of `relay/worker.js` must be
a function.

Coinbase from Cloudflare (4 Dec 2026, 08:33 to 08:40 UTC): `Failed to subscribe` throughout, its price present (from
matches) and its 24-hour volume null, so the ticker channel was refused while matches flowed. From the owner's Mac
every channel subscribes (the recorded sample; the relay's User-Agent, a `CF-Worker` header and a repeated subscription
all pass too). Coinbase rejects a subscription past ten per product per channel per account (its published limits); an
unauthenticated connection from a Worker leaves from addresses Cloudflare shares, so BTC-USD's ticker was likely full
there: an inference, since the error's `reason` was not kept. `relay2` keeps it (`Failed to subscribe: <reason>` in
`last_error`), subscribes each channel on its own, and reads the 24-hour volume from Coinbase's public REST stats
(`/products/<id>/stats`, once a minute, the kind of plain HTTPS read the docs and the chain already make from Cloudflare)
whenever the socket has given none for 90 s; `src.venues.coinbase.rest` shows the last read.

Trades add messages: the trade streams roughly double a busy venue's messages (BTC: Bybit 168 in 20 s, Binance's
trades would be about 150 a second, which is why Binance's sides come from its candle). If Cloudflare counts the
object's incoming venue messages as requests (not documented), the Paid plan is for launch week either way.

The review of `relay4` at `7e78104` (4 Dec 2026, an independent reader; each fix has its test in
`tests/relay-review.test.mjs`, which fails on that commit):
- A range's answer counts only from an endpoint that returns the range's last block itself, in the same request: in the
  ledger's agreement that block's hash is part of each vote, an endpoint without it abstains and a range with fewer than
  two votes waits (two endpoints a few blocks behind answered `[]` and outvoted the one holding a transfer); the chain
  reader asks for the block with its logs, so an endpoint behind its head counts as no answer, and an empty answer
  stands only once a second endpoint holding the range answers empty too, else the range is read again next poll (the
  treasury's and the events' readers, the same code). Each reader range is queued with that block's hash.
- A queued range another endpoint refuses as too wide goes to the ledger's own reads, halving (it stalled the ledger for
  about half an hour of polls).
- The clock: a `setAlarm` that throws (storage refusing writes) no longer stops it (see the second round below for how
  it comes back); the owner is told once, from memory. The ledger's daily budget of rows written (`LEDGER_ROWS_DAY`,
  second round below) stops it with a plain status long before the object's own writes are at risk.
- Burns: counted in tokens only since the second round (no dollars anywhere in the ledger: below).
- A wallet row while claims are unknown: received, held, where and movements null, not 0.
- A vesting contract's end after a restart: the next end is worked out from every vesting contract kept.
- Wallet lookups that miss the edge cache: limited in the Worker per caller and per isolate (the numbers as the second
  round left them, below); the object answers at most 50 a second (`WALLET_RPS`); beyond, 429 with `Retry-After`
  (seconds). The page should say "Too many lookups right now: try again in N seconds" and keep the last answer.
- The reader count falls when a socket ends (once, a close and an error both counted once), and a reader told `stale` is
  closed by the object at once, so a reconnect storm counts each reader once.
- Smaller: the operator's switch is saved the moment it changes (an eviction right after "rebuild" does not start it
  over); "off" (and a stopped ledger) also stops the re-filing of lists, the hourly code check and the hourly check;
  every request inside the ledger's step waits no longer than what is left of its 1.5 s; the `lg_hist` note corrected.
- And one the review led to: Arbitrum endpoints answer `blockTimestamp: "0x0"` for their newest blocks, which the
  deployed relay3 took as the time (12 of its last 100 treasury payments at 14:56 UTC dated 1970-01-01, outside every
  24-hour window); a zero time is now read from the block. Compared with the hourly treasury file, relay3 passed over no
  payment from 12:11 to 12:58 UTC: the one minute it seemed to lack (12:13, $160.58) was its two 1970-dated transactions.

The review's second round (of `7d88ec6`, 5 Dec 2026; tests in `tests/relay-review-2.test.mjs`, each failing on
`3a1aead`, and `tests/relay-reconnect.test.mjs`):
- Readers end their ranges at the highest block a second endpoint also holds (finding A): `Rpc.heads()` asks every
  endpoint for its head at once, and a range ends at the second highest, less the blocks held back; it is read from the
  endpoint with the highest head first. Ending at the followed endpoint's own head, an empty filter (the treasury's
  outflows, the claims) waited for a second endpoint holding exactly that block, which on Arbitrum is rarely there, and
  the reader never moved. The heads measured (4 Dec 2026, 15:30 UTC, one sample a second): Arbitrum's three endpoints,
  the leader and the next 1 block apart at the median, 3 at the 90th percentile, 4 at most, the same block in 27 of 120
  samples, the third up to 10 behind; Ethereum's three at one block in 60 of 60 (the third 1 behind at most). Proven
  with K = 10 (three endpoints up to 10 blocks apart, never at one block, the followed one leading, then each in turn):
  the treasury reader, the token's reader (two blocks held back) and the ledger each move every poll, and a payment in
  the newest block comes once, at the next poll at the latest. What it costs a reader's eye: the gap from the leader to
  the second, 1 block (0.25 s) at the median, 4 (1 s) at most measured, 9 (2.25 s) within K; it delays a payment by a
  poll (20 s for the treasury, 5 s for the token) only when the gap straddles the poll. Three requests a poll for the
  heads instead of one.
- The ledger keeps the address lookups it finished between feeds (finding B, `kindsOf(..., {memo})`, a hundred
  addresses at a time, each hundred finished before the next): when its 1.5 s run out part way, the part of the range up
  to the first address still unknown is applied at once (whole blocks) and the rest waits for the next feed. A range
  bringing 500 new addresses with endpoints answering in 250 ms (ten requests, 2.5 s) moved the cursor in every feed
  (to blocks 128, 158 and 170: three feeds, the first inside the reader's poll); at `3a1aead` it never moved.
- The clock (item 3a): a refused arming makes the alarm handler throw after its tick, so the runtime runs the alarm
  again (2 s, 4, 8 ... six times); the instance tries again every 30 s while it lives; any request the object answers
  (a reader's socket, `state.json` past its two seconds at the edge, a wallet lookup, the watch's check at :15 and :45)
  sets a missing or overdue alarm; a new instance sets it on waking; the venues' timer while sockets are open. Never for
  a rehearsal object asleep on purpose.
- The day's rows (items 3b to 3d): the ledger counts the rows it writes, by UTC day, in its own saved state (saved with
  each range, so a restart keeps the count; a rebuild or reset carries the day's count over). The budget is the OPS key
  `ledger_rows_day` (`rehearsal_ledger_rows_day`; a whole number, 0 for none), else `LEDGER_ROWS_DAY` (60,000 in
  `relay/wrangler.toml` while the account is on the Free plan): set the key the day the plan is Paid, no deploy. Spent,
  the ledger stops ("its budget of N rows written today is spent") and carries on at 00:00 UTC, when the key is set
  above what is spent, or at once for the rest of the day on a new value of the OPS key `ledger` given while that stop
  is in force (never a "rebuild …" value, never without a stop: third round); each stop is told and
  each return ("applying again"), the alerts' half-hour cooldown aside. What else writes rows a day on the live object
  (Cloudflare counts a `setAlarm` and a put of the saved state as a row written each; not measured locally): its alarm,
  one per tick, 17,280 a day at the 5 s tick a token or venues bring (4,320 idle); its saved state, every 30 s once a
  token or venues are there (2,880), every 20 s tick before (4,320; with a token it was every 5 s tick, 17,280, now every
  30 s). So about 20,200 a day besides the ledger's 60,000: 80,200 of the Free plan's 100,000 for the account. The
  rehearsal object is a second object in the same account with the same costs: on the Free plan it runs beside the live
  one only with both budgets set so the sum fits.
- Burns (item 4): the page builder confirmed that no card on the four `$VAR` pages draws `lg.burn.usd` (the buyback
  card's dollars are the treasury's daily inflow), so the ledger no longer prices a burn at all: no `burn.usd`, no
  dollars per burn, no `usd` column in `lg_burn`, no price passed to `apply()`. One home per figure.
- Wallet lookups (item 7): the caller is checked before the isolate's ceiling, and an IPv6 caller is its /64 (one
  subscriber's or one device's block: a caller rotating addresses inside it stays one caller and cannot use up the
  ceiling for everyone); an IPv4 address is allowed 30 lookups in 10 s, an IPv6 /64 10, each isolate forwards 20 a
  second, the object answers 50. Why 30 for IPv4: a mobile carrier or an office puts many people behind one IPv4
  address (carrier-grade NAT); one person looks up a few wallets, so 30 in 10 s serves a crowd behind one address on a
  launch day, while the isolate's and the object's ceilings, not the per-caller allowance, are what protect the object
  (a single abuser gets 3 a second at most; many addresses at once still meet the ceilings). Cache hits are never
  limited.
- The reader count (item 8): a storm of 40 readers each told `stale` and reconnecting never counts more than 40 (the
  test drives the object's own `fetch()` with a stand-in for `WebSocketPair`; at `7e78104` it counted 2 after one).
- A restart keeps the epoch (the reconnect path): after a deploy every reader came back in a new epoch, so the page could
  resume from the edge's copy only by place, which needs, per domain, an event of that domain in the copy at or before
  its place; the copy's 100 events at launch are nearly all transfers and bars, so the treasury's place was never shown
  covered and nearly every reader had a snapshot built. Now the epoch goes on: what the instance before issued after
  its last save is lost, so the new instance's seqs and state versions start 10^9 past the saved ones (`gaps`); a live
  reader holds a seq in that skipped range, a resume finds what came after it by search, and for 5 minutes after a
  restore `state.json` carries every event since it (at most 5,000) and the 100 before, so the page's own rule (the
  same epoch, its seq at or after the copy's first) resumes it from the copy. The events lost with the old instance come
  again as the readers re-read from their saved cursors; the page drops an event at or before its place. Measured on
  EDGE's busiest minutes with the treasury's recorded payments, 1,000 readers live at a restart: before, 0 from the
  edge's copy and 1,000 snapshots built; after, 1,000 from the copy, 0 snapshots; the copy 261 KB (54 KB gzipped,
  956 events) for those 5 minutes, 28 KB otherwise. The page sends nothing different.
- Waiting for another endpoint, everywhere it happens, and what the operator hears when it cannot:
  - a reader's range end (the treasury, the token's events): moves when two endpoints answer their heads in a poll; with
    one, the poll fails ("only <host> answers") and the owner is told after 6 failed treasury polls in a row (2 minutes
    at 20 s) or 12 failed chain polls (1 minute at 5 s), and again when it reads again (`trouble`);
  - an empty list in a reader's range: stands once a second endpoint holding the range's last block answers empty; the
    range's end makes sure two hold it, so it waits only while the second fails to answer; then as above;
  - the ledger's agreement on a range: two endpoints that hold its last block return the same logs and the same hash for
    it within the ledger's share of the tick; a queued range not agreed is read by the ledger itself, halving to one
    block; a block that still does not agree leaves the ledger `behind` ("no two endpoints agree on block N"), told after
    10 minutes behind (`LEDGER_BEHIND_MS`) and when it has caught up; a block replaced after it was applied stops it
    (told once, repaired by a rebuild).

The review's third round (of `10022fb`, 5 Dec 2026; `tests/relay-review-3.test.mjs` and the whole class in
`tests/relay-endpoint-states.test.mjs`, each failing on `10022fb`):
- The budget lift: a new value of the OPS key `ledger` lifts the day's budget only while a budget stop is in force today,
  never for a "rebuild …" value; the amount is the OPS key `ledger_rows_day` and nothing else. (The review saw 488 rows
  written against 200 with the ledger live.) On the Free plan the 60,000 rows stop the ledger about an hour into a
  launch the size of EDGE's (about 11,000 transfers): by design; the owner upgrades before the launch and the budget is
  raised by the key.
- A reader's poll is bounded: at most `READ_MS` (2.5 s) in all, every request cut at what is left of it (a stamp of the
  blocks' times gets at least 0.5 s more), its heads' step at most `HEAD_MS` (1.2 s) and over as soon as two endpoints
  answer within the margin with the lower one able to move the reader; a range cut short by the time is halved for the
  next poll. Endpoints are asked in the order of the last heads (the last that answered, then those that answered,
  highest first; one that did not answer its head in time is asked last, or not at all for a confirmation). One endpoint
  timing out took a poll 8,014 ms and a tick about 16 s; now a poll with one slow endpoint takes under 1 s.
- Trouble is a failure: a poll that reads but finds the second head more than the margin (`LAG_S`, 60 s of the chain's
  blocks: Arbitrum 240, Ethereum 5, Base and Optimism 30, BSC 80, HyperEVM 60) behind the leader with no two endpoints
  agreeing, or its range's end standing for `STUCK_MS` (60 s) while the leader moves, or no endpoint's head moving for
  60 s, counts as a failed poll with its own line; a leader alone more than the margin ahead of two that agree is a
  wrong head, left out of the poll and said in the status. The owner hears it after ALERT_TREASURY_FAILS (6) or
  ALERT_CHAIN_FAILS (12) in a row, before the venues open too (the readers' alerts no longer wait for them).
- The class, 84 combinations of three endpoints' states (healthy; behind 3 blocks; far, the margin and 20 behind but
  moving; stuck, its head frozen; slow, answering after the timeout; down, HTTP 503; ahead, a head 100,000 blocks ahead
  that serves the real blocks honestly), for each of the treasury's reader, the token's reader and the ledger, each run
  two ways (one range a poll with every log's time; a catch-up of four ranges a poll with every log's time zero, as
  Arbitrum's newest blocks have): 504 runs (fourth round). In every cell: with two or more healthy (at the head, or
  behind within the margin) it moves every poll; it never passes over a log an honest endpoint holds; when it stops, or
  once it has read all it could but stays more than the margin and a poll's blocks behind the real head while an
  endpoint shows that head, the owner is told within 200 s (the treasury, read every 20 s) or 125 s (the token, every
  5 s) with a line naming an endpoint and its block; no poll takes longer than its bound (the ledger's share at most
  `LEDGER_MS`, 1.5 s). The worst tick, both readers and the ledger at their bounds, is about 7.5 s. The cells (the
  treasury's, one range a poll; the token's and the catch-ups differ only in which of two lines comes first):
  - moves every poll, nothing to tell (20): two of healthy and behind with a third that is not ahead (16); and two far
    with far, stuck, slow or down (4): no endpoint shows the real head, so it follows them 40 blocks behind, untold;
  - moves every poll, told "H has been more than N blocks ahead of … for 1 min while moving, left out" (6): healthy or
    behind pairs with ahead (3: a wrong head, rightly told); healthy or behind with two far, and two far with ahead (3);
  - moves every poll, told "the endpoints' heads are N blocks apart" (12): one of healthy, behind or far with far, slow,
    down or ahead, where no two agree;
  - moves, but not every poll, told (6): a stuck endpoint between the leader and an honest second (5), and slow with two
    ahead (it reads what the wrong-headed two serve honestly, a range at a time as the halving finds it);
  - stops, told "no second endpoint has passed block N … while H moved on", "heads apart" or "left out" (12): one of
    healthy, behind or far with two stuck, or with stuck and slow or down; stuck with slow or down and ahead; two stuck
    with ahead;
  - stops, told "only H answered its head" (15): one answering endpoint with two of slow and down;
  - stops, told "no endpoint's head has moved past block N" (3): two stuck with stuck, slow or down;
  - stops, told "no endpoint answered its head" (4): three of slow and down;
  - stops, told "blocks A to B (to the second head, H's) could not be read" (6): two ahead with any third but slow: the
    wrong heads are the majority, so the range's end is a block no endpoint serves.
- Not handled, on purpose: when no endpoint is at the real head (none healthy or behind: 35 of the 84 combinations) no
  rule can see how far behind the reader is; it is told only when it stops or the heads it sees disagree, and in the 4
  cells above it follows silently. An endpoint that serves a wrong list for blocks it holds (a non-empty list missing a
  log: the reader takes a non-empty list from one endpoint; the ledger's agreement catches it for the token, the
  treasury's reader does not, since confirming every non-empty range would double its requests). Two wrong heads (told,
  not overcome). One provider whose servers disagree from request to request (not modelled).

The review's fourth round and the deploy (5 Dec 2026; `tests/relay-review-4.test.mjs`, `tests/relay-faults.test.mjs`):
- A reader's place moves in exactly one statement (`this.next = to + 1` in `LogReader.poll()`), after the range has been
  read whole (`readRange()`: its logs, the confirmations of empty lists, its blocks' times) and handed over (`hand`: the
  relay gives the hub the range's events all at once, `Hub.events()`, or none); anything that fails before leaves the
  place where it was and the range is read again. (A block-time request failing in a catch-up had moved the place past
  ranges whose payments were never handed over: lost until the hourly base.) Fault injection, 64 points: each
  endpoint's head, each range's logs, its confirmation, its block times and its hand-over, in a one-range poll (7) and
  a four-range catch-up (19), for the treasury's reader and the token's (52), each made to throw and, separately, to
  time out (the hand-over to throw); the ledger's feed (7: its agreement and its lookups on two queued ranges; with the
  queue lost, its own read's agreement, block times and lookups); the hub's hand-over (5). Asserted: no event lost,
  none twice, the place at the end of the last range handed over. At `82289f4` the readers fail at "catch-up, block
  times #2" (the review's case); the ledger's feed passes there too.
- A leader left out (more than the margin ahead of two that agree) for 60 s while its head moves is trouble, told: two
  moving endpoints 300 blocks behind no longer hold the reader back unnoticed.
- Found on the way: the line that starts a reader with no place yet `lookback` blocks back was lost in `82289f4`'s
  rewrite (a fresh reader would have read from block 0); restored, with a test.
- Alerts before a launch (the coordinator, 5 Dec 2026): a reader's trouble is told once the launch facts carry `at` and
  it is within 24 hours, or the venues are open; before that it is counted and shown in `src.treasury` and `src.chain`
  (`fails`, `trouble`) and told to nobody: before a launch nothing on a page depends on it, and a line the owner cannot
  act on at night teaches him to ignore the channel. The watch still tells him if the relay itself stops.
- The write budget on the Paid plan (bought 5 Dec 2026, about 16:25 UTC): `LEDGER_ROWS_DAY` is 4,000,000 in
  `relay/wrangler.toml` and the OPS key `ledger_rows_day` overrides it. One notice a day at 80%: "The token figures have
  used 80% of today's write budget (3.2M of 4M); they stop at 100% until 00:00 UTC unless the budget is raised." Cost
  (Cloudflare's pricing page, read 5 Dec 2026: 50 million rows written a month included, then $1.00 a million; 25
  billion rows read included, then $0.001 a million; 5 GB-month stored included, then $0.20): a day at the full 4
  million rows is $4.00 once the month's included 50 million are used (twelve and a half such days a month are
  covered); the object's own alarms and saved state, about 20,200 rows a day, $0.02; the reads and the storage at
  EDGE's scale (about 2.9 rows read a transfer, 55 MB on day one) round to nothing.
- The upgrade, proven on one persisted storage under `wrangler dev`, stand-ins only (repeat it with
  `git archive b50897b relay watch pipeline | tar -x -C <dir>` then `node relay/e2e/upgrade.mjs --old <dir>`, about
  four minutes; `--old-s 60 --new-s 40` takes two and a half): relay3 ran 60 s with a reader connected and stopped;
  relay4 woke on its storage with the same epoch and seq (relay3 saves each tick before a launch, so nothing is
  skipped), resumed relay3's reader ("resume"), ticked and read the treasury on; it stopped; relay3 woke on what relay4
  had saved, kept the epoch, resumed relay4's reader and read on. No exception in any of the three logs. This is the
  state production holds tonight (the treasury only, no launch facts, no venues).
- The way back (`wrangler rollback`, from `relay/`): before a launch nothing else is needed; relay3 wakes on relay4's
  state and readers resume. After a launch (venues open, a token followed) relay3 starts a new epoch (relay4 does not
  save each tick then), so every reader gets a snapshot; the token's ledger figures (`lg`, `lgl`, `lgs`) leave the wire,
  since relay3 has no ledger, and the page has none from the relay until the roll forward; the ledger's tables stay in
  storage untouched. Rolling forward again, relay4 keeps relay3's epoch with its seqs skipped past and the ledger reads
  on from its own block. No operator key is needed either way.
- The deploy checklist, tonight and on launch day:
  1. The watch: unchanged since `b50897b` (`git diff b50897b relay4 -- watch/` is empty). Do not deploy it.
  2. From `relay/`: `wrangler deploy`. Note the version id it prints.
  3. Read https://varmonitor.xyz/live/state.json twice, 30 s apart. The object woke and ticks: `src.ticks.n` grows and
     `src.ticks.last_at` is within the last 30 s; `epoch` is the one it had before the deploy. The treasury reader is
     up: `src.treasury.up` true, `src.treasury.next` grows, `src.treasury.fails` 0. The ledger is dormant with no token:
     `src.chain` and `src.ledger` are null. `src.role` is "live" and `src.alerts.open` is empty.
  4. The operator key: `wrangler kv key put ledger_rows_day 4000000 --binding OPS --remote` (the deploy's default too;
     set it so the budget is the key's to change).
  5. If the first tick fails (state.json does not answer, or `src.ticks.last_at` does not move within a minute):
     `wrangler tail` for 30 s to catch the error line, then `wrangler rollback` to the version before (relay3) and read
     state.json the same way; send the error line to the reviewer.
  6. After the owner instructs the operator to arm: write verified launch facts and the Boolean `public_armed: true` in the public OPS key `launch`. From 24 hours before `at` the readers'
     troubles are told; once the token is followed `src.chain` and `src.ledger` appear (`src.ledger.status` "live");
     the 80% notice says when to raise `ledger_rows_day`.

The exchanges' published addresses from Binance's and OKX's own archives (item 9, 5 Dec 2026, on the owner's go):
- `pipeline/config/exchange_addresses.json` keeps its per-address entries and gains bulk lists (`lists`, one per chain
  and label: `chain`, `network` as the exchange names it, `as_published`, `kind`, `source` the archive's address on the
  exchange's own server, `file`, `snapshot`, `sha256_16`, `addresses` sorted), written by `tools/exchange_archives.py`
  from the downloaded zips (read as text, `python3 -I`; a re-run reproduces the file byte for byte). Binance,
  `PR12NOV26_HotCold.csv` (12 Nov 2026): Ethereum 111, BSC 75, Arbitrum 39, Base 23, Optimism 18, HyperEVM 11 (its
  "HYPE" network), 19 of them filed under "third party custodian name: Ceffu"; its 881 MB deposit file is not read.
  OKX, `okx_por_2026110100_V1.csv` (1 Nov 2026): Ethereum 17,383 (165 signed "I am an Okcoin address", filed under OKX
  with that label), Base 572, Arbitrum 119, Optimism 104. With the per-address entries, on the relay's chains:
  Ethereum 17,690, Base 595, Arbitrum 197, Optimism 122, BSC 75, HyperEVM 11. A new snapshot: download both archives
  from the exchanges' servers, run the tool with their paths and URLs, change the dates in the file's note, re-make the
  agreement fixture (`relay/e2e/ledger_fixture.py`: the reader's figures depend on the list), deploy.
- `publishedOn()` (`relay/classify.js`) and the reader's `exchange_addresses()` take both forms. `publishersOn(doc,
  chain)` is the coverage the page's line is made from, never typed: `[{exchange, addresses, snapshot}]`, the largest
  first (Ethereum: OKX, Bybit, Binance, KuCoin, MEXC).
- Cost: the Worker's bundle went from 279.29 KiB (68.70 KiB gzipped) to 1,333.12 KiB (485.59 KiB gzipped), by
  `wrangler deploy --dry-run`, against 3 MB gzipped on the Free plan and 10 MB on the Paid plan; evaluating the module
  8.5 ms before, 13.4 ms after (Node). Memory: the parsed file, 1.5 MB in every isolate; the object's set for the
  token's chain, 1.8 MB for Ethereum's 17,690, 0.04 MB for Arbitrum's 197. Should it matter: one file per chain,
  loaded with `await import()` in `openLedger()`, so only the token's chain's list is ever evaluated and the edge
  Worker evaluates none (the bundle stays the same size).
- EDGE: two OKX addresses appear in its fortnight. `0x91d40e…8debe` (an OKX hot wallet: LINK, UNI, PEOPLE, USDG in the
  archive) received 4,086.81 EDGE by 14 Apr; `0xe2be15…32bb2d` (8.20 USDC in the archive) received 4,057.55 from
  edgeX's spot contract and swept it to the first. Figures moved: on day one, recipients' tokens sent to exchanges
  +7.20 (17,810,919.31 to 17,810,926.51, out of "elsewhere") and one more deposit address learned (389); on day
  fourteen +28.26 (22,119,165.89 to 22,119,194.15) and three more (628). Recipients, holders, bands and the largest
  wallets did not move. The fixture was re-made from the reader with the new list; the agreement tests pass unchanged
  at both blocks and on workerd.
- A deploy that changes the list under a running ledger: the ledger keeps a digest of the list it filed with
  (`s.pub`) and says so once (`pubChanged`; the owner is told, `ledger:published`): new transfers are filed with the
  new list, earlier ones stay as filed until the rebuild command above.

The relay on a viral day (spec 49, `relay4`, 4 Dec 2026; local measurements on the owner's Mac, never the deployed relay):
- The ledger on workerd's own SQLite (`relay/e2e/ledger_workerd.mjs`: the object under `wrangler dev`, its
  `ctx.storage.sql` and `transactionSync`, EDGE from `token_block` to 31 Mar 2026 24:00 UTC at the deployed cadence,
  compared through a local-only debug door, `LEDGER_DEBUG=on`, which only that script sets): every figure agrees with
  the unrounded reader, as on Node's SQLite. The runtime's own counts (the cursors' `rowsRead` and `rowsWritten`, what
  Cloudflare bills, index entries included): 1,016,832 rows written and 533,294 read for the day's 187,045 transfers
  that move tokens (319 move nothing and are skipped), 5.44 and 2.85 a transfer while catching up 3,000 a tick, against
  the note's estimate of about 8; the schema statement on a wake reads 1 row and writes 2; 106.6 MB of SQLite at day's
  end; 65 ticks, the longest 3.6 s, workerd's CPU 25 s in all. While catching up, the ledger's own share of a tick was
  at most 0.73 s (the rest of the longest ticks, up to 3.8 s, was the chain reader reading 2,000 blocks a poll and
  turning their transfers into events; that happens only after downtime). Nothing the real SQL
  does differed from the Node stand-in for the ledger: the largest statement binds 90 values (Cloudflare's limit is
  100), statements are short, no value is large, `transactionSync` holds only synchronous work, and the stand-in now
  reports `rowsWritten` (table rows only; workerd's count is the billed one). `tests/relay-workerd.test.mjs` runs five
  of EDGE's blocks through `wrangler dev` and the same through Node in the local suite (skipped without `wrangler`):
  the same figures to the base unit. The busiest hour at its own pace (31 Mar 2026 18:00 UTC, four minutes): 1,120 transfers, 45 ticks
  of 102 ms on average, the ledger's share at most 10 ms and workerd's CPU 13 ms a tick; the longest tick, 4.5 s, was the
  first after waking (the docs and the token's opening), not the ledger. At that pace the runtime counted 6.06 rows
  written and 9.5 read a transfer (the reads include the two lists' fixed 400 rows every 30 s, about 48,000 an hour
  whatever the pace: at a launch's 20,000 transfers an hour, 2.4 of those a transfer).
- The ledger's share of a tick is bounded (amendment 1): at most 3,000 transfers (`LEDGER_CAP`), eight reads of its own
  (`LEDGER_READS`), 500 new addresses looked up for one range (`LEDGER_KINDS`: a range bringing more is cut at a block
  boundary) and 1.5 s of the tick's wall time between ranges (`LEDGER_MS`); what is left waits for the next tick.
  `src.ledger` shows `tick_ms`, `tick_max_ms` and the runtime's `rows`.
- Readers at once (`relay/e2e/load.mjs`: the relay under `wrangler dev` with the ledger on, a stand-in Bybit sending a
  ticker every 100 ms whose price is its sequence number, twenty trades a second, EDGE's busiest hour on the chain at
  its own pace; delay is from the stand-in's send to a reader holding that price): 500 readers, workerd 0.08 s of CPU a
  second, the delay 93 ms at the median and 134 ms at the 99th percentile, 150 KB and 115 frames a reader a minute;
  2,000 readers, 0.19 s a second, 116 and 173 ms, 133 KB and 109 frames; 10,000 readers, 8,118 of them opened and the
  object fell behind (frames 26 s late, `state.json` unanswered, 0.57 s a second of CPU and 3 GB in workerd's
  processes); 5,000 readers, 0.17 s a second, frames every 1.5 s by the rule below, the delay 165 ms at the median and
  996 ms at the 99th percentile, 116 KB and 45 frames a reader a minute, and the object's own broadcast to all 5,000
  took 27 ms (43 at most). So sending is cheap inside the object (about 5 µs a socket and frame); what failed at 8,000
  to 10,000 readers, and in a storm of 5,000 closed and reopened at once, was `wrangler dev`'s local proxy, before the
  object. workerd's numbers include `wrangler dev`'s own local proxy (which also drops upgrades that
  arrive by the hundred: the script opens 50 at a time); Cloudflare's edge is not in that path, so these place the
  limit rather than measure Cloudflare. Of Cloudflare's limits the one met first is the one thread's time (sending to
  every socket, then building what readers are sent), not the 32,768 sockets an object may hold: at 27 ms a broadcast
  for 5,000, 20,000 readers would take about 110 ms a frame, which the rule spaces to every 5 s (2% of the thread). The
  128 MB applies to the isolate, not to workerd's processes measured here, and was not what stopped any run; the dress
  rehearsal on Cloudflare is where it can be read.
- What the relay does when it cannot keep up, by rule (`frameMs()`): frames every 500 ms up to 2,000 readers, 500 ms
  more for each 2,000 more (`FRAME_READERS`), at most every 5 s (`FRAME_MAX_MS`), and never oftener than four times the
  last broadcast took (sending at most a quarter of the object's time); the figures stay right (state is latest-wins,
  events are chunked, nothing queues beyond a frame's events). Past `MAX_READERS` (20,000) a new socket is refused
  with 503 and `Retry-After: 30`; the page's relay source then reads `/live/state.json` every 30 s from the edge and
  says `As of`. `src.readers` shows connected, the frame interval, refused, and the last and largest broadcast's ms.
- A reconnect storm (every socket closed and reopened at once, as after a deploy): a snapshot built per reader cost
  workerd 0.48 s for 500 readers and 1.79 s for 2,000 (52 KB a reader; readers asking the same now share one build, and
  the state text is built once per change); 10,000 took 85 s of CPU and 153 s, with 2,960 failing. The edge path: the
  reader reads `/live/state.json` (cached at the edge two seconds, three hours of bars, the last 100 events) and opens
  its socket with that snapshot's `epoch`, `seq` and `ver` and `snap=edge`; the object resumes it from its seq (found
  by a binary search, not a scan of the ring) and sends only the state fields changed since `ver`: 500 readers in 2.3 s at
  471 bytes each. A reader asking `snap=edge` that cannot resume (a reset's new epoch, or a seq the ring no longer holds) is told
  `{"t":"stale","epoch","seq"}` instead of a snapshot built for it, and reads the edge's copy. The page today
  (`site/js/relay.js` `relaySource`): after a drop it tries again in 2 s, doubling to 60 s, with no jitter, and opens
  with its base's place (a snapshot built per reader). For the page builder: jitter the first retry over 0 to 5 s and
  each later one by plus or minus half; on every (re)connect read `/live/state.json` first, then connect with its
  `epoch`, `seq`, `ver` and `snap=edge`; on `stale`, read it again and reconnect.
- Messages on the object's own outbound sockets: Cloudflare's pricing page
  (https://developers.cloudflare.com/durable-objects/platform/pricing/, read 4 Dec 2026) says "There is no charge for
  outgoing WebSocket messages, nor for incoming WebSocket protocol pings. For compute requests billing-only, a 20:1
  ratio is applied to incoming WebSocket messages" and "The 20:1 ratio does not affect Durable Object metrics and
  analytics, which reflect actual usage"; it does not say whether messages arriving on sockets the object opened itself
  count. To settle it on the dress rehearsal: read the relay's Durable Objects requests in the dashboard (or GraphQL
  `durableObjectsInvocationsAdaptiveGroups`) for an hour with the venues open and no reader: about 720 an hour (the
  alarms) means they are not counted; about 120,000 more (the venues' 34 messages a second) means they are. The
  rehearsal of 4 Dec 2026 (HYPE on eleven exchanges, 12:52 to 13:10 UTC) read 36,181 messages in 18 minutes, 34 a
  second on a quiet market (OKX 9,173, Bybit 6,664, Bitget 4,944, Coinbase 4,739, Gate 2,368, Upbit 2,068, MEXC 1,790,
  Hyperliquid 1,655, Binance 1,324, KuCoin 1,074, Bithumb 382): if counted at 20 to 1, 4.3 million requests a month,
  $0.50 beyond the Paid plan's included million; at ten times that rate all month, $6.40; counted one for one, $13. On
  the Free plan they alone would pass its 100,000 requests a day.
- The chain endpoints. The deployed relay's counters could not answer "since 08:33 UTC": they lived in memory, and before
  the venues open the object hibernates between alarms, so they started again at every wake. They are now kept per
  endpoint (its host only), by how each request ended (`ok`, `http_429`, `http_5xx`, `http`, `timeout`, `empty`: an
  empty `eth_getLogs` another endpoint answered with logs, `range`, `other`), saved with the state across wakes, in
  `src.endpoints` with the time they start from. The rehearsal's treasury reader made 289 requests in 18 minutes (16 a
  minute) with 12 failures, the last `arbitrum.gateway.tenderly.co: HTTP 429` (the live object's
  `arbitrum-one-rpc.publicnode.com: HTTP 429`). Why 16 and not the 3 to 9 written before: every 20 s the head, the
  logs (both filters in one request), and since `relay2` each empty answer asked again of every other endpoint until
  one had logs: the "out" filter is almost always empty, two more requests each poll, "in" often too. Now an empty answer
  stands once a second endpoint answers empty too (the ledger's own rule): 3 or 4 requests a poll, 9 to 12 a minute. A
  page's `?treasury=<block>` adds nothing: a reader's place only chooses what its snapshot sends; no reader makes the
  object read. With the ledger's rule (two endpoints must agree): at the rehearsal's 4.2% failed requests and three
  Ethereum endpoints failing independently, about 0.5% of polls stall (three or four an hour), each for one poll; the
  page says `As of` only once the ledger is more than 36 s behind the chain reader (`LEDGER_LAG_S`, three Ethereum
  blocks), about seven polls in a row, which takes an outage, not chance: one endpoint throttled for minutes (strangers
  share the Worker's addresses) leaves the other two to agree, two throttled stop the ledger until one is back.
- A keyed endpoint (optional): the relay asks it first on its chain and keeps the public endpoints behind it (the
  agreement's second vote, about 0.2 requests a second), and works the same without it. The owner's two minutes: make a
  free account with a JSON-RPC provider that serves Ethereum mainnet (Alchemy, Infura, QuickNode or dRPC, say) and copy
  the HTTPS endpoint it gives (the key is in it); then in Terminal `cd ~/variational-monitor/relay && wrangler secret put
  CHAIN_KEYED` and paste `{"ethereum":"https://…"}` when asked. It goes to Cloudflare only (never the repository, a file
  or a log; the relay shows only its host), and `wrangler secret put` deploys the Worker's current version with it at
  once. `wrangler secret delete CHAIN_KEYED` takes it away.
- One rule for the first minute (the rehearsal's net of -$631K against the page's +$140K): bars, and the 24-hour buys,
  sells and net, start with the minute that begins a minute before `at`; minutes before it (a stand-in that trades
  already, a market that opens early) are neither sent nor counted. The page's first trade is the same rule (a candle
  starting no earlier than a minute before `at`), so the two agree; the exchanges' own 24-hour volume and the price stay
  theirs. A launch time moved earlier after the fact does not bring back minutes already skipped.
- Coinbase's 24-hour volume, which the rehearsal read 0.76% behind its own ticker: from Cloudflare its ticker channel is
  refused, so the volume comes from its public REST stats, now every 10 s (was once a minute) once the socket has given
  none for 30 s (was 90). Coinbase's published limit for public endpoints is 10 requests a second per IP, 15 in bursts
  (https://docs.cdp.coinbase.com/exchange/rest-api/rate-limits): one read in 10 s is 1% of it, even from an address
  Cloudflare shares; a refused read only leaves the last volume standing (`src.venues.coinbase.rest`).
- The operator's launch tool (`relay/tools/facts.mjs`, run on the owner's Mac): from a chain and a token address it
  proposes `decimals`, `supply`, `token_block` (a search on `eth_getCode`; an endpoint without old state says so),
  `distributor` (the contract paying the most distinct addresses while paid by few), `from_block` (ten blocks before its
  first payment), `claim_topics` (its most frequent event around then), `pools: []` and `vesting: {}` (the relay finds
  token0 pools and OpenZeppelin vesting itself; other contracts among the largest holders are listed to identify) and
  `burn`, each with a transaction or call to open on the explorer and a confidence word (a guess is printed and left out
  of the JSON); with `--symbol`, each of the eleven exchanges' spot market for that base, its listing time where the
  exchange gives it, price and 24-hour volume in USD, flagging a price more than 20% from the median as perhaps another
  token, each venue left out of the proposal to confirm against its announcement; `exclude`, `exchange`, `names` and
  `at` it leaves to the issuer's pages, saying so. It prints the proposed JSON, the diff against OPS (`--ops`, read with
  wrangler) and the `wrangler kv key put` line; it puts nothing. Dry run on EDGE (`tests/relay-facts-tool.test.mjs`, the
  agreement fixture's stand-in chain at day one): exactly the facts the agreement tests open the relay with for
  `decimals`, `supply`, `token_block`, `distributor`, `from_block`, `pools`, `vesting` and `burn`; it differs where only
  the issuer's pages can say (`exclude`, `exchange`, `names`) and on `claim_topics` (the stand-in serves no distributor
  events; the agreement tests do not use it); edgeX's spot contract is listed among the contracts to identify. Its
  exchange part on the answers recorded 4 Dec 2026 for base EDGE: nine exchanges list one, and the four whose price
  stands apart (Upbit, Bithumb, Coinbase, Gate, about $0.07 against $0.21) list another token called EDGE, as spec 42
  found.

State: deployed 4 Dec 2026 08:30 UTC from `ea666df` (the watch with `Notify`, the KV namespace as `OPS`,
`LOCATION_HINT = apac`), then `relay2` (`721171c`) at 10:15 UTC: buys and sells, Coinbase's volume, `src.docs` (it
filled at the first docs read after the deploy, 10:40:49 UTC: the copy saved before carried no `docs`), the reset,
`VENUE_REST`, MEXC frames, the chain's empty answers. `relay3` (alerts, the watch's relay check and earlier held-build
message at :15 and :45, the rehearsal object and path) built and tested locally, not deployed; deploying it needs the
watch deployed again (its new cron and its `OPS` binding) before the relay. End to end at `bcf4fc1` (`wrangler dev`,
the EDGE day-one replay, 360 market minutes at 60x, 76,103 transfers, Bybit and the synthetic Upbit): the docs gave the
address at market minute 2, the watch logged the message (no secrets locally), the chain reader fell over to the second
endpoint on the stub's 503s; reader B dropped at 120 s and resumed 15 s later from its sequence (2,931 missed events),
reader C opened at 200 s with no base; A, B and C ended with identical transfers (76,103, 178,829,179.4465 tokens, the
recording's), 360 closed bars and the same ticker. Live, 4 Dec 2026 02:05 to 02:10 UTC, BTCUSDT on Bybit and Binance and
the real treasury: Bybit 198 to 299 messages a minute, Binance 90, one connection each for five minutes, 90 to 98 frames
a minute to a reader, one closed bar a minute, Binance the reference ($7.03B of $9.48B), the treasury two transactions
a minute (109 to 156 USDC transfers), six requests a minute. Before the venues open the object hibernated between
alarms (its constructor ran again before each) and the reader's socket and frames carried on.

The outside audit's round (`relay5`, 5 Dec 2026, spec 51; not deployed: `main` keeps `relay4`). Each finding was
reproduced by a test that fails on `7505444` before it was fixed (`tests/relay-audit.test.mjs`, its stand-in chain and
object in `tests/relay-audit-kit.mjs`; item 10's cells in `tests/relay-endpoint-states.test.mjs`):
- B01, what the ledger covered is saved state: the first block it applied (`s.first`) and the block its flows counted
  from (`s.flows`) commit with the cursor. A `token_block` the coverage does not reach (given late, or before the first
  block read) leaves holders, the burn and the genesis total null; a `from_block` that differs from what the flows
  counted from leaves every claim figure null; the operator is told once per fact and value, and `src.ledger.uncovered`
  lists them, until a rebuild reads from there. Before the first range the facts move the start.
- B02, the distribution's size: what the distributor held as the window opened (its net receipts before `from_block`,
  known only with the balances from `token_block`) plus what it received after. Every share of it is null while it is
  unknown or zero. EDGE's distributor was funded inside the window: no figure moved.
- B03: the hash of the ledger's last block commits with the cursor (`s.hash`); a part cut short of its range ends at its
  last transfer's block, whose log carries the hash. A restart verifies the next range against it.
- B04: a range's vote is the endpoint that supplied its logs (a confirmer's logs are its own vote), and two answers agree
  only on the logs' content too (contract, topics, data, transaction), not only block, index and hash.
- B05: one burn rule (`chain.js` `burnSet`): the zero address, `0x…dead` and the facts' `burn`, for the events, the total,
  the list and the days; a burn before the claims window counts. EDGE has no transfer to the zero address.
- B08: `lg.status` "behind" (with the reader's line in `lg.note`) once the chain reader has failed `ALERT_CHAIN_FAILS`
  (12) polls in a row, "live" again on its next clean poll.
- B09: a followed token whose ledger did not open is opened again every tick (`src.ledger.status` "unopened" with the
  error; told after `LEDGER_BEHIND_MS`).
- Item 10, the treasury reader's 3 min 39 s stall of 4 Dec 2026 21:10 UTC: publicnode led the heads but refused the logs
  of a range starting some blocks back ("-32602 Archive requests require a personal token"); the range ended at the
  second head (arb1's), tenderly sat a few blocks under it, so no endpoint could confirm an empty list until the heads'
  order changed. `Rpc` now learns each endpoint's reach from its answers (`ArchiveRefused`, counted `archive` in
  `src.endpoints`, remembered ten minutes, shown in `src.treasury.reach` and `src.chain.reach`); the readers choose a
  range's end and its confirmations among endpoints that serve it, re-aim once within the poll, the ledger's agreement
  skips them, and an endpoint answering 429 is asked once more within the time left. How far back publicnode serves is
  not in any fixture: measure it from Cloudflare. Optimism and BSC list two endpoints, one of them publicnode: a deep
  read there (a catch-up, a rebuild) has one serving endpoint and waits, said in the reader's line.
- B15: an accepted rebuild (`lgc.rebuild`) is saved with the switch and cleared once the tables are erased.
- B18: an address that forwards into a published exchange address is a deposit address from then on, pending or not
  (EDGE: 389 learned to 507 on day one, 628 to 865 on day fourteen; no figure moved). Superseded in round 3 (below):
  a bare forwarder is learned when a recipient's transfer to it comes; EDGE learns 389 and 628 again.
- B19: the largest wallets leave out learned deposit addresses (the ranking selected no `dep`).
- B20 and E08: every UTC day's burns (`lg.burn.days`); the burn's windows from running sums (exact() at 100,000 burns
  5.969 ms to 0.002 ms).
- B21: net buying is null until a minute is counted.
- B25: the wallet lookup is 503, no-store, when unavailable; 404 only for an address without a record.
- B34: the hourly check keeps each check's result (`src.ledger.audit.checks`, `complete`; `ok` null when one could not
  run); three unverified in a row are told.
- B06 and B17, the relay's halves: `first` (the first trade and the launch price, the relay's own storage key) and
  `lgl.claims` (the latest claims as the ledger files them).
- The tests' bounds in real milliseconds are twice the code's own, with the endpoints' timeout set so a request that
  outlived its poll's deadline still fails them (a full rehearsal at load average 4.3 failed one at 385 ms).
- `relay/e2e/upgrade.mjs` asserts the kept epoch and that the treasury reader starts at the saved cursor (no payment left
  out between the two relays). The numbering did not skip on the dormant wake of 4 Dec 2026 17:09 UTC because relay3
  saved its state at the end of every tick while no venue was open, with `clean: true`, and relay4 restores with the
  skip only when the last save was not clean.

The audit's round, part two (`relay5`, 5 Dec 2026; the same tests file, each failing before its fix):
- B37: a transfer to oneself moves no balance (no leave and no join). EDGE's hourly joined and left move on purpose: day
  one 8 hours, 10 fewer of each; day fourteen 18 hours, 25 fewer (the reader counts them); the agreement takes the
  reader's less those, replayed from the fixture's own balances (`selfMoves()`).
- B38: the largest recipients are ranked by claim, then address, in SQL before the limit, on an index ordered that way
  (`lg_addr_claim (claimed, a DESC)` replaces `lg_addr_claimed`: no extra row written, no sort of a tie group).
- S03: the Worker's cached rehearsal secret stands a minute from its last successful read (a failed KV read no longer
  renews it); the rehearsal object sleeps when it cannot read its secret for a minute and closes every reader's socket
  (4001 "rehearsal key changed") when the secret changes, keeping only a digest of it.
- S06: the wallet limiter checks the isolate's ceiling before making an entry and holds at most 5,000 callers (3,000
  refused callers: 3,020 entries before, 20 after).
- S07: a reader's application message closes its socket (1003).
- S08: an endpoint's failure is shown as its host, a category and a code (`HTTP 503`, `timeout`, `no answer`,
  `-32602 archive`), never the provider's text, which a keyed endpoint could fill with its key.
- E02: the claims in order are sorted blocks (1,000 smaller claims and the median: 100,000 claims 12.16 ms to 0.29 ms;
  500,000, 60.31 to 0.29 ms). E03: the ring evicts by moving its head (a full ring, 1,000 appended and drained: 50,000
  retained 7.03 to 0.70 ms; 125,000, 16.46 to 0.61 ms). E05: a late exclusion deletes its pending rows by destination
  (50,000 pending rows: 0.978 to 0.006 ms a sender, no index added). Node, on the owner's Mac.
- Names from outside (the launch facts, a path, the docs, a local run's settings) are looked up as a table's own entry
  (`venues.js` `own()`): a venue or chain named `constructor` or `toString` is none. A venue's symbol must match
  `SYMBOL` (`venues.js`), else the venue is left out.
- The tick (the deployed relay's slowest was 19,355 ms): it ends `TICK_SPARE_MS` (1.5 s) before the next is due, and
  every call it awaits waits no longer than what is left and its own bound (the OPS keys together 1 s, the docs 4 s,
  the docs' ERC-20 checks 1.5 s in all, the token's decimals 1.5 s, the readers' `READ_MS`, the ledger's `LEDGER_MS`
  with its synchronous part cut to fit, the venues 1.5 s, the hourly code check and balance read 1.5 s each, a message
  2 s and at least 500 ms; a socket open times out at 10 s, KuCoin's token at 8 s). The longest a tick can take is its
  cadence less 1.5 s, plus at most 0.5 s of a range's block times and 0.5 s of one message, plus the synchronous work
  (under its cadence: at most about 4.5 s at the 5 s cadence; 3.5 s measured with each call hanging in turn,
  `tests/relay-tick-bounds.test.mjs`). The object's own storage (its saved state, its alarm) is local and not bounded.
- The worker agreement's intermittent "behind" (round 2, item 6) was the machine: on a busy one the EDGE replay took
  60 to 74 s of wall time, the stand-in's head stands still within a base, so after a minute the reader's stuck rule
  counted every poll as failed and from the twelfth the ledger read "behind". The test's reader clock stands still
  now. "live" returns on the first clean poll after twelve failures with new logs, an empty range, or no range at the
  head. In production the stuck rule fires only when no endpoint's head moves for a minute (the chain or every
  endpoint stuck), and a Worker short of CPU is "behind" only when its polls in fact fail to read.
- S02, the rehearsal secret in the path, stays a design: Cloudflare's tail event records request headers ("Header
  name/value entries (redacted by default)", https://developers.cloudflare.com/workers/runtime-apis/handlers/tail/),
  its redaction is by name ("auth", "key", "secret", "token", "jwt") and `getUnredacted()` bypasses it, and Workers
  Logs says an invocation log "contains details such as the Request, Response, and related metadata" without listing
  the request's fields; `Sec-WebSocket-Protocol` matches none of those names. So a header can be logged, and the
  design is a token instead of the secret: the page sends `HMAC-SHA256(secret, "rehearsal:" + the UTC minute)`
  (base64url, 22 characters) in the path and the socket's subprotocol; the Worker accepts this minute's and the last;
  a logged token opens nothing two minutes later and says nothing of the secret. Not built.
- Optimism and BSC list two endpoints each, one of them publicnode. Nothing offline names a third: the repository
  holds no other endpoint for either chain. Candidates by analogy only, each to be measured from Cloudflare (chain id,
  a batch, eth_getLogs over an old range, the range limit, how far back it serves) before one is added: dRPC's
  (`optimism.drpc.org`, `bsc.drpc.org`; the relay already uses its Ethereum and HyperEVM endpoints), Tenderly's
  gateway (`optimism.gateway.tenderly.co`; its Arbitrum, Ethereum and Base gateways are in use), BNB Chain's other
  data seeds (`bsc-dataseed1.bnbchain.org`).

The independent review of round one, and the class it opened (round 3, 5 Dec 2026). Eight defects, all reproduced:
1 (on `main` too) a deposit address rule (b) learned, later named in `exchange`, `pools` or `vesting`, had its earlier
transfers filed again (EDGE, edgeX's spot contract named after day one: Sent to an exchange 22,119,194.15 became
27,755,157.28 at day fourteen); 2 B18 made any sender into a published address a deposit address (a pool, the largest
wallet); 3 a burn address named late missed what it received before the window; 4 a `from_block` given late left the
holders' launch figures and the series anchored at a payment filed as a claim; 5 one archive refusal kept an endpoint
out for ten minutes; 6 refused erases carried the day's rows again each time; 7 a late `exclude` could empty
`lgl.claims`; 8 the reference reader dropped `first`. One test closes the class of a fact that arrives late
(`tests/relay-late-facts.test.mjs`): every fact and list (token_block, from_block, distributor, exclude, exchange, pools,
vesting, burn, supply) given late at every point of small seeded histories (1,296 orders) and at four points of 30
more (1,080), in pairs both orders (2,916 and their singles), with evictions; EDGE's spot contract named late in
`exchange`, `exclude` and with every list; and each fact late through the relay object, then the operator's rebuild.
Every figure sent ends equal to the ledger that had every fact from the first block, or null while `covered().gaps`
names the fact (the operator told, `src.ledger.uncovered`); after the rebuild, equal. It fails on 7505444 and 6ae2d54.
What changed besides the eight: rule (b) learns a forwarder at once only with recipients' tokens pending at it, marks a
bare forwarder (`dep` 2) and learns it when a recipient's transfer to it would be filed elsewhere, never the
distributor (EDGE learns the reader's 389 and 628 again, matched by an independent replay); the series and the
holders' launch figures need the claims; a late burn address that received tokens before the window leaves the burn
null and told until a rebuild; a burn address has no wallet row; a late burn address's movements lose the kind the
chain gave it; the hour in progress is taken again after a re-filing; `lgl` is ranked before `lg` is built (its
largest wallets' share was the previous ranking's); a supply given or changed re-ranks the lists at once; the erase is
one transaction. Defect 5: with fewer than two endpoints that serve and could move the reader, their reach is
forgotten; a refusing endpoint is asked last, not never; the endpoint table adds refusals that come and go (81 cells
with it or a lasting refusal, 324 runs): none stalls longer than 7505444 in the same cell
(`tests/relay-endpoint-deployed.json`, measured once on that commit).

The second review of round two (round 4, 5 Dec 2026): seven defects, all reproduced, five of them from the tick's
deadlines; one class closes them. The rule (`duties()` in `relay/worker.js`): a bounded step that runs out of time
leaves nothing saying it happened (nothing marked told, recorded, rejected or opened), keeps what it finished and
resumes there, and cannot starve another duty. The tick serves its duties (each venue's upkeep, the treasury's reader,
the token's reader with the ledger, the docs, the hourly code check and balance check) each with a share of what is
left (at least its own minimum), the longest starved first: every due duty has its turn within two ticks, each venue's
upkeep (pings and stale checks before any request; requests in the background, at most two sockets opening at once,
one connect-token plan at a time) and the alerts every tick. The operator keys take at most a third of the tick and stay
due when cut; the spare (1.5 s, or 30% of a short period), the sends' least wait and the block times' grace scale with
a short period. A docs address is judged only once every chain answered (a cut check resumes with the chains left, each
endpoint with its share of the time); a cut docs read is no read; an alert whose message did not go is not told (its
cooldown and the hour's count undone); the hourly code check resumes next tick with what it read; a cut balance read
keeps the hourly check due and counts no unverified. The rehearsal secret: requests during the Worker's KV read wait for
it, the Worker carries the secret's digest (`X-Relay-Key`) and the object refuses an old one, and when the object last
read its secret is saved. `tests/relay-tick-slow.test.mjs`: twelve calls slow in turn, just inside and just outside
their bounds, ten ticks, at 5 s and at a preview's 1 s: (i), (ii), (iii) and every tick inside its period.

Round 5 (5 Dec 2026, the coordinator's decision after the second review of round three found six more re-filing
defects and a class test that passed wrong figures): the ledger is a function of two inputs, with one code path. The
log (`lg_log`) holds every Transfer the ledger accepts, one row each, written with its cursor, the time of its last
block and that block's hash (`lg_logmeta`), never rewritten; what the chain said each address is lives in `lg_kind`.
Everything else is derived by `derive()` alone, into one of two generations of the derived tables (`lg_` and `lgr_`;
`lg_gen` names the live one). A change of a fact that classifies a transfer (the distributor, `from_block`,
`exclude`, `exchange`, `pools`, `vesting`, `burn`, the bundled published addresses; a list shrinking too) makes
`setLists()` answer `{replay: true}` and change nothing: the relay derives the other generation from the log
(`Replay`: whole blocks, no more transfers a range than fit in the ledger's share at 0.3 ms each, resumable across an
eviction from its own saved state, its rows counted in the day's budget), the live figures frozen at their block
meanwhile (`lg.status` "replaying") while new ranges keep going into the log; then it swaps in one statement and
drops the old generation a table a tick. `token_block`, `names` and the supply only say what may be read: taken at
once (names given late used to wait for an eviction). The derivation keeps the facts it was made with in its state,
so an eviction during a replay reopens the frozen figures as they were. The re-filing paths are gone (`refile`,
`refileTo`, `refileBurn`, `refileExcluded`, `relock`, `reclaim`, `learn()`'s moves of past transfers, the dropped
list, `wallets_from`, the `burn` and `transactions` gaps). What a replay cannot serve: a `token_block` or `from_block`
before the log's first block (null, told at once, until the operator's rebuild reads the chain from there), and a
block replaced after it was applied (the log keeps its last block's hash only, so how deep the chain changed is
unknown: the rebuild reads it again; with a hash kept per hour the same replay could serve it after cutting the log).
Kinds: a destination's kind is the one looked up when it first appears; the hourly code check's later finding (a smart
wallet deployed after it received tokens) applies from then on, so until a replay that address's earlier movements
keep the old label and the hourly largest-wallets points before it the old ranking; a replay gives every address its
current kind from the first block. Figures saved before the log are read again from the chain once on deploy (the
rebuild's path, one message to the owner). The ledger's key is the chain and the token; the chain reader still starts
again for a new distributor (its claim events are the distributor's). Measured on EDGE with Node's SQLite: the log adds
187,364 rows and 26.9 MB on day one (566,432 rows and 105.6 MB before), 529,200 rows and 75 MB by day fourteen; a
replay writes what the derivation writes (565,950 rows for day one, 1,682,654 for day fourteen). Tests: the six
defects (`tests/relay-replay.test.mjs`, each failing on 7655265) and the strict class test
(`tests/relay-late-facts-kit.mjs`, `tests/relay-late-facts.test.mjs`, `tests/relay-late-facts-hard.test.mjs`): after
every range and every fact, check 1 exactly against a ledger that read the same log with the facts the live figures
were derived with (the old while a replay runs, the new after its swap; the frozen block must not move), check 2
against the truth with a null only where a told gap covers it; the lists ranked first; the review's harder
histories. The review's 2,484 orders: 126 wrong on 7655265 by its own check, 802 by this one, none now.

Round 6 (5 Dec 2026, the third review; its six defects reproduced and closed, each with a test that failed on
8fce7ad). The rule for generations (`genRecord()` in `relay/ledger.js`): one record (`lg_gen` key `gen`) names the
generation in force and the one being built with the digest of the facts it is for, its cursor in its own state; it is
written only in the transaction that makes it true (a build begun, with the other prefix's tables dropped; a swap; a
replay given up). A table set it does not name is garbage: never opened or resumed, dropped a table a tick, and wholly
when the next build begins. A replay resumes only the build the record names for the same facts whose own state agrees;
the object's saved state holds nothing about generations (round 5's `lgc.replay` and `lgc.old` let a stop, an eviction,
a deploy or a second change resume a half-dropped generation: recipients 0 of 12). `tests/relay-generations.test.mjs`
walks 40 random sequences of those events and checks after every step that the hub's `lg`, `lgl`, `lgs` and the wallet
lookup are exactly a ledger derived from the same log with facts once in force. (Round 6's refusal of a replay for the day's row budget was taken out in round 7, below.) A replay costs
about six billed rows a transfer in the log (the review: 1.08M at EDGE's day one, 3.18M at day fourteen): for a launch
like EDGE with three replays a day at day fourteen, about 9.5M plus the day's own (1.45M on day one, a few hundred
thousand later), so `ledger_rows_day` 12,000,000. Storage: two prefixes only, so at most two generations and the log;
SQLite keeps a dropped generation's pages in its free list and the next build reuses them (Node, EDGE day fourteen:
366.9 MB before the first replay, 658.6 MB after each of three in a row, 291.7 MB of it free between them; each drop
25 ms at most). Whether the runtime returns free pages to the platform is not verified. Also: a destination in the
facts' `burn` list is looked up (taken off the list it had no kind for a replay); a message handed to the watch is told
even when it outlasts the relay's wait (the watch delivers it; counted as not gone it went every tick); the log keeps
its first range's time (the burn's days moved a day after a replay); a cut range is dated by its last transfer (the
live figures catching up were dated as the frozen block); the replay and the catch-up step while the chain poll fails;
the hourly balance check counts a read cut once its deadline passed.

Round 7 (5 Dec 2026, the review's second pass; the coordinator's rule replacing round 6's budget refusal). A replay
always runs: it is started by a fact the operator changed or by a deploy with a new bundle, so the operator bounds how
many. Its rows count in the day's total (the 80% notice and the stop see them); the budget neither refuses nor cuts it,
and it runs while the ledger is stopped too. The budget stops only live applying: past it once the replay has swapped,
the ledger stops as it always did, told with its key. While a wanted replay has not swapped the live generation is
stale (its facts or bundle are not the ones in force: `Ledger.stale`) and only logs, whoever calls it; a generation
read while stale ranks with its own bundle (whether its bundle publishes an address is kept on the address's row,
`pub`). `lg.status` is "live" or "replaying" from what is so, never "live" on facts not in force (the tick a stop
lifted read "live" on the old facts) and never "replaying" with nothing to do (a replay given up while the chain was
down read "replaying" for good). A build with a table missing is no longer resumed. The generations walk now fails when
any of six guards is removed (the build's own check, the garbage pass sparing the build, the stale ledger applying or
catching up, the facts read while stopped, the status from what is so): its deploys publish an address that receives
transfers, it spends the budget before, during and after a replay, takes the chain down during one, runs garbage passes
at any moment, damages the build, and polls the chain before the facts are read.

Round 8 (5 Dec 2026, the review's third pass). `lg.status` comes from what is so, every tick (`lgStatus()`,
`settledState()`, `refreshLg()`): "off" while the operator's switch is off (with the chain down too, and for a ledger
not opened), "stopped" while stopped, "replaying" while the figures are not the facts in force or not at the log's
cursor, "behind" while the log is short of the chain reader's last good block (one failed poll while behind read "live"
until the next good poll), else "live". `fromLog()` replaces only a state that was "live" or "replaying"; a swap while
behind is "behind". `tests/relay-status-table.test.mjs` holds every status (live, behind, replaying, off, stopped for the
budget, unopened, rebuilding) against every event of a tick (a good, failed and cut poll, a replay step, a swap, the
operator's keys) to the status the state warrants.

Round 9 (5 Dec 2026, the review's fourth pass). The relay files the state `settledState()` answers (a ledger behind
the reader was filed "replaying", so the owner was never told it had been behind ten minutes and the note lost its
reason); a reader past its failures' threshold is the reason given while behind too; with no ledger open (a wake where
SQLite refuses it) readers are told "unopened" with its error, not the last "live". The status table now also checks the
note's reason and each alert that depends on a status once its threshold has passed (behind, the reader's failures,
the budget's stop, a ledger that does not open), with a wake that cannot open the ledger as one more state.

Round 10 (5 Dec 2026, the review's fifth pass). `refreshLg()` corrects `lg` whenever there is SQL: with no ledger open
because no token is followed (a wake with no decimals and the chain unreadable, the token dropped from the facts)
readers are told "unopened", "no token is followed yet"; a request to an object woken before its first tick gets the
status of what is open then. Every "back" line about the ledger ("is open again", "is applying again", "has caught up
with the chain") is sent only once the status is "live" on the facts in force ("caught up" went out while replaying 109
blocks behind). `tests/relay-status-paths.test.mjs` lists, read from the code, the 26 paths that set or leave
`lg.status` with the status each leaves a reader holding, and the 14 lines the relay sends the owner about the ledger and
its reader with the state that must hold when each is sent; it asserts every path and checks every line at the moment
it is sent.

Round 11 (5 Dec 2026, the review's sixth pass). Every operator key the object acts on is in force from the first tick
after an eviction, from what was saved: the ledger's switch and the day's budget are restored at load (the switch "off"
applied and read "live" until the keys were read again, up to a minute), and a change of the budget, the facts or the
rehearsal's sleep is saved at once, as the switch and a reset already were (`tests/relay-keys-wake.test.mjs`, seven keys
and values). The owner is told the ledger is not open also when the facts name a token that is not followed yet. The
paths list holds 27 (a wake with the switch off added), and P16, P17, P21, L2 and L6 now fail when the code under them is
broken.

Round 12 (5 Dec 2026, the review's seventh pass, read end to end). The wallet lookup answers 503 for an address it has
no record of while the figures are not "live" (a replay, a stop, a rebuild part way): never the 404 the edge keeps a
minute. "Live" is measured against the chain reader's `safe` (the highest block it could read at its last poll), so a
reader still walking up to the head (its first read from `from_block`, after a reset, after an outage) is "behind",
with the reader's line; paths P28 to P30. The budget stop's line is tried again on later ticks while it has not gone.
Every part of the launch facts (`launch`, `rehearsal_launch`) the relay drops or cannot use is said once with the part
and the reason and listed in `src.launch_problems` (`launchProblems()`): not JSON, not an object, a chain not among
CHAINS' keys, a venue with no adapter, a symbol that fails SYMBOL, an address that is not 0x and 40 hex, a block or
decimals not a whole number, a supply not positive, a time that does not parse, a list that is not a list, a fact the
relay does not read; each with the nearest name where one is near. An accepted value says nothing.

Round 13 (5 Dec 2026, the token-side rehearsal on Cloudflare with 91af126, USDT on Arbitrum as the stand-in). The
start stood five polls on a ten-minute backlog: each range of about 2,500 logs took its whole poll (halved only the
next one), and its distributor's empty list then waited for a second endpoint holding the range's end, the second head
alternating with publicnode's, which refused such ranges. The reader (relay/chain.js) now: starts at a thousand blocks
before its first read and sizes each range by the last read's pace; gives a range's logs at most two thirds of what is
left of the poll, halves a range that outlasts that and reads it again in the same poll; grows back after a fast read;
ends a range where two endpoints that surely serve it hold (an endpoint that refused is sure again only as deep as it has
answered since); asks every such endpoint for the mostly empty lists at the same time as the range; asks an endpoint that
answered HTTP 429 once more at the end of a batch. The endpoint-state table's backlog cells (2,600 to 20,000 blocks,
0.3 and 0.6 ms a log, the rehearsal's three endpoints): it moves in its first poll and never stands two in a row
(71a3dd3: up to four at the start). Catching up: the ledger's share went on the lookups of new addresses (measured on a
stand-in at 300 ms a request, 15% failing, 30% contracts: 1,517 of 1,637 ms a tick, 5 requests, 126 transfers a tick);
lookups of a range are now split across three endpoints at once (`LEDGER_LOOKUP_PAR` 3: 305 a tick); 300 addresses a
request gave 312 and a 3 s share while behind 246 (`LEDGER_KINDS_BATCH`, `LEDGER_MS_BEHIND`, left at 100 and 1,500 until a
public endpoint's batch limit and the tick's other duties are measured); both with three endpoints, 504. `src.ledger.step`
(the last tick) and `steps` (since the wake) say what the share went on: read and lookup time and requests, addresses,
apply time, transfers. A distributor that paid out more than its counted total (the stand-in held tokens before the log's
first block) sends `genesis.tokens`, `genesis.share` and every share of the distribution null, says so in
`src.ledger.overpaid` and tells the owner once with the two numbers and what to check (`token_block`, then `from_block`).
`genesis.tokens` counts what the distributor held as the claims window opened and every receipt after it, so a contract
funded in tranches reads at most 100%. A failing hourly check tells the owner: "The token's ledger fails its hourly check
at block N: the distributor holds X on the chain and Y in the ledger. Nothing was corrected; its figures carry on."
`src.alerts.recent`: the last ten lines sent (time, kind, the first 120 characters), for either object.
Round 13, item 6: the rehearsal object told "Binance stopped sending, so the price now follows Hyperliquid, the next
largest exchange" 44 s after the venues opened. Hyperliquid, the largest, is the last of the eleven venues to connect
(at most two sockets opening at once, in the configured order) and took the reference by its volume at a tick when
Binance's socket was between a close and the next open, and the old rule took a link not `up` as a stop. The rehearsal's
sockets were each replaced about every 15 s (`gaps` 70 to 73, `connects` 72 a venue in 18.5 minutes; on 4 Dec 1 and 0),
and on the stand-in (tests/relay-round13.test.mjs: the eleven venues, ~15 s sockets, ticks of 2.75 and 5 s) the line
went in 9 of 12 runs, 16 to 30 s in, and in none with sockets that stay open. Now nothing about the reference is told while the venues join (until each has been heard since they
opened, or ALERT_VENUE_MS), and a change is told only when the venue that held it has sent nothing past the market's
10-minute bound with its last volume still the largest; "the next largest exchange" only when no other venue's last
volume is larger, else "the largest exchange still sending". A venue taken off the configuration is not "stopped".
`src.venues.<venue>.gaps` counts sockets dropped after their trades had begun, one per socket replaced (each opens a gap
in that minute's buys and sells: in the final state every minute reads `sides` 0, `gaps` 10). New `closes` ({venue,
error, quiet}: the venue's close, a socket error, the relay's drop of a socket quiet past 90 s) and `last_close` ({at, by,
code, reason, lived_s}) say why, which the saved state cannot.

Round 14 (5 Dec 2026): why the rehearsal's sockets were replaced every ~16 s. `openSocket` (relay/worker.js) passed
`AbortSignal.timeout(10000)` to the upgrade fetch (round 2, item 4); on Cloudflare the request's signal stays tied to
the upgraded connection, so every venue socket was torn down ten seconds after it was asked for (then 2 s of back-off
and up to a tick to the next `ensure`). The bound now ends with the handshake: an AbortController whose timer is cleared
as soon as the fetch settles and is never aborted after; a socket that arrives after its bound was given up is closed,
not handed on. Every `fetch` in relay/ that carries a signal, and what outlives its await: `openSocket`, the upgraded
socket for its whole life (the fault, fixed); `Rpc.batch` and `Rpc.batchAt` (relay/chain.js), the JSON body, read inside
the same bound by design; KuCoin's bullet-public token and the REST volume read (relay/venues.js), the JSON body, inside
the bound (the token's socket is its own `openSocket`); the docs (`watchDocs`), the text body, inside the bound by design
(round 2: "the body included"). The Durable Object stub fetches carry no signal. None other of the kind.
tests/relay-cf-socket.mjs is the upgraded fetch as Cloudflare gives it (the socket closes whenever the request's signal
aborts); tests/relay-round14.test.mjs opens a venue socket through `openSocket` against it (open and receiving 60 s on,
one connect), and tests/relay-tick-slow.test.mjs's venues use it, failing if any venue socket closes in its runs (33 s
at the deployed cadence: on e721e92 every socket closed at 10 s). The round-13 item-6 stand-in keeps its ~15 s sockets as
a test of the reference rule under reconnects.

Round 15 (5 Dec 2026, a fresh review of `91af126..8cb351a`). A: round 13's reader cut every range at two thirds of
what was left of its poll and took the time for a cost per block, so an endpoint whose answers take 70 to 90% of the
poll, however few blocks, had every range cut, halved to one block and that cut too: it never moved and its span fell to
1 (91af126 read the same backlog in one poll). Now (relay/chain.js `poll`) a range is read with the whole of what is left
when it is one block, when it is the poll's first and no wider than the widest range read whole since (`lastGood`, or
before anything has worked), or when no halved retry would fit after it; it is cut only to try wider than what last
worked, and then the poll's first keeps room to read what last worked, and falls back to it when the wider try fails
for any reason. `fit` and the span never fall below `lastGood`; a range no wider than it failing with the whole poll
drops that floor (else a range grown heavier would hold the reader for good) and halves the span as 91af126 did. The
endpoint-state table's new family (all three readers; answers carrying logs taking 10, 50, 70, 90, 110% of READ; one
block a poll and a 400-block backlog): every poll moves below 100%, the span never under the last range read, and never
a longer stand than 91af126 nor an end behind it (its places, measured with the same table on a copy of 91af126, in
tests/relay-endpoint-latency-91af126.json; 8cb351a: no move at 70 and 90%). The reviewer's two repros now read 1000 to
1100 in their first poll. The table now runs on a clock the test controls (Date, setTimeout and AbortSignal.timeout
mocked, moved a millisecond at a time with all pending work settled first): a poll's time is its own, so the bounds are
exact (READ plus the clock's step; the longest poll measured 200 ms of 200), the machine's load cannot fail them, and the
table takes about 10 s instead of minutes; 7505444's places measured on that clock are the same 324 as in
tests/relay-endpoint-deployed.json. B: the overpaid line's flag now clears with the overpay and at the operator's reset
and rebuild, which also clear its cooldown, so it is told again when it comes back. `last_close.lived_s` counts from the
socket's own opening; a failed reconnect after a socket was replaced is the same gap, not another (`drop` clears
`gotData`).

For the page builder (what readers are sent that changed in `relay5`; field, before, after, what the page must do):
1. `lg.genesis.tokens`, `lg.genesis.share`, `lg.bands.rows[].share`, `lgs.claimed_share`, `lgs.held_share`,
   `lgl.recipients[].share`. Before: 0 (and the total 0) when the distributor was funded before `from_block`. After: the
   total counts what it held as the window opened; each is null while the total is unknown (no `token_block` covered)
   and each share null when it is zero. The page hides null, never draws 0% for it. Round 13: also null when the
   distributor has paid out more than the total (never above 100%).
2. Any of `lg.holders`, `lg.burn`, `lg.genesis`, `lg.did`, `lg.bands`, `lgl.recipients`, `lgl.holders` and the `lgs`
   arrays. After: null also when `token_block` or `from_block` names a block before the ledger's first (B01; round 5:
   only then, a later one is read or replayed), until a rebuild. The page: its null rule, nothing new.
3. `lg.burn`. Before: present with the `burn` list alone; transfers to the zero address not counted. After: null without
   the balances from `token_block` (it is a total since the token's first block); zero-address burns and burns before
   the window count. New `lg.burn.days` `{from: "YYYY-MM-DD", tokens: [...]}`: each UTC day's burned tokens from the
   first day the ledger covers to the day of `lg.ts` (the last entry the day in progress). The page draws daily burns
   from it, never by summing `lg.burn.list` (the latest 100 only); a day before `from` is unknown, a 0 inside is 0.
4. A `transfer` event's `burn: true`: also for an address the facts named later (the ledger's list in force). No change.
5. `lg.status`, `lg.note`. After: "behind" with the chain reader's line once it has failed 12 polls in a row (about a
   minute), "live" again after a clean poll. The page's rule stands: Live only while `lg.status` is "live" and its
   socket is up, else `As of` `lg.ts`.
6. The operator's reset (unchanged, now tested): sockets closed 1012, a new epoch whose snapshot and `state.json` carry
   `lg`, `lgl`, `lgs` and `first` null. The page: on a snapshot of a new epoch replace everything it holds, clearing
   the ledger's figures when `lg` is null (the audit kept 8 holders and Live after a reset), and never let the hourly
   `var_live.json` replace figures newer than its own (compare `lg.block`, then `lg.ts`; the audit saw 8 holders
   replaced by an older 4).
7. `tk.net_24h`, `buy_24h`, `sell_24h`, `net_from`. Before: 0, 0, 0 and null before any minute was counted. After: null
   until a minute is counted; an observed 0 stays 0. The page hides null.
8. The wallet lookup (`/live/wallet/<a>`, the rehearsal's too). Before: any failure a 404 cached for a minute. After:
   503 with `Retry-After` and `Cache-Control: no-store` when unavailable (the ledger off, not open, empty, or the object
   unreachable); 404 only for an address without a record. The page: on 503 "The wallet lookup is unavailable: try
   again in N seconds", keeping the last answer; on 404 "not a recipient or a holder".
9. `first` (new state field: snapshot, `state.json`, `d` frames, a resume's last frame): `{trade, launch_price,
   launch_price_at}` (ISO minute of the first one-minute bar with turnover from a minute before `at`, or any after the
   venues open without `at`; the close of the first five-minute bucket holding it, once that bucket closed; when), null
   until the first trade, `launch_price` null until its bucket closed; never changed by a restart, cleared by a reset.
   The page takes the first trade and the launch price from it (not from the first candle it sees), and the hourly
   publish copies it into `var_live.json`.
10. `lgl.claims` (new part): the latest 5 claims, newest first, `[{ts, address, tokens, tx}]`, as the ledger files them
   (a payment to an `exclude` address is none, one named late leaves once the log is replayed; round 5: so does a late
   distributor), null while
   claims are unknown; sent with every range, about 900 bytes when it changes (in nearly every 500 ms frame at EDGE's
   busiest hour). The page draws Latest claims from it and drops its own rule over transfer events.
11. The treasury's freshness (item 10, from the code): during the stall of 4 Dec 2026 no reader saw Live from it: the
   `$VAR` page was before launch, where the header shows no relay time (`drawAsOf`: `isLive` false); the payments were
   not lost, the range came whole at 21:13:46. After launch the same stall would read Live, since the header's Live is
   the socket and its time the last event of any kind: the page should date the treasury's cards by
   `heads.treasury.ts` and show them `As of` that time once `src.treasury.up` is false or that time is more than two
   polls (40 s) old.
12. Operator-facing only (the page reads none; round 12: `src.launch_problems`, `[{part, value, reason}]`, empty when
   the launch facts are all usable): `src.ledger.uncovered`, `first`, `status` "unopened", `audit.{ok,
   complete, checks}`; `src.chain`/`src.treasury` `note` and `reach`; `src.endpoints.by[chain][host].archive`. Round 5:
   `src.ledger.block` is the log's cursor, new `figures_block` (the figures' own block, behind it while a replay
   runs), `log_first`, `replay` (`{at, to, rows_today}` while one runs, else null); `dropped` is gone. Round 13:
   `src.ledger.step`, `steps`, `overpaid`; `src.alerts.recent`; `src.venues.<venue>.closes`, `last_close`.
13. A venue's symbol in the launch facts must match `SYMBOL` (`relay/venues.js`):
   `/^(?=[^]*[A-Za-z0-9])[A-Za-z0-9@._:\/-]{1,40}$/` (letters, digits and `-` `_` `/` `.` `:` `@`, 1 to 40, at least
   one letter or digit), and its venue must be one of the eleven adapters' names as an own key. The relay leaves any
   other venue out of `launch.venues`; the page applies the same pattern before reading `var_launch.json` or the relay's
   `launch`, and looks a venue's name up as an own key.
14. Close code 1012 signals an operator reset and a new epoch. On 4000 the reader fetches `state.json` and reconnects.
   Removing the rehearsal key closes private sockets with 1001. Rotation or session expiry closes them with 4001.
   The tab checks its fixed private path with its current cookie. A 404 requires a new sign-in while a rehearsal is
   active. Code 1003 closes a reader that sent a message.
15. `lgs.joined`, `lgs.left`: a holder sending all it holds to itself is no longer a leave and a join (EDGE day one: 10
   fewer of each). `lgl.recipients`: equal claims ordered by address. Nothing for the page to change.
16. `src.*.last_error`, `src.chain.trouble`, `src.treasury.trouble`: an endpoint's failure as its host, a category and
   a code, never the provider's text (operator-facing).
17. `lgs` and `lg.holders.at_launch`, `since_launch`, `change_24h` (round 3). Before: present whenever holders were
   known. After: null while the claims are unknown or not covered (no `exclude`, no distributor, no `from_block`, or a
   `from_block` before the ledger's first block), since every hour runs from the first claim's. The page hides null.
18. (Round 5, replacing round 3's) `lg.burn`, `lg.burn.list[].tx`, `lgl.claims[].tx`: no longer null after a burn
   address or an `exclude` named late (the log is replayed with it; every transaction is in the log). Nothing for the
   page to change; `src.ledger.uncovered` has only the facts `token_block` and `from_block`.
19. The wallet lookup: the zero and the burn addresses have no row (404) unless they claimed. Round 12: while `lg.status`
   is not "live", an address without a record answers 503 (unavailable), not 404; the page shows "unavailable".
20. `relay/reader.js` (the reader the page can lift): `FIELDS` now includes `first`; it is exported, held equal to the
   hub's `STATE`.
21. `lg.status` (round 5), new value "replaying": a launch fact that classifies transfers was given or changed (a list,
   the distributor, `from_block`) and the ledger is deriving its figures again from its log: about three minutes at
   EDGE's day-one size and seven by day fourteen (estimated: workerd applied 3,000 transfers in 0.73 s, the ledger's
   share is 1.5 s of a 5 s tick). Meanwhile `lg`, `lgl`, `lgs` and the wallet lookup stay the old facts'
   figures as of `lg.block` and `lg.ts`, unmoved, and `lg.note` says how far it is; then they jump to the new facts'
   figures, "live". The page: as "behind" (not Live: `As of` `lg.ts`); the page's rule already says Live only while
   `lg.status` is "live". Round 7: a replay always runs, also while the ledger is stopped (`lg.status` then stays
   "stopped", and the figures it swaps in are the new facts'); "live" is never sent on facts not in force. Rounds 8 to
   10: `lg.status` "unopened" (note: the error, or "no token is followed yet") also reaches readers holding earlier
   figures, after a wake that cannot open the ledger or follows no token; the page treats it like "behind" (`As of`).
22. `lg.holders.wallets_top.change_7d` (round 5): no longer null for a week after an exchange or a burn address named
   late (round 4 withheld it); the replay derives every hour's point with the list. Nothing for the page to change.
23. A wallet row (`/live/wallet/<a>`): an address the chain classified but no transfer reached has no row (404), as an
   address the ledger never saw (a test artefact before: kinds looked up made a row).

## Changes on 24 Nov 2026

- `f16dd38` A market gets its page file from its first half-hourly reading (a new listing had stopped the build).
- `013b3c6` Research Library links the published Four Pillars piece.
- `93d2bc8` Report alert: gate warning and one `report-alert` issue for an incomplete or overdue biweekly update.
- `dbde4ff` A report read on the day it is posted no longer adds an unfinished day to open interest.
- `413e6c1`, `3b5680a` A listing missing from `pipeline/config/classification.json` is classified and dated at
  build time; a post older than two days before its first reading does not date it.
- `e543f2c`, `93895e7`, `5e2efca`, `5a2d291` `tick.yml`, `ci/capture.py once`, the timer Worker; when two jobs save
  the same reading the first one is kept.

## Changes on 25 Nov 2026

- `7e0c772` `ci/capture.py once` pushes a reading again until it is on the branch, else the run fails. Found in
  rehearsal: GitHub refused the loop's 00:30 UTC push and the reading went out with the next one, which a short run
  cannot do.
- `d1607b1` A rejected push logs every line git and the remote gave, not only the last one.
- The collector switched from the loop to ticks at 03:00 UTC.

## Changes on 28 Nov 2026

- `9b9b32f` Per-market history from 17 Oct to 22 Nov 2026 is filled from `github.com/cryptgaku/fr-relay`, a public
  repository that has committed a raw copy of the Omni stats response every 15 minutes since 17 Oct 2026. The market
  builder clones it once, writes the half-hourly copies to the store's `snapshots_seed` and records the fill in
  `relay.json`; after that it reads and calls nothing. Its cumulative volume ties to Variational's own reports
  (30 Oct and 13 Nov 2026) within 0.03%. Nothing exists before 17 Oct: those days stay unsplit, never estimated.
- `qa/accept.json` carries the owner's waivers: the history restated by that fill (remove once deployed) and the
  two Protocol Treasury holdings tiles, which may print the same figure (stays).

## Changes on 30 Nov 2026

- The site can be served from Cloudflare under the owner's own domain, so a flag on the GitHub organisation cannot
  take the address down. Nothing changes until the repository variables are set: `VM_HOST` unset is GitHub Pages
  only, `both` deploys to Pages and Cloudflare, `cloudflare` deploys to Cloudflare only and the gate reads
  `https://<VM_DOMAIN>` (`ci/hosting.py`, `ci/cf_deploy.py`, `hosting/`). The gate reads only the run's own deploy
  target; a first deployment there is said by a person (see "Changes on 5 Dec 2026").
- Cloudflare previously carried a public `/store/` mirror. The private archive cutover retired that mirror.
- `watch/` is a Cloudflare Worker that sends the owner a Telegram message when the site's data is stale or cannot
  be read. `forward/` and `forward.yml` forward the old address once the switch is done.
- `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are repository secrets. Neither is written in this repository.
- The collector stays on GitHub.
- Raw snapshots are no longer deleted after 14 days (`RETENTION_DAYS` in `ci/datastore.py`). A sealed day keeps
  only part of each reading, and Variational's docs list the stats API as legacy, soon to be deprecated. The branch
  grows about 3.5 MB a day until sealed days are archived whole elsewhere.
- Nothing on a page moves once it is visible (Lighthouse had measured a layout shift of 1.0 on a phone). Cards are
  held back (`.is-held`) and shown a band of rows at a time once every card of the band has drawn; the title block
  waits for the first screen, the foot for the last row (`html.is-shown`, `html.is-done`, `site/js/app.js` present).
  The first screen's files load first (`site/js/route.js`, `boot.js`). ECharts is loaded by `chart.js` after the
  first screen is painted, so a chart draws into a box already its size, and only on a page that makes a chart
  (`chartsWhenNeeded`, 5 Dec 2026, audit E06): Research Library and Data make none and no longer download it (on an
  iPhone 13 profile, 1,684,452 bytes before and 652,494 after for Research Library, about 602 KB and 267 KB gzipped;
  Data the same less 296 bytes); a link followed from them to a page with charts loads it with its first chart. The page
  checks hold it (`qa/render.mjs` chart-free: both loaded cold at 390 px, no request for the library, then a link to the
  front page draws its charts; fails on `main` at `939e807`). Keep any new card's size final when its
  data arrives, or hold it the same way.
- `qa/render.mjs` blocks on layout shift: every route, cold, in installed Chrome with scrollbars, at 390 and 1440 px,
  as served and with files held back; budgets in `SHIFT_BUDGET`. It runs on a push and on a run by hand. Hourly
  data publishes passed `--no-shift`, so the hourly publish after a push whose run failed this check deployed the same
  code without it. Since 5 Dec 2026 an hourly publish passes `--no-shift` only for code that has passed the full check
  (`ci/full_check.py`, recorded in the store); otherwise it runs the push's check and is held as the push was.
- A card whose draw throws is logged and counts as drawn, and after eight seconds anything still held back is
  shown: a reader is never left with an empty window.
- New data files: `markets_scope/<scope>.json`, each scope of `markets_scope.json` on its own (the Markets page loads
  only the one it shows), and `listed` in every `market/<TICKER>.json`. The market builder's check and the gate tie
  both to their source files.
- The collector keeps what the other venues showed at each reading, which nothing else holds: `books/<day>.jsonl.gz`,
  the Hyperliquid and Lighter books each reading walked, exact, Lighter sides cut at $2M (`keep_books` in
  `pipeline/capture_hl.py`, format in `pipeline/venue_store.py`), and `panel/<day>.jsonl.gz`, open interest and mark
  price of every market Omni also lists, on Hyperliquid's main dex, its other perp dexes and Lighter
  (`pipeline/capture_panel.py`). Both are written after the cost samples and never change them, the snapshot or the
  capture log line; a venue that fails, overruns or answers nonsense is named in the line. About 14 KB a reading,
  0.66 MB a day gzipped. The panel waits at most 6 s (`BUDGET_S`) and runs while the refresh waits; the books phase
  keeps its 12 s (`VENUE_BUDGET_S`). No page reads either yet.
- Market Share (`omni/share`, `share.json`, `pipeline/market/share.py`): Omni's volume and open interest as a
  percentage of Binance, OKX, Bybit and the perp DEXs, never a share of a total market. The market builder takes one
  CoinGecko venues reading per publish (`coingecko/derivatives/<stamp>.json.gz`, every venue's entry without its
  descriptive text, with the BTC price) and the charted venues' daily volume once a UTC day
  (`coingecko/venue_volume.json`); a failed fetch keeps the last copies and is a gate warning past 3 and 50 hours.
  Venues and their CoinGecko ids are in `pipeline/config/share.json`, with the open-interest basis checked for each.
  A volume chart point stamped day D is UTC day D-1. The gate recomputes every ratio from the site's files, the raw
  snapshot and those copies, and warns when CoinGecko's Hyperliquid or Lighter figure leaves the basis measured against
  the collector's venue panel.
- The publish job keeps every distinct copy of Variational's docs: `docs/versions/<sha256>.txt.gz` and one line each
  in `docs/versions.jsonl` with its first-seen time (`pipeline/sources/docs.py`).

## Token, $VAR before launch (30 Nov 2026)

- `pipeline/reports/var.py` writes `var.json` in the reports builder, after `token.json`: the points Variational has
  announced (retroactive, Week 3 and its Week 3.5 correction, every weekly post; weeks never announced with a figure
  are listed in `points.unannounced` and not counted), value per point at the Polymarket-implied FDV (FDV x the
  Genesis Distribution share / points), FDV against gross revenue annualised and Protocol Treasury inflow annualised
  against FDV, per day of the Polymarket history, and the docs' unlock terms (`docs.unlocks`, read word for word).
- On the page: three tiles above the three existing cards, then "Value of your points" (`site/js/calc.js`, the home
  of value per point; the reader's entries never leave the browser), the unlock line (only what the docs date; the
  Ecosystem Reserve is a label, never on a date) and FDV against revenue as small multiples.
- The gate requires `var.json` and ties its FDV, weekly points and Genesis share to `token.json`.

## Active accounts and accounts that traded (30 Nov 2026)

- `ac.volper` and `ac.cohorts` count settlement pools with any USDC movement, as their info texts say, from 30 Jan
  2025 (`ac.active` and Overview's `ov.active`, the daily counts, were removed on 3 Dec 2026). Beside them, `ac.traded` and `ac.cohorts_traded` count accounts that traded: the
  Protocol Treasury took its share of a spread from the account's pool, not counting the $0.10 deposit and
  withdrawal fees it sweeps about 12 hours later (`pipeline/onchain/findings.md`).
- The treasury began pulling at about 02:00 UTC on 23 Jan 2026. `traded_*` start on 24 Jan 2026 (7 and 30 days once
  the window is whole, null before), `cohorts_traded.json` with accounts first funded in February 2026.
- The aggregator's state is version 2 (`STATE_VERSION`): per pool, the last spread day, the fees not yet swept and the
  month's spread pulls. A version 1 state is never resumed; `ci/onchain.py` starts from the private archive's `onchain/seed/`, built
  from the full ledger with `pipeline/onchain/run.py seed`, and saves the result to the data branch at once.
- `revenue_accounts.json` (built by `pipeline/reports/account_revenue.py`, after financials): per calendar month, the
  largest accounts' share of gross revenue, gross revenue by month first funded and per paying account, from
  `paying.json` at the treasury share `spreads_daily.json` uses. A month is shown only when one share holds on every
  day (from April 2026); the others are in `left_out` with the reason. No account address is in it.

## Additions (30 Nov 2026, amended 1 Dec 2026)

- A live strip stood above Overview's tiles from 30 Nov to 3 Dec 2026: the browser read the day's Protocol Treasury
  pulls from Arbitrum, starting from a base the publish job built (`live.json`, `live_state.json`). The owner removed
  it on 3 Dec 2026 (see that day's changes); its code, tests and replay fixture are in git history at `b7eb683`.
- Omni against Hyperliquid (`pipeline/build_venues.py` -> `venues.json`): 24-hour volume and one-sided open interest of
  each pair in `pipeline/config/hl_pairs.json` at every panel reading, from the store only. Hyperliquid's
  `openInterest x markPx` counts both sides and is halved (evidence in the config's `oi_basis`). Two reviewed pairs
  are not the same instrument (US100 against XYZ100, oil on different rolls); `match` and `differs` say so.
- Markets gains a market map (also on Overview as a pointer), after the table, lazy (`lazy` in the catalog). Every
  plotted card has a camera button; Cmd K / Ctrl K opens quick search (`site/js/search.js`).
- No page shows `venues.json` since 1 Dec 2026: the owner removed the Hyperliquid by-market cards from Market Share.
  The file is still built at every reading, so the history is there if a balanced use for it comes up.

## Changes on 1 Dec 2026

- Two hourly publishes were held (23:00 UTC on 30 Nov, 00:00 UTC on 1 Dec). Causes and fixes:
  `live.json` (the live strip's base, gone since 3 Dec 2026) was removed when there was no base, which was every day at
  the 00:00 UTC publish, and the page's request for it then failed (`17c809c`); and two tiles on Market Share printed the same
  figure (`9f344a3`: the shared-markets tile is gone). After shipping anything that adds a step to the publish job
  or a tile to a page, watch the next two hourly runs and the 00:00 UTC run.
- `9f344a3` Every info popover rewritten to the standard in "Rules for anything a reader sees". The Protocol Treasury
  and the Core OLP Vault are called addresses: neither has contract code on Arbitrum.
- `df42b43` Protocol Treasury: the card setting reported inflow beside on-chain inflow is removed (the owner's call).
- `b778dd8` Market Share: the five Hyperliquid by-market cards are removed (the owner's call).
- `40e0ccc` The three revenue-by-account cards on Accounts say "Implied" in their titles.
- `268c5b2` Cloudflare Web Analytics is on: the page's CSP allows `static.cloudflareinsights.com`, and the beacon
  reports to the site's own `/cdn-cgi/rum`. No cookies.
- Not on `main`, by the owner's decision: the `$VAR` launch-day state (branch `var-launch`) and a weekly active
  users chart (branch `users`). Do not merge either.
- The logo, the owner's pick: the mark in the text colour, then "Variational Monitor" as one run in Geist 600
  (`.lk` in `site/css/base.css`; `qa/og/card.html` for `site/og.png`). Since 3 Dec 2026 the charts' watermark is not
  the lockup: see "Changes on 3 Dec 2026". The name shows with the page, no longer after a
  face of its own: Zalando Sans Expanded and `html.has-mark` are gone. `site/favicon.svg` stays blue.
- The standby (see "The standby"): `ci/standby.py`, `ci/standby/` (the agent's template and `install.sh`),
  `tests/test_standby.py`; `ci/cf_deploy.py --login` deploys with wrangler's own login. Installed on the owner's Mac on 1 Dec 2026 and
  armed at 07:42 UTC; see "The standby" for its state.
- The recorder (`recorder/`, `ci/recorder.py`, `restore.yml`): a Cloudflare Worker with no public address takes the
  reading of a boundary whose snapshot is not on `data` six minutes after it and keeps it 30 days in KV;
  `restore.yml` reads it through Cloudflare's API and brings it home (see "The recorder"). Rule 3 names it as the one
  exception. Deployed on 1 Dec 2026 (07:15 UTC). The collector's files are unchanged.

## Changes on 2 Dec 2026 (the owner's calls)

- Quick search sits at the top of the rail, under the logo, across the rail's width; the rail's foot holds the Data
  link alone. On a phone it stays in the top bar. `start()` in `site/js/app.js` puts the control in before the first
  route draws the navigation beneath it, so nothing moves.
- Data shows only Definitions: each card's title, definition and source, from the catalog. The Datasets list (every
  data file with JSON and CSV buttons) is gone, and with it `DATASETS` in `site/js/catalog.js`.
- No card and no table offers Download CSV any more; Download PNG and Copy link stay. The site offers no download of
  a data file: the files under `data/` are only what the page reads.
- Per-market history and the split of daily volume and open interest reach back to 24 Jan 2026, from the daily rows
  per market Variational's team gave the owner on 1 Dec 2026 (Market Detail, the query behind its Markets
  dashboard). The file is not to be shared: it is committed sealed, `pipeline/supplied/variational/
  market_detail.csv.xz.enc`, with `market_detail.json` in clear beside it (provenance, no values). A row dated D is
  one reading of the stats API about 5 to 15 minutes after 00:00 UTC of D+1, equal to our own readings on the days
  both have, so the page names its figures "Omni API". Used: 24 Jan to 16 Oct 2026; volume, long and short open
  interest, twice the median slippage as the $100K bid-ask within the two-sided range, and a perpetual's funding
  (`funding_rate_annual_pct` / 100: one end-of-day print about ten minutes after our own reading, inside the day's
  range on 40 of 43 overlapping days; the owner reversed the earlier decision on 2 Dec 2026). Not used:
  `volume_cumulative` (a running sum, not the counter), the two swap rates (another basis than ours), the last date
  of each export (an intraday reading). The $1K and $1M bid-ask and swap financing stay null on those days; our own
  approximate days keep their own rates and bid-ask.
- The key (rule 4): `publish.yml` passes the secret `VM_SUPPLIED_KEY` to the build and gate steps, and the standby
  reads the Mac's key file (`WORKFLOW_STEPS` says so; its log filter hides any 64-hex string). `python3 -I
  pipeline/supplied/seal.py seal <clear file>` seals a new copy (making the key file if there is none); `check`
  opens the committed copy with the key. The owner sets the secret from the key file before this ships: without it
  the publish job's build stops at the market builder with one line naming the variable.
- DefiLlama is no longer a source of Omni's own volume or open interest (rule 7): the owner's export of its Perp
  Volume chart is no longer read (`load_volume_export` and the gate's DefiLlama-volume tie are gone; the export stays
  in the store, unused), and its Variational open-interest series only bounds the peers' window and dates the cache.
  Code 1 (`defillama`) stays in `sources` so the other codes keep their meaning; the builder's check and the gate fail
  any day that uses it. This restated 29 Dec 2025 to 23 Jan 2026 (volume, now reported averages; 22 Jan our own
  snapshot's trailing 24 hours) and 4 to 23 Jan 2026 (open interest, now reported figures on report dates, null between
  them).
- Until 2 Apr 2026 some listed markets have no row on some days: their market files skip those days, and the day
  totals still tie to DefiLlama's (volume median -0.08%, open interest within 1.5%; checked once, not a source). A
  first row dates a listing only after 3 Apr 2026 (`listing_evidence`): 53 listing dates in `classification.json`
  moved earlier, the first TradFi perpetuals to 19 May 2026 and the first swaps to 31 Aug 2026. Listing counts
  (`markets_listed`, `listed` in markets_scope) stay on our own days.
- `volume_daily` and `oi_daily` carry the source `variational` (code 3). The market builder's check and a gate tie
  (`check_supplied`, which opens the sealed file itself) hold every such day to the sum of the rows; Market Share
  counts those days as daily figures.
- Every market was crypto before 19 May 2026 (rule 7): `volume_daily.split` holds crypto as the total on every earlier
  day, so Overview draws no Not split bar. markets_scope's group scopes still carry the band `all_crypto` for days
  whose crypto is not split into majors and other (before 24 Jan 2026, 22 Jan aside), and the crypto scopes reach
  back as far as the total; the page adds the three crypto bands into one (see the legends line below). The builder's
  check and the gate hold crypto to the total exactly on those days. Overview and All Markets show only product categories in their volume legends. See 20 Dec for missing splits.
- A scope starts on the first day one of its markets has a row (TradFi 19 May, swaps 31 Aug 2026). `tradfi.json`
  starts on 19 May 2026 too, keeping our own 22 Jan 2026 day, which was published; its seven-day shares count earlier
  days as TradFi zero, so they start on 19 May. `share_volume_range` is TradFi volume over ALL volume per range (the
  TradFi share headline); the gate recomputes it.
- Time axes (`site/js/ticks.js`, tested in node): labels centred under their ticks, never touching, kept inside the
  card, two to four on a small card; month labels once a span runs past about 80 days, Mondays from two weeks.
- Value axes (`scaleOf`, now in `ticks.js`): when the usual three or four steps leave the top tick more than a quarter
  of the span above the data, five steps of 1, 2 or 5 are allowed (Overview volume at 1Y: $25B in $5B steps, not $30B
  in $10B); otherwise the scale is as before.
- Legends (the owner, 2 Dec 2026): on Markets crypto is one segment, "Crypto perpetuals", beside "TradFi perpetuals"
  and "Swaps"; no card shows "Crypto majors", "Other crypto" or "All crypto" (the page sums the crypto bands of the
  data files, which are unchanged; `turnover` carries one `crypto` line). Overview reads "Crypto" and "TradFi". Days
  whose total is a reported two-week average are ordinary bars: only the info texts say so. A card with one series
  draws no legend. At All the Overview
  volume headline is the All-time daily average (the total would repeat the cumulative tile); every other range
  keeps its total (`headline.at` in the catalog). A header whose only controls are the camera and the menu never
  stacks them.
- New cards on Markets (the owner kept three of seven): Volume to open interest in every scope (`turnover` in each
  markets_scope block; a group's line begins once its seven-day average open interest reaches $1M), and in All
  Markets TradFi volume by asset class (`tradfi.json`'s classes, perpetuals and swaps together) and Markets listed
  and removed (`flow.json`). The gate recomputes both (`check_markets_extra`). Removed by the owner: markets over $1M
  a day, volume from new listings, weekend volume and revenue by market segment, with their outputs and checks.
- Markets layout, complete rows (since 3 Dec 2026, when Markets listed went): volume and open interest (6 each) open
  every tab. All Markets: long/short and ten largest, TradFi share and TradFi volume by asset class, turnover and flow
  (6 each). Crypto Perpetuals and TradFi Perpetuals: long/short and ten largest (6 each), then turnover across the row
  (`spanIn`). Swaps lists fewer than 30 markets, so ten largest is left out (`few`): long/short and turnover (6 each),
  then pairs across the row (it follows turnover in the catalog). Only halves and full rows, so the rows hold at 1024
  px too; a scope that crosses 30 markets either way still fills its rows. While TradFi share is off the page, TradFi
  volume by asset class takes its row (components.css). Ten largest is titled "Ten largest markets", with "Share of
  volume" as its unit label. Operating Results is main's layout.
- Funding and slippage line charts (`mk.funding`, `mk.slippage`) are off Markets (the owner: five lines read as a mess
  and show five assets only), with their series in markets_scope (`funding`, `slippage`, `slippage_1k`, `slippage_1m`,
  in each scope and its intraday block) and their checks. The Markets table keeps its funding and slippage columns and
  every market page its own funding and slippage panels; funding over time is Execution's heatmap.
- A YTD range between 180D and 1Y on every page with the range control: from 1 Jan of the latest day's year (the
  current UTC year) to the latest day; buckets as a range of as many days gets (daily up to 90 days, weekly beyond),
  headlines "YTD total" and so on, links accept `range=ytd`, the default range is unchanged. The pipeline's range
  list (`common.RANGES`, `span_of`; the execution builder), the gate's per-range recomputes and the rendered matrix
  include it.
- Execution: Markets quoted at $1M (`ex.depth`) is removed (the owner's call), with `quote_depth.json`, its builder
  check and its gate checks. The day files keep their `quoted_1m` count; nothing reads it.
- Perpetual funding reaches back to 24 Jan 2026 from the supplied rows (the market pages' funding panel, Execution's
  funding heatmap); the builder's check and a gate tie hold each supplied day to the row.
- Execution is two cards (preview on branch `exec`, 2 Dec 2026). `ex.venue`, "Round-trip cost, Omni and other venues"
  or, under Funding, "Funding, Omni and other venues" (a control option may set the title; the Data page lists the cost
  title): every market Omni shares with Hyperliquid or Lighter, ranked by Omni's 24-hour volume, 15 shown and Show all
  up to 50; Markets All, Crypto perpetuals, TradFi perpetuals, Swaps, opening on Swaps (a group with no compared market
  is not offered; at most 50 a group in the file); Metric Round-trip cost or Funding; Size ($1K, $100K, $1M, default $100K) and Fees apply to cost only and
  are hidden under Funding (`only` on a control). It reads `execution_compare.json` (`pipeline/compare.py`, written by
  the execution builder after the market builder): per range, market and size the median of each venue's book cost
  over the samples whose book is within 45 s of Omni's quote, Omni's over those where it quoted and a venue counts,
  base taker fees, and the mean of each venue's annualised funding. Its store input is `compare/<day>.jsonl[.gz]`,
  which no collector writes yet; until one does the file holds the nine pairs from `exec/` ($100K and $1M, no funding),
  and the card offers only what has data: Metric appears once another venue's funding exists, a size once another
  venue has a figure at it, a Markets group once it has rows (All, Crypto perpetuals and Swaps on the nine pairs), so
  no empty option shows; they appear by themselves as the store fills. Crypto perpetuals pair by symbol (the venue panel's rule, Hyperliquid's
  main dex, mark prices within 2%); TradFi swaps where `venues.json` or `pipeline/config/compare_pairs.json` (its shape,
  not read by the collector: Brent, copper and heating oil since 2 Dec 2026; its note says why the other ten swaps have
  no counterpart) carries a reviewed pair, TradFi perpetuals where
  `hl_pairs.json` does (its builder-dex markets named by the deployer's docs; of several, the one with the most 24-hour
  volume at the reading). A trade[XYZ] fee is the documented formula checked against `venues.json`'s verified rates;
  another builder dex shows no fee. Cost is drawn on a logarithmic axis (ticks 1, 2, 5 per decade); funding on a linear
  axis over the 10th to 90th percentile of the values shown, padded, never narrower than -20% to +20%, with a dot
  beyond it pinned at the edge and its value printed beside it. The gate recomputes the file from the store. `execution_venue.json` is still built, with its checks; no card reads it.
- `ex.funding`, "Funding, annualised": the 15 perpetuals with the most volume over the last 30 days of the market files,
  overall or within Crypto perpetuals or TradFi perpetuals (Markets control; no Swaps: swaps carry financing, not
  funding) (`funding_map.json`, market builder), end-of-day funding per UTC day from 24 Jan 2026, weekly means on ranges over 90
  days, a diverging blue (longs pay) and coral (shorts pay) scale from a faint neutral at zero, capped at 30% either
  way. Every cell has a tooltip in the charts' style (hover, keyboard focus with the arrow keys, a tap): market, day or the
  week's first and last day, the rate to two decimals; a Latest column at the right end of each row, which stays in view
  when the days scroll, prints the latest day's rate. The builder's check and the gate tie it to the market files.
- Tests of the supplied rows use a synthetic fixture (`tests/fixtures/variational/market_detail.csv`: invented
  tickers and values in the file's shape), sealed inside the test with a key made there.
- A market our snapshots never saw is classified by the usual rules from the funding it printed in the rows
  (`extra_marks`): WHITEWHALE-PERP other crypto; KORU-PERP stays unclassified (counted under other crypto).
- The first deploy restates deployed history: the four approximate days (market files, tradfi, olp_market,
  concentration, share) and the days DefiLlama filled (open interest that became null, Market Share's early dates).
  The gate's history check blocks it until the owner decides.

## Changes on 3 Dec 2026 (the owner's calls)

- The owner: erase "Markets listed", "Active accounts" and "Treasury share of gross revenue" (a tile in its place),
  "nothing else goes". `mk.listed`, `ac.active` with Overview's `ov.active`, and `tr.share` are gone. Their old links
  open `mk.flow`, `ac.traded`, `ov.traded` and `tr.t_share` (`CARD_ALIAS`; `tests/catalog-links.test.mjs` holds every
  alias to a card).
- Overview's accounts card is `ov.traded`, "Accounts that traded", pointing to `ac.traded`, with its control, headline
  and info text, in the old slot and size. On Accounts `ac.traded` takes the first row across; the pairs beneath are
  as they were.
- Protocol Treasury's fifth tile, `tr.t_share`, "Treasury share" with the label "Of gross revenue": the latest day's
  share in `spreads_daily.json` (the date the 20% began, 25 Mar 2026, is in its info text; a longer title wrapped
  and made the row taller). The gate already ties every day's share to the reports' `treasury_share`. Five quarter tiles
  share one row from 1280 px wide, where the page runs on ten columns (base.css: tiles a fifth, halves and full rows
  unchanged); narrower, two tiles to a row and the last of an odd number across the row.
- Left in place, with their checks: `markets_listed.json` (no card read it before either: `mk.listed` drew
  markets_scope's `listed`, which the page still reads for `few`), `accounts.json`'s daily `active_1d`, `active_7d`
  and `active_30d` (no card draws them now; `ac.volper` divides by the 30-day count at month end), and financials'
  `treasury_share` (implied daily revenue, revenue by account).
- The live strip is gone (the owner: "this live dashboard doesn't really do anything. pretty insignificant imo",
  then "yeah remove live strip"). Overview opens with its four tiles. The page loads no strip code or file and opens
  no connection to another host: the CSP's `connect-src` is `'self'` alone. The publish job no longer builds `live.json` or
  `live_state.json` (`pipeline/build_live.py`, `pipeline/onchain/livebase.py` and the strip's tests and fixture are
  removed; `qa/render.mjs` no longer stands in for Arbitrum). An old `card=ov.live` link opens Overview's first tile.
  The gate's history check compares only the files `ci/live.py fetch` downloads (`FILES`), which never included the
  two, so their absence holds no deploy. The code is in git history at `b7eb683` for the token launch.
- The charts' watermark is the site's address, `varmonitor.xyz`, with no mark: the page face at its regular weight
  (400) with the rail name's tracking, upright, white at 16%, 16 to 26 px (a 31st of the plot's width), medium weight (500), in the plot's lower right
  (86% across, 82% down; 8% at 16 to 22 px and 74%/70% until 4 Dec 2026, when the owner asked for it "more apparent" and named
  Blockworks' watermark as the touch he likes), on every plot at least 220 px wide and drawn over the series (`stamp()`, `watermark()` and
  `WM` in `site/js/chart.js`). It is added to what is beneath it (`blend: 'lighter'`), not laid over it: plain white
  this faint shows on the dark plot and vanishes on a bar, so the bars seemed to cut the word. On a chart of rows
  (bars across, dots, the waterfall) it takes the gap between two rows, so no row's rule runs through the word. The
  market map carries it in its largest tile, whose label is at the top left: anywhere else it lands on tile labels
  (`leaves()` gives each tile's `box`, measured from the canvas; a node's own layout is measured from its group,
  which the keyboard's tooltip had wrong). A downloaded image carries the same watermark in its plot and no mark in
  its footer. The owner's words, over three rounds: in each chart so a screenshot still carries it, `varmonitor.xyz`,
  transparent, no logo, the rail name's font; on 14 to 30 px at 26% in the centre, "fainter", "a bit more lower
  right", smaller ("촌스러워"); on 12 to 15 px at 13% slanted, "bigger, fainter, no italics"; on that at 600, "is it in bold? if so unbold it".

### A market's own page, one level deeper (preview, branch `next-market`; not on `main`)

- Every `market/<TICKER>.json` carries `facts` (`pipeline/market/facts.py`, market builder): `rank` and `of` by the
  latest table's 24-hour volume (since 5 Dec 2026 a tie at the cent keeps the table's own order, the API's volume at its
  precision then ticker; the page's Markets table still breaks such a tie by ticker), `share` of that table's volume (six
  decimals), `prev` and `next` (the tickers either side by that rank), `removed` (a market not in the table: the last
  daily date, flow.json's rule) and `twin` (the other instrument of a `config/pairs.json` pair, when it has a page). The
  market builder's check and the gate (`check_ties`) recompute them from markets_latest and swap_pairs.
- `market_cost/<TICKER>.json` and `market_cost/index.json` (`compare.daily`, execution builder): the cost card's own
  history, per UTC day, from the same samples and rules as execution_compare (a venue counts within 45 s of Omni's
  quote): Omni's median and each venue's median of its samples' own all-in costs, book cost plus two of the sample's own
  verified taker fee (`<venue>`, null on a day whose fee cannot be stated; until spec 50 the median book cost plus two
  of the day's median fee), or the book cost alone (`<venue>_book`) for a venue whose fee is verified on no day; `n`
  the samples behind the day. Every market page with such a day has a file (the nine pairs today; the wider set once
  `compare/` fills). The builder's check rebuilds them; the gate (`check_market_cost`) recomputes them from the store.
- The page: a facts line under the title (instrument, class, listed, rank, share, or the removal date; the twin as a
  link; `site/js/facts.js`), previous and next by rank beside the title (`[` and `]`), the cost card as a sixth card
  (`cost` in the `mk.market` entry), and Execution's dot rows open a market's page (`opens` on `ex.venue`).

### Real addresses and link previews (preview, branch `proto-paths`; not on `main`)

- Every page is a path with the segments it had after `#/` (`/omni/markets/BTC-PERP?range=30d`), followed in place
  with the History API (`site/js/route.js`: `routeOf`, `pathTo`, `adopt`, `isRoute`, `navigate`; `app.js` `go`, the
  click handler and `popstate`). An old `#/` link is turned into its path by `boot.js` with `replaceState` before
  anything is drawn: no history entry, no flash. Every asset and data file is addressed from the root (`data.js`
  `ROOT`, `index.html`), so one shell serves any path.
- `pipeline/build_pages.py` (the last builder; it never holds the build) writes `<path>/index.html` for each page and
  each market of `market/index.json`: `site/index.html` byte for byte outside its `<!--head ... <!--/head-->` block
  (title, description from `pipeline/config/pages.json`, canonical, Open Graph and X tags). Also `404.html` (the shell,
  noindex), `sitemap.xml`, `robots.txt` and `og/index.json`. The site root is the data folder's parent
  (`VM_SITE_ROOT` overrides). The generated files are git-ignored.
- Cloudflare (`hosting/wrangler.toml`): `drop-trailing-slash` serves `/omni/markets` from `omni/markets/index.html`
  without a redirect; a path without a file gets `404.html` with a 404 status (`404-page`), and the page routes it.
- Preview images: after the gate, `qa/og/pages.mjs` (100 s budget, continue-on-error) moves through the built site in
  the page checks' browser and draws `og/<path>.png` for the 14 pre-launch pages and the 30 largest markets with the first two
  headline figures each prints (the $VAR page none: `bare` in `pages.json`, as its first figures are multiples); `ci/live.py og` fills any it did not draw with the deployed copy, else `og.png`. The
  image address carries the build timestamp, so a new publish updates each page head. The standby runs both
  (`preview_images`). The Arc templates share the official mark, wordmark styles and a static frame. Failed
  pages get a second attempt within the same 100 seconds. A missing shared asset leaves the fallback intact.
- Checks: `qa/gate.py check_pages` (page section) reads the files back; `qa/render.mjs` serves paths as the host does,
  moves in place with pushState and popstate, loads paths cold for the layout-shift check, and loads five old `#/`
  links cold (`page: old #/ links land on their path`). `tests/route.test.mjs`, `tests/test_pages.py`.
- Cloudflare Web Analytics: the beacon Cloudflare injects runs with `spa: 2` (Chrome's soft-navigation entries,
  falling back to the Navigation API, then to wrapped pushState and popstate). With Cloudflare's own beacon file
  injected into the preview (3 Dec 2026, Chrome 158): an old `#/` link counted one view at its path, each click in the
  rail and a Back one view at the new path (the query is not recorded). Hash routes were all counted as `/`.

### A phone's taps (preview, branch `clean1`; not on `main`)

- A phone, X's in-app browser included (390 x 670, 59% of visits come from X): the range buttons, the Markets tabs,
  every ⓘ, camera and ⋯, the menu and search buttons, the logo, the card controls, table pagers, a market's
  neighbours, the Markets search and the drill-down sheet's buttons and rows answer a tap 44 px square (the end of
  `components.css`, the phone block of `inspect.css`). A control keeps its look: a transparent
  `::before` or a 44 px box whose background stays the old size takes the tap, and neighbours sit 44 px apart centre to
  centre. Left under 44 px: legend keys, sort headers, wallet links in rows, the Markets class chips (a sideways
  scrolling row), the funding heatmap's cells and the $VAR page. On a phone the Markets table reads Market (pinned),
  Volume, Open interest, then Type and Class.

### The drill-down panel, from the dashboard's own parts (preview, branch `panel2`; not on `main`)

- The owner kept the panel's look (spec 22) and rejected its content: it printed what the tooltip already says ("i can
  see the same info when i hover on the bar man whats the use?"). The rule since spec 23: the panel never shows a
  figure the card, its tooltip or its headline already gives for the point; only its header repeats the point's own
  figure and date (and drops its change where the card's headline prints the same change). Since spec 24 also: a
  panel exists only where the point holds something no page already shows, and no two cards open the same panel.
  21 cards have one (`drill` in the catalog, `site/js/inspect-core.js` `DRILLS`). Not clickable: accounts, levels
  (TVL, the treasury, the OLP vault, pool balances), daily implied revenue, a market's own page, cards whose parts are
  the tooltip, Volume to open interest (the Markets table again), every Operating Results card and the cumulative
  OLP PnL (the statement by period and the daily chart again), and half-hourly readings (7D). An old link to one
  opens the page at the card without a panel.
- It is made of the site's parts, drawn by their code and classes (`site/js/inspect.js`): a card for its header (card
  title, the figure in the headline style, its change and beside it in the label style what it is put against, by
  its date: `vs Mon 23 Nov`, `vs 7 days to 23 Nov`, `vs 16–22 Nov`, `vs Oct 2026`; the date, the day's listings within
  the card's scope or a period's `Biweekly update` link), then the pages' forms: on a venue panel the change chart
  (chart.js `hbar` diverging from zero, signed labels, the watermark; titled `Volume change, by venue`, the comparison
  under the title in the same words), and no such chart above a markets table (the owner: "its shown in the markets
  table below", the `Change` column, whose sub-label names the comparison, `vs 23 Nov`); tiles that are content (the
  two parts of a ratio, a period's parts, the deposit panel's accounts); the table of what is inside (every market of
  the point, `Share` where they add up, `Change`; ten rows, `Show all`, sortable as the Markets table). No tiles of the
  point against its averages and no rank (the owner, 4 Dec 2026: four yardsticks for one figure; the chart already
  shows a day among its neighbours). `site/css/inspect.css` only places them; `tests/inspect.test.mjs` fails it on a
  type size, colour or radius of its own.
- One comparison per panel, no control (spec 27): a day of volume or anything built on it, and a seven-day figure,
  against a week earlier (TradFi is shut at weekends); open interest panels (`ov.oi`, `mk.oi`, `mk.ls`, `sh.oi_ex`,
  `sh.oi_dex`, `mk.peers`) against the day before, positions staying open over a weekend (`comparisonOf`, a drill's
  `vs: 'd'`). A week, a month or a period against the one before. An old link's `vs` is ignored.
- Per card: volume and open interest, what moved market by market and every market; `mk.ls` its own, in long minus
  short (twice the long open interest less the whole, the largest imbalances first); `tf.share` its own seven days,
  each market's volume over the seven days ending on the point against those ending on the comparison day; the four
  cards against venues, each venue's own change in percent (`mk.peers`, a share of a sum, in dollars) and the levels;
  the three period cards their own parts as tiles with their change on the period before (`ov.profit`: gross revenue,
  market-making costs, rewards; OLP PnL: net profit and Protocol Treasury inflow, or OLP PnL and volume per dollar;
  `ov.revenue` has no panel since it draws the daily figure); deposits the accounts that
  deposited and withdrew; the monthly account cards both parts of their ratio.
- Price (specs 25 and 29): every markets table of a volume panel (`ov.volume`, `mk.volume`, `mk.concentration`,
  `tf.classes`, whose class sits under the ticker, `tf.share`) ends with one `Price` column wherever its span has
  prices: the close of the point's last day as a price (`$89,192`, `$151.02`, `$0.01523`, the format unit `mark`, never
  a magnitude) and beneath it the change over the point, the open of its first day to the close of its last, sub-label
  `24h` on a day, `7d` over seven days or a week, the month in the header's words (`Nov 2026`); a month file carries
  its first open and last close from November 2026. A span that starts before 17 Oct 2026 has none. Not on the open
  interest tables (their long-share bar leaves about 20 px, the column needs 88). The owner's other form, `Open`,
  `Close`, `24h`, is `PRICE` in `inspect-core.js` and wants a panel of about 580 px. The price is never a headline, a
  tile or a chart. On a phone the table scrolls sideways with `Market` pinned. Deposits opens a panel on days only.
- Market map (3 Dec 2026, the owner: "market map of that day"): the last section of the volume panels (sized by
  volume; TradFi share over its seven days) and `ov.oi`, `mk.oi` (by open interest): the point's markets in the card's
  scope drawn by the Markets page's own treemap (`treemap.js`), a tile opening its market, the legend under it; 300 px
  high (260 on a phone). The whole point at once, never bars by market.
- What the panel reads beyond the files the pages load, each with a builder check and a gate tie: every market of each
  day in the day files (`markets`: ticker, segment, class, volume, open interest, long share, long open interest,
  whole dollars; from 17 Oct 2026 also open and close, Omni's own mark price at the readings that open the day and the
  next, from the store's sealed days and the raw readings they name, eight significant digits, a day's close the next
  day's open, every priced day tied to the readings in `check_days`; `volume.market_total` their sum per segment, `check_days`, every market against the market files on
  a sample of days); `data/month/<YYYY-MM>.json`, a whole month's markets added up, so a month of a flow reads two
  files and not sixty (`check_days`, exactly the sum of its days); `accounts.json` `depositors` and `withdrawers`, the
  on-chain aggregates' `unique_depositors` and `unique_withdrawers` (`check_depositors`; the largest deposit and
  withdrawal are not kept by the aggregator, which holds no single transfer); `revenue_accounts.json` `revenue`, a
  month's implied gross revenue, the other part of per account (`check_revenue_accounts`); `flow.json`
  `listed_markets` and `removed_markets` (`check_markets_extra`); `tradfi.json` `volume_7d` (`check_tradfi_basis`);
  `share_levels.json` (`check_share_levels`).

### The Interval control (preview, branch `interval`; not on `main`)

- The owner (4 Dec 2026): "i need daily, weekly, monthly bar toggle in the charts possible". Every chart of bars over
  days carries `Interval` with Daily, Weekly and Monthly, in the cards' control form, after the card's own controls
  (`INTERVAL` in `catalog.js`). `buildTime` decides (`view.interval`), so a card that comes to draw such bars takes it
  with no catalog entry: today `ov.volume`, `ov.revenue`, `mk.volume`, `mk.oi` (while it draws bars), `tf.classes`,
  `ac.new`, `dp.flows`, `fin.daily`, `tr.inflow`, `rw.paid` and a market page's volume card. None on report periods,
  monthly files, points weeks, lines, sampled days, or while Cumulative draws its daily running total.
- It opens on the range's own bar (`barGran`, stepped down for a young series), so a reader who never touches it sees
  the site as before. It offers that bar and each other one that draws at least three bars over the days in view, by
  the rule that keeps a chart free of empty slots (`barsOf` in `data.js`), each at least 1.5 px of the plot as drawn
  (`MIN_BAR_PX`; the card's width less 48 px for the value axis). With one interval left (7D) it is not shown. The offer
  is read again when the card's width changes (Daily at All on a wide card, not on a phone). A choice the range or the
  width cannot draw falls back to the range's own bar and is kept for the session, so it returns where it can be drawn.
- Weeks run Monday to Sunday and months are calendar months, as `buckets` has always drawn them; the first and last
  bars of a range hold only its days and are named by them (`5–6 Sep 2026`). A flow adds up over a bar, a level takes
  its last day. The unit line, the tooltip, the table view, Share and the drill-down panel follow the bar drawn
  (`grain`); the headline is the range's figure whatever the interval (`headlineOf` does not read it).
- A card's link carries `interval=d|w|m` when the card draws another bar than its range's own (`intervalParam`); a
  link opens with it, and one the range or the width cannot draw falls back. When a fallback drops it the address is
  written again (`app.reparam`). A market page's card links carry no control, as before.
- On a desktop, where its name would give the header another row, it shows its value alone (`iv-compact`, as
  `compactCtl`). On a phone it sits on the controls' row under the title and answers a tap 44 px square.
- Checks: `tests/interval.test.mjs`; `qa/render.mjs` opens a weekly and a monthly view of `ov.volume` and `mk.oi` at the
  first width and holds each to its unit line, control, address and unchanged headline (`INTERVAL_VIEWS`), outside the
  residency check.

## Changes on 4 Dec 2026

- From 01:00 UTC every hourly build was held and the live site stayed on its 00:00 UTC data for hours, on the day
  Variational's founder sent his followers to it: the rendered residency check blocked because two unrelated Overview
  figures printed the same text, `ov.t_revenue` (cumulative gross revenue, reported) and `ov.vault` (the Core OLP
  Vault's on-chain balance), both $71.0M. The owner waived the pair (`25d3d83`) and agreed to the lasting fix: "a
  chance match between two different measures only warns while a true repeat still blocks". The check now compares
  the unrounded values behind the printed text (see the rule under "Rules for anything a reader sees"); the pair is a
  warning, and its waiver is gone.
- Overview's `Gross revenue` is the daily figure (the owner: "i want daily updates on revenue", and the implied figure
  is "basically very accurate"): the series `fin.daily` draws, the range's total as its headline (the daily average
  at All, as Trading volume), pointing to `fin.daily`, no panel; the title rule's one exception (above). The backend
  verifies it: the reports builder writes `revenue_check.json`, which no page reads, with every closed period's daily
  sum from the day after the previous report's end through its end against the reported gross revenue (17 periods
  from 25 Mar 2026 within 4.53%, mean absolute 1.72%); the gate warns when the latest differs by more than 5% and
  `ci/report_alert.py` keeps the `report-alert` issue past 10%, never blocking. The older rule in
  `pipeline/reports/spreads.py` (`TOLERANCE`, 5% on every period) still fails the reports build and so holds a
  deploy; it is left as it was. The card names its home (`pointer`), so the catalog residency check counts it as
  `fin.daily`'s copy on Overview, which may repeat a page's chart.

- Operating Results' daily card is titled `Gross revenue, implied from treasury inflow` (was `Gross revenue, daily,
  implied from treasury inflow`): with the Interval control its bars may be weeks or months, and the owner's call on
  4 Dec 2026 was "drop daily". Its id (`fin.daily`), file and info text are unchanged.

- The owner, 4 Dec 2026, on the last rule that could freeze the site over a report: "warning". A reporting period
  whose daily figures differ from its reported gross revenue no longer fails the reports builder's check
  (`pipeline/reports/spreads.py` had stopped the build past 5%): `ci/report_alert.py` warns past 5% and opens a
  `report-alert` issue past 10%, from `revenue_check.json`, and never blocks. The gate's own tie of the same figures
  (`spreads_daily: within 5% of reported spreads paid per period and 1.5% overall`) is a warning too; the structural
  half (implied equals treasury inflow over the share in force) still blocks. The on-chain treasury inflow's tie to
  the reported inflow (5% a period, 1% overall) is a warning too since the owner's "2 warning" later the same day
  (it stood at +0.73% overall): the gate's tie warns and `pipeline/build_chain.py --check` prints the difference
  without failing; that a report period is covered on-chain at all, and the reported holdings, still block.
- The credit `by Ponyo` in the foot links to the owner's X profile, `https://x.com/ponyo_fp` (his call, 4 Dec 2026; a first
  version linked another handle and he corrected it the same day; `tests/test_credit_link.py` holds it): the same words, a link
  that looks as the text did and underlines on hover and focus, opening in a new tab.

### Execution's wider comparison, controls that always do something, descriptions with figures (spec 46, branch `ops2`)

- Hyperliquid's rounding: `execution_compare.json` carries `hl_round` in every cost cell, the median of the samples'
  `hl_round_bps` over the samples the venue's cost counts in (0 on the finest book, null exactly where `hl_n` is 0;
  `compare.ROUND` names the venues whose books may be aggregated: Lighter's are exact and carry none). `ex.venue`
  counted a market cheapest on Omni only where Omni's cost was below every venue's cost less that venue's median
  rounding, on the printed figures; since spec 50 the builder decides the verdict sample by sample at source precision
  and the page counts from it (see "Execution's comparison after the outside audit" below). A Hyperliquid dot drawn
  from a coarser book (`hl_round` above 0) says `coarser book` in its tooltip. The builder's check holds the field's
  shape and the rebuild; the gate's tie recomputes it from the store. On the nine pairs on 4 Dec 2026 the rule changes
  no count in any range, size, fee setting or group.
- A control offers an option only where choosing it draws something different for what is in view (`Card.compose`):
  the venue comparison's choices on the rows of the page's range, the group shown and the size chosen (`venueOffer`:
  a group with another venue's figure in the range, All where its rows hold two groups or more, Funding and a size
  where a venue has a figure for them in the group, Fees Excluded only where it draws something else, a venue's cost
  with fees apart from its book cost or a verdict that turns with the fees (until spec 50: where a venue's cost in view
  carried a known fee above zero), Included always, so an unknown fee still says so); a series of a daily file within the range shown
  (`inWindow`); the waterfall's Period without the latest report date (it is the latest two weeks) and with Selected
  range only where the range holds more than the latest period. A control left with one option is not shown. On 4 Dec
  2026 this hid only the waterfall's latest report date.
- `qa/render.mjs` tries every option of every card control, the Interval and the toggles, on every route and range it
  visits at the first width, in the page by the card's own code (`Card.probe`, `figuresOf`: the numbers, rows, buckets
  and headline a choice would draw, never its labels; a ranked list on the rows its control keeps), without drawing, and
  reports two options that draw the same figures. On 4 Dec 2026 it held on every page, the token pages dormant and in
  both launch rehearsals (`preview/build_sites.py`). It blocks on a push and on a run by hand and warns on an hourly publish (`--no-shift`), which must not freeze
  the site over a display fault. It adds well under a second to a run.
- Page descriptions carry two or three of the page's own headline figures as of the latest complete UTC day (the day
  before `data_as_of`): `described` and `market_described` in `pipeline/config/pages.json` name each figure's file and
  field, `build_pages.py` formats them as `format.js` does and keeps the plain sentence when a figure is missing or the
  text would run to 160 characters; `check_pages` recomputes every description from the data files with its own code.
  Execution, Research Library and Data keep their sentences; the $VAR page carries points only, never a valuation figure,
  and only while it is dormant (`dormant_only`); its group's live pages keep their sentences.
- The floor (the coordinator, from the numbers above): a median in `execution_compare.json` (Omni's, a venue's, with its
  fee and rounding) is published only from 8 samples in the range (`compare.FLOOR`, about five hours of readings), a
  venue's funding mean only from 8 readings that hold one; below that it is null and the card draws no row for a market
  with no figure in view (absent, not greyed; the headline's denominator follows). The builder's check and the gate's
  tie hold it. On the nine pairs (4 Dec 2026, fresh `data`): 630 figures before and after, rows and counts the same in
  all 84 states; the thinnest figure rests on 9 samples. `market_cost/` has no floor.
- The publish switch: `pipeline/config/compare.json` `publish` decides whether `execution_compare.json` and
  `market_cost/` read `compare/` at all (`compare.publish_wider`, the gate's `compare_wider`). Off, they are the nine
  pairs from `exec/` whatever the store holds, so the collector's `VM_COMPARE=on` changes nothing public. A build may set
  `VM_COMPARE_PUBLISH=on` (or `off`) for itself: a private preview of the wider set; the builder's check and the gate
  follow the same setting, so a preview's gate must be run with the variable too.
- The switch is `on` since 4 Dec 2026 (the owner's word that day, on the real figures of the first seven readings:
  "publish"; the figures as they are, the card not reframed). The collector has written `compare/` since the 12:30 UTC
  reading of that day (`VM_COMPARE=on`), so the wider set's history begins there: a market's figure appears once its
  range holds 8 samples, and the nine pairs keep their history from `exec/`. Back: set `publish` to `off` and push (the
  cards return to the nine pairs at the next build; nothing in the store changes). `tests/test_execution_compare.py`
  holds the setting.

### Execution's comparison after the outside audit (spec 50; on `main` since 4 Dec 2026 22:21 UTC)

An outside audit (4 Dec 2026) found the verdict taken on rounded figures and with the median rounding, a valid fee change
able to stop the build, a reading's second line dropped, ranges that a stalled feed kept full, and two quote rules. Each
claim was reproduced with a failing test first (`tests/test_execution_verdict.py`, `tests/controls.test.mjs`).

- The verdict is the builder's (B26, B27): every cost cell of `execution_compare.json` carries `cheapest` and
  `cheapest_fee` (fees excluded and included): true where Omni's unrounded median is below every venue's unrounded median
  lower bound, each counted sample's own cost (with fees, its all-in cost) less that sample's own rounding; false where it
  is not; null where Omni or every venue has no figure (a venue below the floor takes no part). `ex.venue` counts from
  them only; a file without them (written before this change, for the minute between a deploy's files) is counted by the
  old rule. On the store of 4 Dec 2026 21:00 UTC two verdicts turn, fees excluded, in every range: XAU-SWAP at $1K
  becomes Omni's (0.2661 against 0.2742, both printed 0.27), SOXL-PERP at $100K stops being Omni's (9.4841 against a
  sample-by-sample bound of 8.5896, 4 of 14 samples on a coarser book; the median rounding was 0).
- Fees, sample by sample (B11, B29): each fee reading is checked on its own against `venues.json`'s verified rates, so two
  verified rates in one range stand. `<venue>_all` is the median of the samples' own all-in costs (equal to the median
  plus `<venue>_fee` while the fee holds); `<venue>_fee` is two of the fee at the range's newest counted sample, the rate
  in force (it was two of the median reading, 9.9 bps for four readings of 0.9 and four of 9, which no check accepts).
  Three states the store keeps apart where it can: a verified rate is used; a missing Hyperliquid reading (settings not
  read) takes the reading nearest before it, else after it; a reading that says the verified rate no longer applies (a
  Hyperliquid rate not verified, or no Lighter reading, which Lighter's capture writes only where the venue's own list
  gave a fee other than zero) leaves the range without a fee: the dot is the book cost, "fee not included". A Lighter
  list that could not be read is written by the collector as the configured zero (`pipeline/capture_hl.py`
  `lighter_reading`), so that missing state is still one value with a verified zero; telling them apart needs a
  collector change. The fee note names each market's rate in force (the newest reading).
- One observation per venue and reading (B28): every line of a reading is kept (the compare line first, then the exec
  lines as written) and each venue takes the first line it counts on against a usable Omni quote, else the first it
  counts on, each with the Omni quote of its own line; Omni's quote is the first usable one against which a venue counts.
  The same in `build_execution.py` (`matched_line`: Hyperliquid's line is the one it took before, so the history-locked
  columns do not move) and in both gate ties. 53 Lighter matches of the nine pairs come back (7,635 to 7,688); 491
  figures of the nine pairs in `execution_compare.json` move (190 medians, 301 counts; All HYPE-PERP $1M Lighter
  22.99 to 23.12 on 515 to 527 samples; USOIL-SWAP $1M Hyperliquid 6.14 to 5.74, 100 to 197 samples at 7D), 233 daily
  figures in `market_cost/`; no wider market's figure moves.
- Ranges end on the build's day (B30): `range_end`, the latest table's day (or the newest reading's when later), with
  `as_of` and `readings.last` keeping the newest reading apart; a stalled feed leaves 7D without figures and the card
  draws "No data yet" there.
- The window and the quote (B40, B39): where Omni quoted the size the capture's own flag (`matched`,
  `lighter_matched`, decided on unrounded times) says whether a venue counts; where it did not, the stored gap counts
  only strictly inside 45 s (a stored 45.000 cannot be told from 45.0004). Every stored line carries the flags and they
  agree with the stored gaps on all 23,670 cost lines of 4 Dec 2026. Omni's quote is usable only where the market pages'
  two-sided rule holds (bid at least half the ask, at most 6,666.67 bps; `compare.usable`, the gate's
  `COMPARE_SPREAD_LIMIT`): the four DRV quotes of up to 8,476 bps now count nowhere, which moves no figure.
- `compare_pairs.json` is parsed once while it stands (E10); the gate reads the comparison store once for both ties
  (E11).
- For the owner, unchanged: the builder's 5,000% funding stop (B12), and the 50 largest markets taken before the floor
  (B33).

## Changes on 5 Dec 2026 (an outside audit's findings, branch `gate2`)

- History against the previous deployment (B10). `ci/live.py` tells `none` (meta.json answers 404) from `invalid` (it
  answers with something that is not a v2 meta.json) and `error`; `fetch` errs on a missing or unreadable
  `market/index.json` or `day/index.json` and on any market or day file those indexes list that is not served. The gate
  fails on `none` and `invalid` (before, both passed as a first deploy), on a compared file the deployment did not
  serve, on a folder without `_status.json`, and when it compared no series. `qa/gate.py --first-deploy` is set
  only by a person. The standby still counts an `invalid` answer as internet. The history check reads one address, the
  run's own deploy target (`SITE_URL`: Pages with `VM_HOST` unset or `both`, `https://<VM_DOMAIN>` with `cloudflare`),
  never another: an older copy elsewhere is not the previous deployment (an independent review, 5 Dec 2026, found a
  +20% restatement passing against an old Pages copy when the address fell through). An address that cannot be read
  holds the deploy. One that serves no build is a first deployment there, which a person starts: Publish run by hand
  with the boolean input `first_deploy` checked (`gh workflow run publish.yml -f first_deploy=true`; through the steps'
  `env`, honoured on `workflow_dispatch` only, never set by the collector's dispatch, the schedule or a push), or on the
  owner's Mac `ci/standby.py rehearse --deploy --first-deploy`. Such a run leaves out only the comparison with the
  previous deployment; every other check runs, and the next run compares with what it deployed. With `cloudflare` and
  no build at the domain, `ci/hosting.py route` stops the run before the build unless it is such a run.
- A file `ci/confidential.py` refuses stays in its checkout: named once per run in an error line, never committed, never
  counted by the collector's settling as an unpushed reading (`datastore.refused_paths`), so it neither delays the
  hourly dispatch nor reddens a run whose reading is on `data`. The publish job's commit step still exits 1 on it.
- The layout-shift check on hourly runs (B13): see rule 1 and `ci/full_check.py`. The record is
  `checks/full_check.json` on `data`; the standby reads and writes its own `store/` copy of it.
- The $VAR page's optional files (B31): `build_reports.write_optional` writes `var_live.json`, `var_launch.json` and
  `var_treasury.json` only as strict JSON that passes their own check, else their empty state with a `::warning`; a
  relay figure that is NaN is never saved. The gate's checks are unchanged.
- Ratios and ranks at source precision (B43): turnover, long share and the long/short ratio are divided from the API's
  decimal strings (`market/common.exact`) in `markets_latest`, the daily market files (long share and ratio) and the
  intraday window, and the latest table is ranked by the API's volume. The builder and the gate tie them to the source.
  Daily turnover at source precision is on branch `gate2-turnover`: it restates 308 deployed values on 74 market files
  beyond the history tolerance and waits for the owner's word in `qa/accept.json`.
- `publish.yml` permissions (S05): read-only by default, each job names its writes, the job token only in the three
  steps that call GitHub, checkouts without stored credentials, the store push authenticated in its own step.

## The $VAR page after launch (preview, branch `tge2` from `panel2`, 3 Dec 2026; not on `main`)

- One page, two states: `token/var` names `state` in the navigation (`file: 'var_live'`, live once its `token` is not
  null). A card with `state: 'before'` or `'live'` is drawn only in that state. Live, the page keeps its own range (24H,
  7D, 30D, All, opening at All; one longer than the token's life is disabled; 24H exists only there, `RANGES_LIVE`) and
  the rail drops `Not Live`.
- Live, top to bottom (specs 30 and 32, the owner's 4 Dec 2026 calls): five tiles, Price, Volume 24h, `For buyback and
  burn, 24h` (the Protocol Treasury's USDC inflow over the 24 hours, whole dollars, labelled `Protocol Treasury inflow`),
  Genesis Distribution claimed, Claimed tokens still held; `$VAR price` (form `price`: the close as a line,
  volume per interval as bars in a pane beneath, chart.js `pane`; one-minute candles on day one, five-minute while they
  fit, hourly otherwise; `Candles`; High, Low and Since launch as `rates`, never the price; the file's `events` whose `on`
  is price as markers: the first trade, the first burn as it arrives); `Buyback and burn` (second, from the first minute
  so nothing shifts when the first burn lands; the owner's edits of 4 Dec 2026: headline burned to date against supply,
  0 until the first burn, with `Buyback and burn today` beside it (the owner, 4 Dec 2026: no label on the page begins with "For"); no pace figures, no line over the plot, no list of
  burns, no "Protocol Treasury" on any face; `Unit` USD: the treasury's inflow per day with buyback and burn spend beside
  it once buys are on chain, Tokens: burned per day; `Latest inflows` beside the plot); `Buyback and burn, by day` under
  it (`form: 'days'`: the days its chart draws as Date and Amount, newest first, ten rows and the pager, its own Unit).
  Today's figure is one value (Ledger `today`): the card's figure, its last bar and the days card's first row; claimed and still held by hour (two rows tall, claiming opened marked,
  `fileEvents`) beside where claimed tokens are over recipients by allocation size; the largest recipients; `Holders`
  (hourly, from every transfer since deployment), `Holders, by balance`, `Largest holders` (a contract named only where
  the chain shows what it is or the project documents it). `$VAR supply unlocks` is on the before-launch page only; the
  perp DEX card is gone (the owner: "useless after tge").
- `var_live.json` is written every build as `{as_of, token: null}` (`var.build_live`); `var.check_live` holds the launch
  shape (`LIVE_KEYS`) with its ties, and refuses any valuation key (market cap, FDV, multiple, Polymarket: the owner,
  3 Dec 2026). The builder's check and the gate fail a launch state until a launch indexer exists, and the gate fails
  any file carrying `rehearsal` or an index.html carrying the switch.
- Still held: in the recipient's own address or in a VestingWallet contract whose `owner()` is the recipient; tokens a
  recipient received from elsewhere count as moved first.
- Travel: once live, the page's preview image prints the price and the share claimed (`pages.json` `live`,
  `build_pages.figures_of`, `qa/og/pages.mjs` named cards); a copied card link on the page carries `v=<meta.code>`; on a
  phone the camera button opens the share sheet with the image where the browser shares files (`share` in card.js),
  else downloads.
- Alive (specs 28 and 31; `site/js/varlive.js`, loaded with the live page): a figure moves only because a real event
  arrived. Tier one is kept in the browser from the base's block on, exactly as the reader keeps it (`Ledger`; its
  agreement with the reader's next base is `tests/var-agree.test.mjs`): the venue's ticker moves the Price tile, the
  price chart's last point and forming bar and Volume 24h (the venue's own 24 hours; the base's figure is the same
  venue's), its klines the forming bar's volume; every token transfer moves claims (the claimed tile and line, Latest
  claims, allocation sizes and the median), every recipient's flows (still held, where claimed tokens are, the
  recipients table's rows) and burns (the buyback and burn card). The browser knows whose transfers count from the
  recipients file beside the base (`preview/rehearsal.py --recipients`: every address with flows, keyed by its first 12
  hex characters, with the lists that classify a destination; loaded after the first paint); a recipient's transfer to
  an address no list names is classified live as the reader would (code, token0/token1, the vesting schedule and owner).
  Tier two, the holders block, is read again whenever a newer base appears (a minute's timer; in a replay, every ten
  market minutes). A changed figure fades once (at most once a second), a live line's last point pulses once
  (`Chart.pulse`), new rows enter Latest claims and Latest burns at the top; the header reads `Live` with a steady dot
  and the last event's time to the second, `As of` while no source answers. Since spec 36 every live event comes through the relay (see "On the relay" below).
- The treasury (spec 32): Variational's docs send 20% of spreads to the Protocol Treasury on Arbitrum
  (`0x5e91b404…d645`) and "intend to use 100% of revenue directed to the treasury to buy and burn the $VAR token". The
  token file's `treasury` block (address, USDC, endpoints, explorer, `block`, `as_of`, `inflow_24h`, `minutes` [the USD
  of each minute of the 24 hours], `today`, `day`, `latest` [five transactions, a row a transaction: a settlement
  transaction carries one transfer per pool], `outs`, `buy_to`) and `treasury_daily` ({dates, inflow[, spend]}) are
  carried on in the browser by `treasurySource` (every 4 s: the head block and the USDC transfers into the treasury
  since; transfers out once a minute; a base more than ~7 hours behind is not carried on). Inflow is the rule of the
  site's own series (aggregate.py step 6; `preview/treasury.py --from-day` checks a day against treasury.json: 2 Dec
  2026 matched to the cent). Never called a buyback; no estimate of what it would buy. USDC out is a transfer out, and
  counts as buyback and burn spend only to an address `buy_to` names (empty until the token file names where buys
  happen). Settlement lands about once a minute (two transactions at about 24 seconds past), so between them the
  figures hold. In a preview the treasury's figures are Variational's real ones read now (`preview/treasury.py`, put in
  by `build_sites.py --treasury`, which also adds the base's endpoints to the copy's connect-src; `--treasury-only`
  refreshes a served copy), named `Protocol Treasury, live` top right of the card's plot and on their own line in the
  ⓘ, and they never move a rehearsal's own clock or its `Live` dot. Agreement: `tests/var-agree.test.mjs` with
  `tests/fixtures/var_treasury_agree.json.gz` (two real bases ten minutes apart). Not built: the launch build writing
  the treasury base (the hourly build would need the minute buckets from the store).
- The launch switch (spec 33; `site/js/launch.js`, the engine's stages in varlive.js `start`): one launch file,
  `data/var_launch.json`, written every build from `pipeline/config/var_launch.json` (`var.build_launch`, `check_launch`,
  the gate): `{}` until the launch is announced, then `at` (UTC) and `venues` [{venue: bybit, symbol}], later `chain`
  {name, explorer, rpc, decimals} with `token`, `distributor`, `burn`, `from_block` and `from_time` (where the token's
  history starts), `supply`. The launch watcher (another builder) or a person fills the config; a push publishes it.
  The page reads it on opening and every 30 s (10 s from ten minutes before `at` to an hour after) and switches itself in
  the browser, no deploy: before `at` and until the first trade it is the before-launch page with `Not Live`; the first
  trade is the venue's one-minute candle with turnover above zero from a minute before `at` (a page opened later gets the relay's closed
  minutes since the first trade). From it the page draws a seed (launch.js `seed`) the engine fills: Price,
  Volume 24h, the price chart from the first trade with its `First trade` marker, the buyback and burn tile and card from
  the treasury's base (`data/var_treasury.json`, read whenever the page's file holds no treasury, whatever else it holds:
  until 5 Dec 2026 (audit B07) it was read only while the file named no token, so a fresh tab on Buyback and Burn with the
  hourly copy of the relay's figures, which names the token and carries no treasury, had no card under `Live`; the header
  reads `Live` only while the page shows a card, else `As of`). The token's cards are drawn once `token`
  is in the file and every transfer since `from_block` has been read (no more than six hours back, `HISTORY_MS`), from
  zero; otherwise they wait for the first base (`var_live.json` with `token`, read every 60 s), which takes over with the
  treasury's live state carried across. Every state-'live' card is hidden while it has nothing true to show; a Unit
  option is offered only with its series. The page's file is pinned in memory (data.js `pin`) while the page holds it;
  leaving the page lets it go. Dry run: `?start=launch` on the day-one preview (`preview/rehearsal.py --launch`): the file
  holds the time and venue at 12:28, the token five market minutes after the first trade, the base (12:45) ten minutes
  after that, at three seconds a market minute. EDGE's claim contract first acted at 01:32, eleven hours before its
  first trade, so in the dry run the token's cards come with the base. Tests: `tests/var-launch.test.mjs` (each order of
  arrival), `tests/test_var_launch.py`. Since spec 36 the facts come first from the relay's snapshot. Since 5 Dec 2026
  (audit B22) the page takes the launch facts by the relay's own rule (`factsOf`): a venue the relay reads with any symbol
  it is given (Hyperliquid's spot index `@107`, a lowercase symbol; before, only `[A-Z0-9_-]{2,24}`, so a
  Hyperliquid-only listing left the page before launch), and `at` optional, read with `Date.parse` as the relay reads
  it: without one the page watches at once and any minute that trades is the first trade (the relay opens the venues at
  once); a seed with no time has no `as_of`, and an index names no token symbol. The launch file's check
  (`check_launch`, `build_launch`) takes the same facts. One fixture holds it for the three:
  `tests/fixtures/launch_facts.json` (`tests/launch-facts.test.mjs`: the relay's factsOf, readLaunch and relayLaunch;
  `tests/test_var_launch.py`: the file's check). Since relay5's second round (entry 13) a symbol must be text of the
  relay's shape (`SYMBOL`, mirrored in `launch.js` and `var.py` `_SYMBOL`, the test holding the page's equal to the
  relay's: letters, digits and `-` `_` `/` `.` `:` `@`, 1 to 40, at least one letter or digit), so a symbol with a
  space, an empty one, one of 41 characters or one that is not text is left out as the relay leaves it out, and
  `build_launch` keeps only the venues the relay follows.
- On the relay (spec 36): the page's live tier has one source, the relay's stream on the site's own origin
  (`/live/stream`, `site/js/relay.js`: R's reader lifted, `relaySource`); the page talks to no venue and no chain
  endpoint (the direct Bybit adapter, the browser's chain and treasury readers and the REST history are gone), so the CSP
  is `connect-src 'self' wss://varmonitor.xyz` (the second term for browsers that do not count a same-host wss: address
  as 'self': Safari before 15.4). Frames map onto the Ledger: `tk` the ticker (the volume's label from the venues it
  counts: `Bybit spot`, `Spot, 3 exchanges`), `bar` events and the forming `bar` the candles, `transfer` (with the relay's
  `burn` flag), `tin`/`tout` the treasury, `heads.treasury.ts` the treasury's clock, `launch` the facts. The page
  connects with its base's place (`placeOf`: `place`, else `chain.block[.index]`, `treasury.block`, the last closed
  minute), applies only what is past it, resumes with epoch and seq after a drop, and on a `gap` reads its base again
  (production: `var_live.json` and `var_treasury.json` afresh; a treasury-only gap takes a newer treasury base and keeps
  the chain's place), quietly. With no socket the header reads `As of`; it tries again with a jittered backoff (spec 49:
  the first try anywhere in 0 to 5 s, then 2 s doubling to 60 s, each by plus or minus half, so 30 to 90 s at most) and
  reads `/live/state.json` every 30 s meanwhile (a socket refused past the relay's 20,000 readers is the same case:
  `As of`, never an error). Every (re)connect reads `/live/state.json` first (`edgePlan` in `site/js/relay.js`), for at
  most 5 s (`boot`, audit B23: a read that has not answered is aborted and anything it brings later dropped, and the
  socket opens asking for a snapshot built from its place; before, a stalled read kept a healthy socket from opening), and
  resumes from it with its epoch, seq and version and `snap=edge` when it joins the page's place with no hole: in the
  same epoch by sequence; by place only where the copy holds an event of each domain at or before the page's place.
  The copy's last 100 events seldom hold a treasury event at launch rates (about 18 s of transfers), so after a deploy
  a page whose treasury place the copy cannot prove takes a snapshot built from its place (shared by every reader at
  the same place); a reader away longer than the copy in the same epoch resumes from its own seq with `snap=edge`; on
  `stale` it reads the copy again. For the relay builder: state.json carrying the last treasury events (as the
  snapshot's `recentTreasury`) would let those resume from the edge too. A page with no chain place (a seed, or the
  hourly copy after launch) still asks for every chain event the relay holds, though only Latest claims reads them.
  Frames as slow as one in 5 s (spec 49's `frameMs()` past 18,000 readers): nothing on the page counts frames. `Live`
  is the socket being open (no clock behind it) while the page shows a card (since 5 Dec 2026, audit B07: a page whose
  every card is hidden reads `As of`); a socket silent for 75 s (`quiet`; the relay's heartbeat comes after
  30 s of nothing) is closed and the header reads `As of`. A socket that opens and never greets is closed after 15 s
  (`first`; the greeting is sent on accept, not on the frame timer). The header's time is the last event's, so it
  steps with the frames. A figure's fade (480 ms, at most once a second) and a line's pulse (700 ms, when its last
  point changes) run once per change, whatever the spacing. The Wallet field shows only while the relay's ledger can
  answer (a token named, `lg` given and not `off`, never on the hourly copy). A `?wallet=` link waits for that, then opens.
  The page's side of `relay4` at `3a1aead` (5 Dec 2026): the exchanges an info text names (Genesis Distribution's sent
  to exchanges, Where claimed tokens are, the Holders' largest 100) are filled in when the ⓘ opens from
  `site/js/publishers.js`, generated from `pipeline/config/exchange_addresses.json` by the relay's own `publishersOn()`
  (`node tools/publishers.mjs`; `tests/publishers.test.mjs` fails until it is run after the config changes), for the
  token's chain (Ethereum: OKX, Bybit, Binance, KuCoin and MEXC; with no chain named, every exchange in the file). To
  keep five names (six on Arbitrum) within 50 words: "or one that forwarded tokens to it" became "or one forwarding to
  it", and "the exchange addresses ... publish and those that forward to them" became "the addresses ... publish and
  those forwarding to them". A wallet lookup answered 429 keeps what the panel shows (a panel opening shows the
  address, busy) and asks again after its `Retry-After`; received, held and where null draw nothing (no 0, no share
  card). Since 5 Dec 2026 (audit B24, E12) the panel shows the answer to the latest lookup only (`wallet.js latest`: a
  reply, or a retry, for a lookup a later one or the panel closing has overtaken is dropped; before, a slow reply put the
  earlier wallet back), and the tab keeps a lookup only for its 10 s, at most 32 (`tests/wallet.test.mjs`). A socket closed with 4000 (told `stale`) reads `state.json` again and resumes. No card, tile, chart, table or
  tooltip drew `lg.burn.usd` (the buyback card's dollars are the treasury's inflow per day); since `relay4` at `10022fb`
  the wire carries none, and the page, the launch file's check and the rehearsal carry no dollar value of a burn. An event dated before 2020
  (relay3's zero Arbitrum block times) is never drawn or summed: ignored, counted in one console note a minute
  (`state.early`); the hourly treasury reader (`pipeline/reports/var_treasury.py`) and the preview's read a zero log
  time from the block, as relay4 does. The
  launch facts come from the relay's snapshot; `var_launch.json` is read only while the relay cannot be reached. With no
  base the page starts from the relay's events; the token's cards start from zero only when the relay holds the chain
  from the facts' `from_block` (`cover.chain`), else they wait for a base. A destination none of the recipients file's
  lists names (exchanges, pools, vesting contracts) counts as elsewhere until a base lists it: the page looks nothing up.
- `var_treasury.json` (spec 36): the treasury's base, built by the hourly publish job (`pipeline/reports/var_treasury.py`
  from a small state in the store, `var/treasury_state.json`: the minutes, today, the latest transactions, the days
  completed after the site's series, the block read to; an hour's new logs a run, 24 hours when the state is missing or
  a day old; `{}` offline with no state). Not built: the token's own base in the hourly job (the chain indexer that
  reads every transfer since the launch, lists pools and vesting contracts and builds candles on the relay's basis);
  until one exists the token's cards rest on the relay's ring (150,000 events, about EDGE's first twelve hours).
  Its requests (4 Dec 2026, after a standby rehearsal on the owner's Mac stood in this step for 17 minutes): a block's
  time is asked for once a block, not once a transfer (`arb1.arbitrum.io` answers `blockTimestamp` 0 on every log, and
  an hour's 8,734 transfers sat in 121 blocks); the hour's budget (`BUDGET_S`, 150 s) also holds inside a range: the
  blocks read whole are kept and the next hour reads on, one block at least every run; the endpoint that answered last
  is asked first and a refusal, or a null result, goes to the next endpoint at once (a throttled first endpoint used to
  cost three tries and their pauses on every call); a request gives up after 20 s (`TIMEOUT_S`). Measured on the Mac
  with the first endpoint answering 429: an hour to the head, 8,362 transfers in 117 blocks, in 34.6 s with 2 range
  requests and 117 block requests. On GitHub the build step took 32 to 47 s in the six hourly runs before this, which
  an hour's 8,000 block requests could not fit: there the logs came with their times. The slow path was waiting for the
  first hour the endpoint that sends them refused.
- Previews on the relay: `preview/relay_director.mjs` (port 8796) starts, for each page load, a fresh local relay for
  that page's start (`preview/relay_local.mjs`: R's `relay/worker.js` under `wrangler dev`, fed by
  `preview/relay_stub.mjs` from the start's recording with the chain's real blocks, the treasury real from Arbitrum, the
  docs from the stub), refreshes the treasury base from the relay's first look on, and answers with the relay's
  addresses (`<meta name="vm-relay">`, `build_sites.py --relay`, honoured only beside the var_live switch): the socket
  direct, the snapshot and the wallet lookup through the director (`/relay/<page port>/<start>/state.json`, with the
  CORS header the relay never sends, since on the site they are the page's own origin). A start with `keep` answers
  with its running relay; `stopAfter` stops it that many seconds after the page has it. `/restart?site=<port>&start=<name>`
  restarts a running relay on its kept state as a deploy does (the stub plays on). Preview relays run with the file's
  daily budget of rows written (4,000,000 since `f8a2414`; day fourteen's history wrote 11,574 rows for 461,762
  transfers; the 60,000 of `10022fb` stopped day one's ledger at 05:11 market time). With
  `relay4` at `10022fb`, (b) restarted under two open pages (5 Dec 2026): each read `state.json`, resumed with
  `snap=edge` (a `resume`, nothing built for it), read `As of` for 1.5 s and 4.3 s (inside the first back-off), no
  figure went back, no row of Latest claims or Latest inflows came twice, no console error. A first load resumes from the copy
  it has just read when the copy joins its treasury place (`edgePlan`): the token's transfers are taken from the copy on
  whatever the page's place (Latest claims is their only reader; claims held before a hole are dropped) and a place
  the copy leaves behind moves to the relay's chain head, so a snapshot built for a page never carries transfer history.
  What holds a first load to a built snapshot: the treasury (its hourly file's block is up to two hours old, the copy's
  last 100 events reach back seconds at launch rates) and, three hours after launch, the bars (the copy holds 180, a
  page with no base needs the day's). For every first load to resume, `state.json` would carry the treasury events of
  the last three hours (as it carries three hours of bars) and a day of bars, or the hourly fallback would keep a day of
  bars. The replay's
  transfers carry their block and log index (`preview/rehearsal.py`). Agreement across the relay:
  `preview/agree_relay.mjs` (two bases 30 market minutes apart, the transfers and ten real minutes of treasury inflows
  through a local relay, every figure at the second base equal to it). The page checks stub the relay
  (`qa/render.mjs`: `/live/stream` and `/live/state.json` answer with an empty snapshot; the socket is not a request in
  flight). Since 5 Dec 2026 (audit B14) the gate also renders the launch states on every push and run by hand (not on an
  hourly publish, `--no-shift`; `node qa/render.mjs --launch-only` runs them alone): the four pages, each opened in a
  fresh tab against a stubbed relay, in four states: the first trade with no token, the token named with the ledger
  live on day one and on day fourteen, and a stale feed (the socket refused and `state.json` 503: the hourly file, `As
  of`). The fixtures are outside the deployed tree: the two rehearsal files (`preview/var-rehearsal-day1.json`,
  `preview/var-rehearsal.json`) as the relay's snapshot and the hourly fallback file carry them, and the treasury
  agreement fixture's second base, its times moved back by whole days to the rehearsal's clock, as
  `data/var_treasury.json`. Each page must show its cards (`LAUNCH_CARDS`; on the stale feed the Price page its tiles
  only: the hourly file carries no bars), every chart with points, `Live` (`As of` the hourly file's time on the stale
  feed), never `Live` over no card, and no console error. On `main` at `939e807` it fails on B07 (Buyback and Burn: no
  card, `Live`) and B16 (no claims or holders chart in a fresh tab); about 35 s. Since the audit's second round (5 Dec
  2026) seven states, on the rehearsal's own clock (the browser's time fixed at the rehearsal file's time, so the
  treasury's head is as fresh as at a launch): the snapshots carry relay5's fields (`first`, `lgl.claims`,
  `lg.burn.days`, the treasury's head and reader state), and one state is relay4's (none of them, zeros), the relay
  deployed until relay5 is. The ledger's figures must be the snapshot's (claimed share, holders count, burned tokens).
  The stale feed is held tighter: `As of` exactly the hourly file's time, its price and ledger figures printed, and no
  price chart (the file has no bars: nothing is drawn from nothing). Two states more: the ledger behind with the
  treasury reader down (Price `Live`; Genesis Distribution and Holders `As of` `lg.ts`; Buyback and Burn `As of` the
  treasury's head), and a reset (each tab first on day one, then every socket closed 1012 and a new epoch with `lg`,
  `lgl`, `lgs` null: no ledger card and no burn figure of the old epoch stands on any page). On the round-1 code
  (`fdcafe3`) the behind state fails on Buyback and Burn (`Live` under a stopped treasury) and the reset on every page
  (the old epoch's figures stand); about 45 s. Since relay5's round 5 an eighth: the ledger "replaying" (entry 21: its
  figures stand `As of` `lg.ts` on Genesis Distribution and Holders), then a `d` frame in the same socket swaps in the
  new facts' figures, `Live`, with no card of the page hidden or empty in between (a watch in the page) and a claim
  without its transaction listed without a link. The residency check takes a card declared as another card's table (`tableOf`: `var.burn_days`, the owner's
  call of 4 Dec 2026) as that card's copy by design.
- Launch day, in order: the relay deployed and woken days before (AGENTS.md "The relay"); the time and the venues set in
  its KV `launch` key once public; the token's facts (`token`, `chain`, `distributor`, `burn`, `decimals`, `from_block`:
  the block the distributor was funded in, so the relay holds the token's whole history) set there when public, or found
  by the relay's docs watcher (token and chain only); the same facts may go in `pipeline/config/var_launch.json` for the
  page's fallback.
- Sub-pages (spec 37, the owner: "as the token matures so will the token data"): from the switch `$VAR` is a group in
  the rail like Omni (`group: true` in NAV), four pages sharing one state (`VAR_STATE`) and one live tier: `Price`
  (`/token/var`, heading `$VAR`: Price and Volume 24h, then `$VAR price`), `Buyback and Burn` (`/token/var/buyback`:
  `Buyback and burn, 24h` at the top, the card and its days), `Genesis Distribution` (`/token/var/genesis`: the
  claimed and still held tiles at the top, then claimed and still held, where, allocation sizes, largest recipients;
  the owner, 4 Dec 2026: the tiles "need to be moved where they belong"), `Holders`
  (`/token/var/holders`: holders, by balance, largest). The wallet field sits on Price and Holders (`wallet`). Before the
  switch the rail shows one `$VAR` link with `Not Live`, and a group page's address draws the before-launch page under
  `$VAR` (`liveOnly`, `groupHome`), becoming its own page at the switch. Moving between the group's pages keeps the
  relay socket (`sameSection` in app.js). Old `card=` links land on the card's new page (its `tab`). Each page has its
  own title, description and preview image (`heading` in build_pages.py and the gate's page check; pages.json `live`:
  Price its price and volume, the others their tiles or headline card). Price repeats no other page's chart (the
  owner: "keep it lean"; the catalog's residency assertion allows a `pointer` card only on the summary page). The thin
  pages wait for a researched design: add nothing to them until it comes.
- The pages filled (spec 42; the owner: "fill in more data for each tab, but i dont want to add useless shit"):
  Price: `Net buy volume, 24h` (market buys less market sells, the taker's side; label the exchanges counted) beside
  Price and Volume 24h (summed over every exchange the relay hears, `Spot, N exchanges`); under `$VAR price` the card
  `Net buy volume` (signed bars, per hour to 7D, per day beyond, the range's total, none at 24H) and `Volume, by
  exchange` (Exchange, Pair, Price, Volume 24h, Share with its bar; ten rows then Show all; the relay's `market`
  figures). Buyback and Burn: the 24h tile's change against the 24 hours before (48 hours of minutes in the treasury
  base) and `Buyback and burn, since launch` (from the first trade; hidden at zero and when it equals the 24h
  figure, `distinctFrom`). Genesis Distribution: `To exchanges and DEXs, 24h` and `Recipients that exited` (under 0.1%
  of the claim still held, own vesting counted as held); still held at the end of each allocation band's row (`tail`);
  a `24h` column on the largest recipients (against the holding the base names for 24 hours before it). Holders:
  `Holders` (the count; the chart prints none) and `100 largest wallets` (code-less addresses, a delegation-only account
  counts, exchanges left out). The wallet field on all four pages. What counts as an exchange: (a) an address the
  exchange publishes itself, `pipeline/config/exchange_addresses.json` (Bybit, KuCoin and MEXC on Ethereum and
  Arbitrum, Hyperliquid's bridge, each with its source; Binance and OKX from their own archives, 5 Dec 2026; Binance's
  superseded 2022 list left out), (b) an address that
  forwarded tokens into one of (a), from that transfer on (Ledger `learnDeposit`, the reader the same; the recipients
  file carries the learned ones and the transfers still pending). A tile with nothing to count is not drawn (`hideZero`).
  Rehearsal: Bitget's real candles beside Bybit's (the stub speaks its protocol); net buy volume from Bybit's own public
  trade archive (`preview/rehearsal.py --trades`, the opening half second left out), fed in a preview beside the relay's
  bars from the recording, since the relay carries no trades yet. Not built: the perpetuals tab and tiles (dropped,
  4 Dec 2026: the token's perpetual has its market page under Omni like any other market), `Supply, by holder`.
- Follow-ups (4 Dec 2026): `Buyback and burn, since launch` is the money from the launch moment on the treasury's own
  clock (now less the market time run since the first trade: a replay's market clock, a still rehearsal's as-of; in
  production the first trade), from the hourly base's own figure (`treasury.since`/`since_launch`, var_treasury.py)
  plus each payment after it, or else from the base's minutes and whole hours (`treasury.hours`; a minute leaving the
  48 hours joins its hour); never above the by-day rows of the same span (tests, var_treasury.check). The reference
  exchange's row of `Volume, by exchange` is the tile's price at every moment (each relay ticker carries every venue).
  The recipients' `24h` is the tokens moved in or out other than the claim. `?start=launch` takes a token-only base at
  the first trade (`rehearsal.py --token-only`, read ahead). The Holders chart has joined and left bars (per hour at
  24H, per day beyond, per hour everywhere while seven days old or less) and the range's joined and left as its
  header; the bars sit in their own band beneath the line on their own scale (`pane`, as the volume under the price);
  flows never carry into a new hour or day; an hourly block takes hour slots.
- Net buy volume reads the relay (relay2): each bar's `net` (forming and closed, a minute counted once:
  `Ledger.netMinute`) moves the chart and the hour and day; the ticker's `net_24h` the tile, with the base's own minutes
  before the relay's first (`net_from`), labelled by the exchanges in `sides` (MEXC reports none). A preview's recording
  reaches the local relay as Bybit's publicTrade (preview/relay_stub.mjs, two prints a minute: the minute's buys and
  sells from the trade archive), so it takes the same path; Bitget streams in the preview with no trades of its own.
- Dormant until launch (4 Dec 2026): until var_live names a token or var_launch.json names the launch, the three pages
  that exist once the token trades are the group home's page file (its title, description, address and image, noindex)
  and in neither sitemap.xml nor the images to draw (build_pages.py; the gate's page-file check knows it). None of the
  $VAR files can hold the build or the gate (build_reports.py block 3c; the gate's warnings).
- The dress rehearsal uses the private sign-in and tab marker described in the relay section. Only the tab in
  rehearsal mode reads the signed session's endpoints. Its header reads `Rehearsal` or `Rehearsal not running`.
  A closed rehearsal socket reconnects on its private address. A public tab reads the public relay.

- The relay's ledger on the page (spec 48, from relay4's steps 1 and 2): the reader takes `lg` whole or merged by part,
  and `Ledger.applyLg` writes only what a card can take from it today (`LG_TAKES`: genesis tokens, claimed, share and
  recipients for `Genesis Distribution claimed`; buyback and burn with its chart's days and the first burn); the page's
  own ledger then writes none of those. The rest waits on the page's own path until the relay carries it exactly: the
  worker opens its ledger with no exchange, pool or vesting lists yet (through the relay every destination is
  elsewhere), holders count only from its first block, and the lists and hourly series are not sent. A preview's local
  relay reads the token from the distributor's funding (`preview/rehearsal.py --history`, the stub's `--history`, the
  launch facts' `from_block`), as the real launch will.
- What a frame changed, and nothing else (5 Dec 2026, audit E01, E04, B16): the reader hands the page each state field
  with what its frame changed (`setState(f, v, delta)`: a part frame's `parts`, a tail's first index `at`), and the
  page applies those alone: `applyLg(lg, parts)` and `applyLgl(lgl, parts)` write only the parts sent, so a frame that
  moves only the ledger's time redraws no card and steps the header's time (before, 14 cards were redrawn on every such
  frame); `applyLgs(lgs, from)` writes the hours from `from` through an index of the hours and recomputes only the days
  that hold them (a tail frame on a 365-day series: 99.9 ms before, 0.02 ms after, median on the owner's Mac). A page
  with no hourly block (a launch drawn from nothing, the hourly fallback) takes its hours and days from the first
  well-formed series it is sent, the relay's or the hourly file's (before, it kept none, so the claims and holders
  charts stayed empty in a new browser); a day added from the hours takes its burns where the ledger's list covers it.
  Tests: `tests/var-relay.test.mjs`.
- The page on relay5's wire (5 Dec 2026, the audit's second round; the relay builder's list "For the page builder" in
  "The relay" is the contract). Every rule below applies only where relay5 sends its field: a relay4 snapshot and a
  relay4-era `var_live.json` draw exactly as before (`tests/relay4-compat.test.mjs` compares the documents the engine
  builds from a real relay4 snapshot and from the hourly file written from it with the ones the round-1 code built,
  `tests/fixtures/relay4_page.json`). Tests: `tests/var-relay5.test.mjs`.
  - The first trade (B06, entry 9): once the relay has sent `first` (null included) no candle decides it; the switch,
    `market.first_trade`, the `First trade` marker and `market.launch_price` come from `first` (null: no trade yet, the
    before-launch page stays; a launch price null until its five minutes closed is unknown, never a candle's). The
    minutes seen before `first` names the trade are held and drawn from its own minute on. The hourly file keeps
    `first` (`fallback_from_state`) and the page reading it takes the first trade from it (a relay4-era file: the launch
    time, as before). A minute redraws the net buy card too (it draws the price card's bars).
  - A reset (B08, entry 6): a snapshot, or the copy read on reconnecting, of a new epoch (relay.js `renew`, once per
    epoch) replaces everything the tab holds: a fresh seed from the launch facts (the treasury's base and its running
    figures carry on: the relay does not reset its reader), the before-launch page until the new epoch names its first
    trade, the minutes taken from the new epoch's first. A ledger part sent as null (`lg`, `lgl`, `lgs`) clears what
    the relay's ledger gave (never a base file's figures). The hourly file never replaces newer figures: its ledger
    parts only where the tab holds none newer (`newerLg`: the block, then the time), its ticker and exchanges only where
    none later came from the relay, and the header reads As of the newest figures shown.
  - The headers (B08, entries 5 and 11): on Genesis Distribution and Holders (while each shows its own cards) `Live` only
    while `lg.status` is "live" and the socket is up, else `As of` `lg.ts`; on Buyback and Burn the header is dated by
    the treasury's own clock (`heads.treasury.ts`) and reads `As of` it once `src.treasury.up` is false or the clock is
    more than 40 s old (two of the relay's polls; before any head, `As of` the treasury base's time). It is drawn again
    the moment the clock would go stale.
  - Latest claims (B17, entry 10) are `lgl.claims` once the relay sends it (null: the list is not drawn); the page's
    own rule over the distributor's transfers is dropped then. Each day's burns (B20, entry 3) are `lg.burn.days`
    (`burnByDay`: a day before `from` unknown, a 0 inside 0), never summed from the latest 100 burns; the `First burn`
    marker still needs the list to hold every burn. Null is drawn as nothing (B21, entries 1, 2, 3, 7): `tk.net_24h`
    null leaves Net buy volume, 24h out (no page-made sum); the token's address alone no longer seeds a burn of 0 and
    0.0% of supply (`launch.js named`): that day-one look comes once `lg.burn` says so; a burn figure whose share of
    supply is unknown is printed without the label `{n} of supply` rather than with an empty number.
  - Round 5 (entries 17 to 23): `lg.status` "replaying" reads as "behind" (`As of` `lg.ts`, the figures unmoved until
    they jump); `lgs` and the holders' launch figures null while claims are unknown, and `lg.burn` null, draw nothing;
    a claim or burn row with `tx` null is listed without its link; the wallet lookup's 404 for the zero, burn and
    unreached addresses is any 404; the page's `STATE` (relay.js, exported) is held equal to `relay/reader.js`'s
    `FIELDS` and the hub's `STATE`. Tests: `tests/var-relay5.test.mjs`, `tests/wallet.test.mjs`.
  - The wallet lookup's 503 (entry 8) is its 429: what the panel shows stays and it asks again after the `Retry-After`.
    No new words (the owner decides them): a panel opening on a 503 shows the address, busy, as on a 429; a 404 shows
    the address and nothing else, as today.
- When the relay's ledger is stopped or off (spec 48; notes for when its wire shape is in, nothing built): it says so
  with the figures' time. The pages it feeds (Genesis Distribution, Holders, and the token figures elsewhere) then read
  as they do when the relay cannot be reached: the header's `Live` and its dot give way to `As of` and the figures'
  time; every figure stays as it was at that time (never blanked, never zero, never an estimate), nothing fades or
  pulses, `Latest claims` takes no rows, and the wallet panel's row says the same `As of`. Price and Buyback and Burn
  stay `Live` while their venues and the treasury still stream: the header follows the sources of the page it is on.
  No new words on any face. While the socket is down the page reads the hourly fallback `var_live.json`, `As of` its
  time. When the ledger runs again the page is `Live` and the figures move to now once (one fade).
- `Supply, by holder` (spec 42 item 13) is not built, by decision (4 Dec 2026): it ships only if every segment can be
  named without a rule change, which for $VAR no one can know before its docs or its mint show the addresses. The
  edgeX evaluation for whoever picks it up: edgeX's tokenomics page gives every allocation's address, and on 14 Apr
  2026 each held its documented share (Future Reserve 30%, Team & Investors 25%, Foundation 5%, Ecosystem & Community
  5%, Liquidity 3.25% of its 5%; LP Lock Contract 0%, edgeX Spot Contract 2.04%); Genesis unclaimed 6.96%, Wallets
  4.84%, Exchanges 1.45%, DEX pools 0.02%, burned 1.11%; `Other contracts` 15.31%, of which 14.08% in 27 OpenZeppelin
  VestingWallets each owned by one of the largest Genesis recipients and unlocking 31 Mar 2027 (the page's 12-month
  lock for liquidity partners), 0.85% in two Safe proxies and 0.37% in 14 other contracts. Two rule changes would name
  all but 0.37%: a segment for vesting wallets read from the chain's own schedule (as Genesis Distribution's `Locked
  in vesting` already is), and Safe smart wallets counted as wallets. No label on Buyback and Burn
  begins with "For" (the tiles, `Buyback and burn today`, the chart's `Buyback and burn`; the unspent series `Spent`).
- Wallet lookup (`site/js/wallet.js`): a `Wallet` field in the title row of the live page (a row of its own on a phone)
  and a row of the recipients table open the side panel (`aside.ins.ins-wallet`, the chart panel's parts) for one
  address: rank, Received and Held (with their value at the latest price), its bar of where its tokens are, its
  transfers (50 kept a wallet, ten shown, Show all), a share card (1200 x 675; the share sheet on a phone). It reads one
  file of the lookup folder, by the address's first two hex characters. Typing never writes the address into the page's
  address; Copy link makes `?wallet=`. Preview: `preview/rehearsal.py --wallets <dir>`; on launch the indexer writes
  `data/var_wallets/` (not built).
- Replay (preview only): `preview/rehearsal.py --as-of <start> --replay-until <end>` records a launch: per market minute
  the venue's candle and rolling 24 hours, and every token transfer with its block's own time and where it went from
  the sender's side, plus the holders block every ten market minutes. `build_sites.py --replay --recipients --wallets`
  serves it with `<meta name="vm-replay">`, `<meta name="vm-recipients">` and `<meta name="vm-wallets">`, which data.js
  honours only beside the var_live switch and under `preview/`; `--start <name>` places a second start under
  `preview/<name>/`, read with `?start=<name>`. It plays a market minute a second, each transfer at its own second,
  through varlive.js's own calls.
- The rehearsal: `preview/rehearsal.py [--as-of <UTC>]` reads edgeX's EDGE launch from Ethereum, Bybit's spot candles
  (the most spot volume on day one), CoinGecko, Hyperliquid's and Aster's APIs into `preview/var-rehearsal.json`
  (14 Apr 2026) and `preview/var-rehearsal-day1.json` (31 Mar 2026 18:30 UTC, six hours after Bybit's first trade);
  `preview/build_sites.py --into <copy> --file <rehearsal>` serves one in place of `data/var_live.json` through
  `<meta name="vm-preview">` in every page file. The header's as-of line then reads `Rehearsal on EDGE, not $VAR`.
  `tests/test_rehearsal_not_shipped.py` keeps all of it out of `site/`.

## Treasury reader cadence (7 Dec 2026)

The public relay checks Arbitrum for Protocol Treasury transfers every five seconds, including before token launch while no exchange sockets are active. The Buyback and Burn freshness threshold remains 40 seconds. A checked block can contain no transfers.
A failed pre-launch Treasury read gets the existing six-second allowance for a slow second source. A healthy reader checks every five seconds.

The Rewards section sits between Token and Research. Its Rewards link keeps the existing address. Points remain visible before the confirmed first trade. After launch, the page shows referral rewards and loss refunds and links to the historical points CSV.

Genesis Distribution uses confirmed transfers to the original recipient wallet. The five tiles, destination breakdown, recipient list, and holding chart share the verified ledger. The destination breakdown is cumulative. The holding chart separates waves only when a verified boundary is supplied. Trading retention is a separate **hourly** aggregate joined to dated Omni trades. The daily line and the trailing seven-day headline measure different periods. An unknown or changed distribution history withholds the trading result. Public token pages require the existing launch authorization.


## Changes on 8 Dec 2026

- Four existing cards have additional views. Market Share uses seven complete UTC days of volume from Omni,
  Hyperliquid, Aster and Lighter. A missing venue leaves a gap. The four-venue series is rebuilt from
  `share_levels.json` in the ordinary market build.
- The Four-venue share view on **Volume against CEXs, 7-day average** divides Omni volume by the combined
  seven-day volume of Omni, Binance, OKX and Bybit. On **Open interest against perp DEXs** it divides Omni
  closing open interest by the combined closing open interest of Omni, Hyperliquid, Aster and Lighter. Both read
  the matching daily levels in `share_levels.json` and require an observation from every member.
- A successful CoinGecko daily response can arrive before it includes the latest midnight observation.
  The existing publish retries each incomplete price or volume feed after at least an hour. A feed with the
  required observation stays on the daily refresh.
- Deposits groups gross user deposits and withdrawals by month of first funding. The page range controls the
  default view. Selecting an activity month uses that month independently. Pool concentration uses day-end balances
  for the largest 10, 100 and 1,000 settlement pools. Referral reward recipients count distinct pool owners for
  each day, complete UTC week or complete month. Weeks run Monday through Sunday and appear in the selected
  range by their Sunday close. Each pool owner is counted once per period, even when several pools receive
  payouts. The owner’s first recorded referral payout determines whether they are new to that period.
- These chain views advance together after a verified UTC close in the existing on-chain increment. The gate
  reconciles gross flows, collateral and referral payouts with Accounts and Rewards, including month-end observations.

## Weekly trader retention and first-trade cohorts (11 Dec 2026)

Accounts and Overview use the same Monday–Sunday series of distinct wallet owners returning from the previous
week. The weekly line follows the page date range. Both heatmap measures always include every observed first-trade month.
The first-trade heatmap groups wallet owners by the month of their first observed trading spread. W1 is days
1–7 after that observation. Only wallets that have completed the entire age week enter the cell. A wallet with
more than one settlement pool counts once. The complete-day index updates the counts and dated spread amounts;
each publish prices those amounts from the applicable Treasury shares. From 24 Jan to 20 Feb the seven affected
cells use the 10% test share announced on 23 Jan with continuity assumed. New days beyond the latest report use its
share provisionally. The public package carries only the three aggregated display files; the per-day inputs and
restart checkpoint stay private.

The initial 10 Dec checkpoint is pinned by digest in `pipeline/onchain/first_trade.py`. A publish checkout or
standby without the seed fetches the fixed asset from the private archive release `first-trade-bootstrap-2026-12-10`,
verifies it, and the publishing job saves it with the private seeds. Subsequent advances use the existing daily
index and scheduled publish. The gate compares all three outputs with the account close, private inputs and current
reports on every build.

## Changes on 13 Dec 2026

- Execution's funding comparison marks off-scale rates with outward triangles, stacked by venue at each end
  of a row. The tooltip and table retain the original rates. On phones, tapping a triangle must show the row's
  figures even where the market name's touch target would otherwise catch the tap.

- Execution fees are verified against the Hyperliquid instrument on each counted quote. A missing fee can use
  another reading of that instrument only. When a counted instrument has no verified fee, the book cost remains
  available and its all-in cost is withheld. The independent gate checks the same rule against the saved quotes.
- The shared-market volume and open-interest ratios are checked against the unrounded source amounts. Rounding
  the displayed dollars to cents must not change whether an otherwise correct ratio passes.
- For CEX open interest, Market Share uses the observation covering the most exchanges each UTC day. Ties
  prefer the close, then the latest paired intraday observation. The inspector shows the intraday source times.
  A day with no usable observation remains empty.

## Changes on 14 Dec 2026

- Execution's annualised funding heatmap reads Latest by ticker from the current build's markets_latest.json.
  The hourly timestamp must match meta.data_as_of. Missing rates show a dash. Historical cells use the daily
  closes from funding_map.json, averaged by week on ranges over 90 days.

## Changes on 15 Dec 2026

- Execution resets venue marker offsets on every redraw. Only overlapping dots separate vertically.
- Accounts shows weekly retention, first-trade cohorts, then retention by size. The starting week fixes
  the wallets. Group by closing settlement balances or the preceding 28 days of implied gross revenue
  including the starting week. The weekly comparison can split off $100K when both groups have at least
  five returning wallets. The longer payer heatmaps keep the $10K and above group together.
- Private archive bootstrap size-bootstrap-2026-12-14 contains size-seed.bin.gz, pinned by SHA-256.
  From 15 December, the completed UTC ledger appends wallet pulls and Sunday balances to the private
  checkpoint and size-tail.json. Neither file belongs in the public site. Reconcile the daily Treasury
  amounts and weekly trader counts before publishing size-cohorts.json. Withhold revenue for groups with
  one to four contributors and a companion group, including any corresponding weekly split.

## Changes on 16 Dec 2026

- Retention follows Market Share under Omni. The weekly retention line, first-trade heatmap and
  size comparison moved from Accounts. Preserve their card IDs for shared links and the Overview copy.
  The Accounts top-payers chart follows the range through its last closed calendar month without a
  six-month minimum. A range shorter than a month still has one observation.
- Build the weekly activity and payer trends, first-trade days and size reports together from the
  verified private size seed and daily tail. No added collection. The first full week in which every day
  has 28 prior days of coverage ends 1 Mar 2026. Count a returning wallet as reactivated after 28 full
  inactive UTC days. A follow-up percentage needs a complete following week.
- The weekly payer chart shows all six exact headcounts, including zero and one to four (owner decision).
  The first-trade frequency heatmap still requires five additional returning wallets for a new
  trading-days observation. The gate rebuilds the reports and checks public fields against the private source.
- The owner approved full size comparisons, including groups with one to four wallets and amounts
  that imply one wallet's revenue. Use exact collateral and payer bands for all dates. Never publish
  addresses, wallet indices, individual transfers or private input files. A zero starting count has no
  retention rate. A positive starting count with no returns has zero trader retention.
- Retention now has six cards. rt.compare shows the weekly comparison. rt.trend switches between
  weekly trends (regrouped at each prior Sunday) and a fixed starting group through later Sundays.
  Old ac.size_cohorts links keep their selection. Chart dates mark follow-up weeks, not the baseline.
  Run node qa/trader-retention-refresh.mjs against the local rehearsal site to exercise the automatic
  refresh on all six cards, both trend views and the Overview copy across a simulated weekly close.

- All six Retention cards open the existing inspector. Weekly points follow the visible series. For
  comparison rows and heatmap cells, `detail` selects a tier or age week within the card's public file.
  Never treat a missing observation as zero. Compare first-trade cohorts at the same age and use the
  eligible count for that age. The five-minute refresh also updates the selected panel. The trend card
  is titled Trader and implied revenue retention. Chart legends sit at bottom centre.
- Operating Results compares consecutive reports and equal report counts for the selected range.
  Margins change in percentage points, revenue per dollar in basis points. For a zero or negative
  comparison base show the change in dollars. Withhold a ratio when its periods do not match.

## Changes on 17 Dec 2026

- Arc uses the dark Midnight background and Satin palette. The header cycles over 24 seconds while visible
  and stays static with reduced motion or a missing animation frame. Keep freshness warnings visible.
- Overview joins the four summary tiles visually. Each retains its own history, link and information.
- Chart axes use Geist and tooltip values use Geist Mono. Standard full-width, single-line plots use 300px
  on desktop. Preserve the phone height, multi-series plots and the smaller layouts.

## Changes on 18 Dec 2026

- The date inspector opens on Breakdown. The second view uses the selected chart, period and filters.
  Links with `analysis=1` open that view directly. Keep missing comparisons unavailable and show the
  coverage period in the method. The additional files load on demand. No valuation models were added.
- Each publish builds six `participation-*.json` histories from daily markets and matched quotes.
  The gate rebuilds each scope and checks listing volumes for the first 7 and 30 complete days.
- The weekly cohort calculation produces `payer-migration.json` from the same private records.
  Only aggregate counts leave the archive, including small groups. The public file check reconciles
  counts against the weekly tiers and activity totals. The gate repeats the private calculation.
  Withhold cohort revenue when its reporting dates disagree with the corresponding trader counts.
- At 1001–1100px, multi-column chart headers can wrap their controls. The sidebar stays at 264px.

## Changes on 20 Dec 2026

- The GitHub jobs retry an early connection failure while cloning the private archive up to twice. Each retry
  starts in a fresh private directory within a 30-second window and rechecks the private repository. A running
  transfer can finish after that window. Authentication, access, certificate and identity failures stop the job.
  Capture, seed processing and writes run only after a successful checkout and are never retried by this logic.
- Overview and All Markets retain the UTC counter as trading volume. If the normal 1% check rejects a split,
  `market_close` can supply the three observed market sums from a complete midnight snapshot. These must match
  Omni's own trailing 24h figure to the cent and fall below the UTC total. Only the difference stays grey.
  The original split remains null. Incomplete or conflicting evidence keeps the total without attributing it.
- The watch no longer alerts on one late build. Its stale, unreadable, relay and recovery checks remain separate.

## Checks before a push

    /usr/bin/python3 -m unittest discover -s tests -p "test_*.py"
    node --test tests/*.test.mjs

To rehearse a build against real data without touching anything live: clone the `data` branch to a scratch folder,
`. ci/env.sh <clone>`, set `VM_SITE_DATA` to a scratch folder, run `pipeline/build.py --offline`, then
`ci/live.py fetch --out <prev>` and `qa/gate.py --previous <prev> --render`. A previous deployment that cannot be read,
or whose `meta.json` is not a v2 build's, fails the history check; only a first deployment at the deploy target passes,
said by a person: `--first-deploy` (Publish's `first_deploy` input, or `ci/standby.py rehearse --deploy --first-deploy`).

Push between minutes 06 and 22 or 36 and 52 of the hour, so the publish does not meet a reading being saved. Then
watch the run to the end and read `https://varmonitor.xyz/data/meta.json`: a pass in rehearsal is not a pass on the
runner.

## Working together

Two coding agents work on this repository from separate folders. Pull `main` before starting; a clone that still
shows `public/` as the site is on the first version and must be updated first. Keep commits small and say in the
message what changed and why. If a deploy is held, read the first failing lines of the build step in the gate
issue: a long list of missing files is usually one early failure.
