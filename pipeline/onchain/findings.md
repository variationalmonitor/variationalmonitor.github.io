# On-chain index — findings

Established 22 Nov 2026 by sampling transactions and reconciling the ledger against Multicall balances. Selectors match the verified Oracle source on Sourcify. Evidence hashes are abbreviated (first and last characters). Labels marked *inferred* are flow patterns, not on-chain tags.

## Addresses (Arbitrum One)

| Role | Address |
|---|---|
| Native USDC | `0xaf88d065e77c8cc2239327c5edb3a432268e5831` |
| Settlement Pool Factory (deployed block 300,692,000, 30 Jan 2025; the only factory) | `0x0f820b9afc270d658a9fd7d16b1bdc45b70f074c` |
| Pool implementation | `0x8db6c8b7a085c3839e93eb8dad45b93fb1ef5836` |
| Oracle (entry point for every flow) | `0x84be56470d45b7f6629a66a219a38681f6ba6172` |
| Core OLP Vault | `0x74bbbb0e7f0bad6938509dd4b556a39a4db1f2cd` |
| Protocol Treasury | `0x5e91b40467fb8902c46a7b6cb90482363188d645` |
| Settlement router (OLP → many pools, from 7 Nov 2025; unverified contract) | `0x6df2af891379af92bfdc0a97e9feb12e53a047ba` |
| Onboarding router (create pool and first deposit, from 6 Nov 2026; unverified contract) | `0x41d676e5c1a49bef69da0f17cb672c10184a3311` |
| Referral reward pool (*inferred*) | `0x6c3d445b40a01ce4af942bd0a0a05ca33ee7e7b2` |
| Loss refund pool, legacy fee wallet (*inferred*) | `0xc47756133753280c37b227c24782984e021c4544` |
| Factory owner, oracle admin | `0x8e4d1ad423e4f37600cda314fd3d99629ceaeabf` |

Eighteen addresses hold `PROVIDER_ROLE`; the full list is in `common.py`.

## How each flow appears

| Flow | Shape | Evidence |
|---|---|---|
| Pool creation | Provider → `Oracle.createPool` → `PoolCreated`. Creator is always the vault, one user per pool, no USDC moves. | `0x672c8f83…1d734` |
| Creation with first deposit (from 6 Nov 2026) | User → onboarding router via the factory "fee" leg, then router → pool with `Deposited(payer = router)`. `feeAmount` is the deposit, not a fee. | `0xfe2b44e6…6d3c` |
| User deposit | `Oracle.depositUSDC` → `transferFrom(user, pool)` + `Deposited(payer = user)`. | `0x1276e325…f76b` |
| User withdrawal | `Oracle.withdrawUSDC` → pool → user + `Withdrawn`, net of $0.10. | `0x7345ba46…4841` |
| OLP → pool | Direct vault transfer (to Nov 2025); `Oracle.atomicDeposit` + `DepositedAtomic`; from 7 Nov 2025 the settlement router, each leg `Deposited(payer = router)`. | `0x89e6e12b…f512`, `0x4d30cd90…3969`, `0xf88243c6…b0c8` |
| Pool → OLP | `Oracle.processTreasuryManagementWithdrawals` → `withdrawUSDCNoEvent`: bare transfer pool → vault. | `0x9e7b14bc…3a81` |
| Fees | `Oracle.collectFees` → `withdrawFees`: pool → the calling provider. The treasury has pulled its share itself since 23 Jan 2026, first at block 424,228,170 (about 02:00 UTC), about 180,000 transfers a day. | `0xbebd6445…1bb6` |
| Treasury pull timing | Batches of up to 100 pulls, about once a minute, back to back while the queue is long. 23 Jan to 25 Nov 2026: 7 gaps between batches over 10 minutes (longest 17), none over 30, none across midnight over 4. A pool almost never has two pulls in one batch (17 of 227,104 on 25 Nov): one pull per trade (*inferred*). | ledger, 307 days |
| Transfer fee sweeps | The $0.10 fee on each user deposit and withdrawal stays in the pool and is swept later as a pull of its own, exactly k × $0.10 when k fees are due, first in first out, median 12 hours after the deposit or withdrawal (p99 7 days). To the Protocol Treasury from March 2026; before, to the legacy fee wallet, and in December 2025 partly to provider `0xe32f…dd72`. 1 Oct to 25 Nov 2026: 176,714 fees charged, 173,613 swept by then. | ledger |
| Payouts into pools | `Oracle.transferFromOLPToPool`: wallet → Oracle → recipient's pool (referral rewards, loss refunds). | `0xb680b71e…ed98`, `0xe3e0cf9e…820f` |
| Stray transfers | Plain ERC-20 transfer from an outside wallet to a pool, no event; found only by reconciliation (`repair`). | 411 transfers, $51.87, to 30 Nov 2025 |

Inferred from amounts: paired fee pulls from one pool are exactly 4 : 1, treasury to referral pool (20% and 5% of the spread). Until 24 Mar 2026 the treasury's pulls were about twice the referral pool's and the legacy fee wallet, then the loss refund pool, took about as much as the treasury; from 25 Mar the treasury took both shares (Variational post 293; reported treasury share 10% for the periods ending 6 and 20 Mar 2026, 20% from 17 Apr). The referral pool's cumulative payouts track Variational's disclosed referral rewards on 17 reports (worst gap $121). The loss refund wallet paid $4,599,076.20 in 171,370 payouts, 5 Sep 2025 to 24 Mar 2026.

An account paid a spread on a day when the treasury pulled from its pool that day other than a transfer fee sweep (`aggregate.py`, step 5b). On 25 Nov 2026: 17,728 pools had any USDC movement, 13,054 a treasury pull, 12,629 a spread pull. Before 23 Jan 2026 fees went to the legacy fee wallet and the referral pool in other proportions, and the treasury share is not reported before 21 Feb 2026: no per-account spread is read before the treasury's pulls.

## First-trade cohorts

The first reliable complete UTC day for spread collections is 24 Jan 2026. A wallet enters its first observed
spread-paying month once even if it owns several pools. A wallet is eligible for an age week once all seven days
have closed. Age week 1 starts the day after its first spread payment. Weekly trader retention compares distinct
wallets in consecutive complete Monday–Sunday weeks.

The on-chain checkpoint keeps wallet membership by the creation-order index of each owner's first pool. Its
factory registry prefix is verified before replay. The archived aggregates contain only cohort counts and
Treasury spread micro-USDC by collection date, cohort month, and completed age week. The reports builder applies
the share in force on each collection day. It uses the 10% directly stated in the 23 Jan testing announcement as
a continuity estimate through 20 Feb, corroborated by paired Treasury and loss-refund legs. The one-time verified
10 Dec checkpoint is a pinned private seed. The normal daily increment writes later checkpoints and aggregates.

## Genesis Distribution trading retention

When the public launch is armed, the relay serves verified claim payouts only to the OIDC-authenticated publish job. The on-chain
publish step joins each recipient to the factory's recorded settlement-pool owner and uses the same spread
classification as `accounts_paid`. The index first verifies account-level spreads on 23 Jan 2026. Positions in
the same chain are ordered by block and log index. Across chains, only strictly different block-clock seconds
establish a before or after relationship. A pool's spread collection is the observed event; its trade execution
timestamp is unavailable.

The first point is the first confirmed payout. Each subsequent 06:00 UTC point counts distinct prior spread-paying
recipients paid as of the cutoff and the subset with a spread collection after their own first payout and in the
preceding seven days. A later payout never resets an address's window. The hourly publish step can seal the cutoff
once the token ledger covers it and the Arbitrum index has finalized past it. Gaps preserve the original cutoff of
the prior valid result while the public token and payout identity are still authorized. Owner-level checkpoints
are encrypted in the Actions cache. The data branch and its mirror hold counts and the underlying public pool
index. If the cache is evicted, the existing publish job replays from the pre-payout spread checkpoint in bounded
ranges. The Mac standby can rebuild the last verified artifact from the data branch while authorization remains
current.

## Not separable (kept out of published series)

- OLP margin posting versus realised PnL and funding: only gross vault ↔ pool flows exist.
- The $0.10 transfer fee: swept later with other fees.
- OLP's hedging wallet: not identified.

## Validation

- Ledger against Multicall balances: all 211,826 pools exact over a recent 700,000-block window; full history to 30 Nov 2025 exact after `repair`. A second provider agreed on nine range checks.
- Private cross-check against the rival dashboard: treasury balance equal to the cent on 96 of 96 days; pools created equal on 454 of 454 days; daily active accounts equal on 447 of 454 days. Their "net flow" is pool balance change, not deposits minus withdrawals; their "live" pools are balances of at least $1.

## RPC providers (measured 22 Nov 2026)

- `arb1.arbitrum.io`: 10,000 logs per call; 30,000 blocks for topic-only queries; HTTP 429 from about four concurrent requests; no archive state.
- Tenderly gateway: 20,000 logs per call, but 1 GB of responses per day per IP.
- `nodes.sequence.app`: about 10,000 blocks or logs per call; serves archive state.
- Not usable: thirdweb, publicnode (no archive), drpc, 1rpc, blast, Alchemy public.

## Running it

- Full local run (index to head, fold, reconcile, repair, save state): `/usr/bin/python3 pipeline/onchain/run.py local`
- Progress: `/usr/bin/python3 pipeline/onchain/indexer.py status`
- CI increment from a state directory (`registry.bin.gz`, `agg_state.json.gz`, `anchors.json`; about 12 MB at 212,000 pools; one day of blocks took 97 seconds): `/usr/bin/python3 pipeline/onchain/run.py ci --state-dir <dir>`
- Seed for CI, the state at the full store's last complete day in the current state version (the store is only read): `/usr/bin/python3 pipeline/onchain/run.py seed --out <scratch>`. `ci/onchain.py increment` starts from it when its own state is an older version, with that state's registry and anchors, and reads every block after the seed's day again.
- Site files: `/usr/bin/python3 pipeline/build_chain.py`, then `--check`. `--with-settlement` adds gross vault ↔ pool flows; publish them only as "USDC moved between the Core OLP Vault and settlement pools, gross, including margin, realised PnL and funding".
