"""Rolling seven-day execution quote aggregates for the market detail inspector.

The execution builder passes the current market table, its comparison document and the
same samples already read by compare.read (including its wider-publish switch). Full
Omni snapshots supply quotes even when no peer was sampled. No external requests, raw
book prices or per-slot observations enter the four public documents.
"""
from datetime import datetime, timedelta, timezone
import gzip
import json
import math
import os
from pathlib import Path
import re
from statistics import median

if __package__ == 'pipeline.reports':
    from .. import compare
else:
    import compare
from market.common import MAX_SPREAD_BPS, spread_bps
from .util import write_json

SLOTS = 336
DAY_SLOTS = 48
SIZES = ('1k', '100k', '1m')
VENUES = ('omni', 'hl', 'lighter')
PEERS = VENUES[1:]
FLOOR = 8
MAX_COST = 20000
MAX_RATE = 50
FOLDERS = ('ex-depth', 'ex-depth-net')
TICKER = re.compile(r'[A-Za-z0-9_.-]+-(?:PERP|SWAP)')
UTC_STAMP = re.compile(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z')


def utc(value):
    if not isinstance(value, str) or not UTC_STAMP.fullmatch(value):
        return None
    # Omni also emits nanoseconds. Match datetime's microsecond precision on
    # the Mac standby, where Python 3.9 rejects nine fractional digits.
    seconds, dot, fraction = value[:-1].partition('.')
    stamp = seconds + ('.' + fraction[:6].ljust(6, '0') if dot else '')
    try:
        return datetime.fromisoformat(stamp + '+00:00')
    except ValueError:
        return None


def iso(value):
    return value.strftime('%Y-%m-%dT%H:%M:%SZ')


def stamp(value):
    return value.strftime('%Y%m%dT%H%MZ')


def capture_minute(value):
    """The market clock is the actual UTC response minute, including late ticks."""
    at = utc(value)
    return at if at and not at.second and iso(at) == value else None


def slot_start(at):
    return at.replace(minute=at.minute // 30 * 30)


def number(value):
    if type(value) not in (int, float):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def fresh(at, boundary, regular=False):
    when = utc(at)
    return when is not None and -90 <= (when - boundary).total_seconds() <= (0 if regular else 120)


def valid_omni(value):
    return number(value) and 0 < value <= round(MAX_SPREAD_BPS, 4)


def raw_omni(quote, size, boundary):
    if not isinstance(quote, dict) or not fresh(quote.get('updated_at'), boundary, regular=True):
        return False, None
    pair = quote.get('size_' + size)
    if not isinstance(pair, dict) or any(type(pair.get(k)) not in (str, int, float) for k in ('bid', 'ask')):
        return True, None
    try:
        cost = spread_bps(pair)
    except (TypeError, ValueError, OverflowError):
        cost = None
    return True, cost if valid_omni(cost) else None


def captured_omni(line, ticker, boundary):
    if line.get('omni') != ticker or not fresh(line.get('omni_at'), boundary):
        return False, None
    value = line.get('omni_bps')
    return True, value if line.get('omni_status') == 'ok' and valid_omni(value) else None


def identity(config):
    """Qualify the same reviewed, non-proxy contracts as the execution snapshot."""
    pairs = {m['omni']: m for m in compare.reviewed(config)}
    hl_pairs = {m['omni']: m for m in compare._pairs(
        os.path.join(os.path.dirname(compare.PAIRS), 'hl_pairs.json'), 'pairs', [])}
    lt_pairs = compare._pairs(compare.LIGHTER_PAIRS, 'pairs', {})

    def accepts(ticker, group, venue, symbol):
        if not isinstance(symbol, str) or not symbol:
            return False
        pair = pairs.get(ticker)
        if pair:
            spec = pair if venue == 'hl' else pair.get('lighter') or {}
            return (spec.get('underlying', {}).get('match') != 'proxy' and
                    symbol == spec.get('hl' if venue == 'hl' else 'symbol'))
        if group == 'tradfi_perp':
            if venue == 'hl':
                spec = hl_pairs.get(ticker, {})
                return spec.get('match') != 'proxy' and symbol in spec.get('hl', ())
            spec = lt_pairs.get(ticker, {})
            return spec.get('match') != 'proxy' and symbol == spec.get('symbol')
        if venue == 'hl' and symbol.startswith('k') and symbol[1:2].isupper():
            symbol = '1000' + symbol[1:]
        return group == 'crypto' and ticker == symbol + '-PERP'
    return accepts


def peer_quote(line, ticker, group, venue, boundary, verified, rates):
    """Observed flag, valid book quote, then its verified all-in cost (if known)."""
    symbol = line.get(venue)
    if (line.get('omni') != ticker or not verified(ticker, group, venue, symbol) or
            not fresh(line.get(venue + '_at'), boundary)):
        return False, None, None
    book, fee = line.get(compare.BOOK[venue]), line.get(compare.FEE[venue])
    rounding = line.get('hl_round_bps') if venue == 'hl' else 0
    if (line.get(venue + '_status') != 'ok' or not number(book) or not 0 < book <= MAX_COST or
            not number(rounding) or not 0 <= rounding <= MAX_COST):
        return True, None, None
    if (not number(fee) or fee not in rates(venue, symbol) or fee < 0 or
            book + 2 * fee > MAX_COST):
        return True, book, None
    return True, book, book + 2 * fee


def same_read(line, venue, omni_cost):
    if omni_cost is None or line.get(compare.FLAG[venue]) is not True:
        return False
    a, b = utc(line.get('omni_at')), utc(line.get(venue + '_at'))
    return a is not None and b is not None and abs((a - b).total_seconds()) <= compare.WINDOW_S


def r6(value):
    return None if value is None else round(value + 0.0, 6)


def quantiles(values):
    if len(values) < FLOOR:
        return None, None
    ordered = sorted(values)
    return r6(median(ordered)), r6(ordered[math.ceil(.95 * len(ordered)) - 1])


def measure(col, indices, mode):
    values = [cost for i, cost in col['values'][mode].items() if i in indices]
    n = len(values)
    quoted = len(col['quoted'] & indices)
    med, p95 = quantiles(values)
    return dict(n=n, observed_n=len(col['observed'] & indices), quoted_n=quoted,
                median=med, p95=p95, available_pct=r6(100*n/len(indices)),
                quoted_pct=r6(100*quoted/len(indices)))


def matched_measure(col, indices, mode):
    pairs = [pair for i, pair in col[mode].items() if i in indices]
    om_med, om_p95 = quantiles([pair[0] for pair in pairs])
    peer_med, peer_p95 = quantiles([pair[1] for pair in pairs])
    return dict(n=len(pairs), omni_median=om_med, peer_median=peer_med,
                omni_p95=om_p95, peer_p95=peer_p95)


def carry_for(market, group, record, boundary, verified):
    def legs(rate_long, rate_short, divisor, at):
        def daily(rate):
            return r6(rate * 10000 / divisor) if number(rate) and abs(rate) <= MAX_RATE else None
        long, short = daily(rate_long), daily(rate_short)
        return dict(at=at if long is not None or short is not None else None, long=long, short=short)

    if group == 'swap':
        a, b = market.get('fin_long_ann'), market.get('fin_short_ann')
        # Positive short financing is received, so invert it for payment-positive carry.
        out = {'omni': legs(a, -b if number(b) else None, 360, iso(boundary))}
    else:
        a = market.get('funding_ann')
        out = {'omni': legs(a, -a if number(a) else None, 365, iso(boundary))}
    for venue in PEERS:
        rate, at = record.get(venue + '_funding'), record.get(venue + '_at')
        if not (verified(market['ticker'], group, venue, record.get(venue)) and fresh(at, boundary)):
            rate = None
        out[venue] = legs(rate, -rate if number(rate) else None, 365, at)
    return out


def new_column():
    return {'observed': set(), 'quoted': set(), 'values': [{}, {}]}


def new_cell():
    return {'venues': {v: new_column() for v in VENUES}, 'matched': {v: [{}, {}] for v in PEERS}}


def snapshot_folders(store):
    """The same ordered capture directories used by the market builder on publish."""
    configured = [Path(p) for p in os.environ.get('VM_SNAPSHOTS', '').split(os.pathsep) if p]
    return configured or [Path(store) / 'snapshots_seed', Path(store) / 'snapshots']


def raw_at(folders, time):
    path = next((folder / (stamp(time) + '.json.gz') for folder in folders
                 if (folder / (stamp(time) + '.json.gz')).is_file()), None)
    if path is None:
        return None
    with gzip.open(path, 'rt', encoding='utf-8') as f:
        return {r['ticker']: r for r in json.load(f)['listings']}


def record_slot(cell, ticker, group, size, time, i, quote, rows, verified, fees):
    raw_seen, raw_cost = raw_omni(quote, size, time)
    captured = [captured_omni(row, ticker, time) for row in rows]
    omni_seen = raw_seen or any(seen for seen, _ in captured)
    # First contemporary capture quote, or the complete original snapshot. One cost per slot.
    omni_cost = next((v for _, v in captured if v is not None), raw_cost)
    omni = cell['venues']['omni']
    if omni_seen:
        omni['observed'].add(i)
    if omni_cost is not None:
        omni['quoted'].add(i)
        for values in omni['values']:
            values[i] = omni_cost
    for venue in PEERS:
        col = cell['venues'][venue]
        candidates = []
        for row, (_, om) in zip(rows, captured):
            seen, book, all_in = peer_quote(row, ticker, group, venue, time, verified, fees)
            if seen:
                col['observed'].add(i)
            if book is not None:
                col['quoted'].add(i)
            if book is not None:
                candidates.append(((all_in, book), om if same_read(row, venue, om) else None))
        for mode in (0, 1):
            eligible = [(cost[mode], om) for cost, om in candidates if cost[mode] is not None]
            if eligible:
                # Prefer a genuine match among usable quotes in this fee mode.
                peer, paired_omni = next((p for p in eligible if p[1] is not None), eligible[0])
                col['values'][mode][i] = peer
                if paired_omni is not None:
                    cell['matched'][venue][mode][i] = (paired_omni, peer)


def capture_times(boundary, folders, costs, funding):
    """One real minute per scheduled slot, oldest first. Missing slots stay empty.

    Match the collector's half-open UTC intervals. Prefer the first saved snapshot
    in each interval, falling back to a comparison-only stamp when necessary.
    Use the current market snapshot for the final slot. Never combine timestamps.
    """
    end = slot_start(boundary)
    schedule = [end - timedelta(minutes=30*i) for i in reversed(range(SLOTS))]
    lo, hi = stamp(schedule[0]), stamp(boundary)
    raw = {p.name[:-8] for folder in folders for p in folder.glob('*.json.gz') if p.is_file()}
    peers = set()
    for source in (costs, funding):
        for held in source.values():
            peers.update(held)
    selected = {end: boundary}
    for keys in (raw, peers):
        for key in sorted(k for k in keys if isinstance(k, str) and lo <= k <= hi):
            if not re.fullmatch(r'[0-9]{8}T[0-9]{4}Z', key):
                continue
            try:
                at = datetime.strptime(key, '%Y%m%dT%H%MZ').replace(tzinfo=timezone.utc)
            except ValueError:
                continue
            selected.setdefault(slot_start(at), at)
    return [selected.get(t) for t in schedule]


def collect(config, tickers, groups, boundary, samples, folders):
    costs, funding, _, _ = samples
    times = capture_times(boundary, folders, costs, funding)
    slots = {stamp(t) for t in times if t is not None}
    captured = {v: set() for v in ('compare', 'exec')}
    for held in costs.values():
        for key, lines in held.items():
            if key in slots:
                for line in lines:
                    origin = line.get('src_store')
                    if origin in captured:
                        captured[origin].add(key)
    for held in funding.values():
        captured['compare'].update(slots.intersection(held))
    verified = identity(config)
    fees = {t: compare.fee_rates(config, t) for t in tickers}
    book = {t: {size: new_cell() for size in SIZES} for t in tickers}
    raw_slots = 0
    for i, time in enumerate(times):
        if time is None:
            continue
        listings = raw_at(folders, time)
        if listings is not None:
            raw_slots += 1
        listings = listings or {}
        key = stamp(time)
        for ticker in tickers:
            quote = listings.get(ticker, {}).get('quotes') or {}
            for size, cell in book[ticker].items():
                rows = costs.get((ticker, size), {}).get(key, ())
                record_slot(cell, ticker, groups[ticker], size, time, i, quote, rows, verified, fees[ticker])
    coverage = dict(omni_snapshot_slots=raw_slots, compare_slots=len(captured['compare']), exec_slots=len(captured['exec']))
    latest_funding = {t: funding.get(t, {}).get(stamp(boundary), {}) for t in tickers}
    return book, coverage, latest_funding, verified


def method(mode):
    fees = 'plus two verified per-side taker fees' if mode == 0 else 'before taker fees'
    return dict(cost='Estimated round trip at quoted size, in bps of each venue mid; Omni spread, Hyperliquid and Lighter book cost '
                     + fees + '. Coarse Hyperliquid book can overstate cost.',
                availability='Count of eligible quote slots divided by 336 scheduled half-hour slots, including closed and missing slots. '
                             'Included-fee costs require verified fees. quoted_n counts valid book quotes regardless of fee; observed_n includes contemporary observations with insufficient or no depth. '
                             'A delayed capture counts once in its scheduled UTC half hour. Freshness uses the actual capture minute: -90 to 0 seconds for original Omni quotes, -90 to +120 seconds for captured quotes.',
                identity='Reviewed non-proxy markets or symbol-matched crypto. Same commodity can use different rolls. Proxy pair estimates omitted.',
                matching='Pairwise values from the same capture row with valid Omni and peer quotes and collector match flag within 45 seconds. Independent venue availability includes unmatched quotes.',
                statistics='Nearest-rank 95th percentile and ordinary sample median, both withheld below eight valid slots. Each day includes the 48 scheduled slot starts in its rolling 24-hour window.',
                carry='Illustrative 24-hour carry in bps at the boundary, positive pays and negative receives; perpetual funding annualized /365, normalized Omni swap financing /360 (short sign inverted). '
                      'Weekend multiples excluded. Latest Hyperliquid observed funding and Lighter last payment; Lighter next estimate omitted. Rates may change.')


def build(config, store, latest, comparison, samples, *, folders=None):
    """Return the four public documents, with both fee views derived in one pass."""
    clock = latest.get('as_of')
    snapshot = comparison.get('snapshot') or {}
    boundary = capture_minute(clock)
    if snapshot.get('boundary') != clock or (clock is not None and boundary is None):
        raise ValueError('execution depth boundary differs from the current market snapshot minute')
    now = {r['ticker']: r for r in latest.get('rows', [])}
    snapshot_rows = {r['id']: r for r in snapshot.get('rows', [])}
    universe = set(snapshot_rows) | {r['key'] for r in comparison.get('markets', [])}
    if universe - now.keys() or (boundary is None and universe):
        raise ValueError('execution depth universe differs from current markets')
    tickers = sorted(universe, key=lambda t: (-(now[t].get('vol24h') or 0), t))
    groups = {t: compare.group_of(now[t]) for t in tickers}
    if boundary is not None:
        book, coverage, funding, verified = collect(config, tickers, groups, boundary, samples,
                                                    [Path(p) for p in folders] if folders is not None else snapshot_folders(store))
    else:
        book, funding = {}, {}
        coverage = dict(omni_snapshot_slots=0, compare_slots=0, exec_slots=0)
        verified = identity(config)
    start = iso(boundary - timedelta(days=7)) if boundary else None
    # These are the rolling cutoffs for scheduled slot starts, not capture times.
    ends = [iso(boundary - timedelta(days=d)) for d in range(6, -1, -1)] if boundary else []
    whole = set(range(SLOTS))
    daily = [set(range(i, i+DAY_SLOTS)) for i in range(0, SLOTS, DAY_SLOTS)]
    documents = {}
    for mode, folder in enumerate(FOLDERS):
        summary, history = [], []
        for ticker in tickers:
            market = now[ticker]
            kind = snapshot_rows.get(ticker, {}).get('kind') or (
                compare.sum_group(market.get('group')) if groups[ticker] == 'crypto' else market.get('cls'))
            row = dict(id=ticker, group=groups[ticker], kind=kind,
                       name=market.get('name') or ticker, vol24h=market.get('vol24h') or 0, sizes={},
                       carry=carry_for(market, groups[ticker], funding[ticker], boundary, verified))
            trail = dict(id=ticker, sizes={})
            for size, cell in book[ticker].items():
                row['sizes'][size] = {v: measure(cell['venues'][v], whole, mode) for v in VENUES}
                row['sizes'][size]['matched'] = {v: matched_measure(cell['matched'][v], whole, mode) for v in PEERS}
                trail['sizes'][size] = {v: [measure(cell['venues'][v], d, mode) for d in daily] for v in VENUES}
            summary.append(row)
            history.append(trail)
        meta = dict(as_of=clock, start_exclusive=start, slots=SLOTS, sizes=list(SIZES), venues=list(VENUES),
                    coverage=coverage, method=method(mode))
        documents[folder + '/summary'] = {**meta, 'rows': summary}
        documents[folder + '/history'] = {**meta, 'days': [t[:10] for t in ends],
                                          'day_ends': ends,
                                          'slots_per_day': DAY_SLOTS, 'rows': history}
    return documents


def require(condition, reason):
    if not condition:
        raise ValueError('execution depth: ' + reason)


def fields(value, expected):
    require(isinstance(value, dict) and set(value) == set(expected.split()), 'unrecognized or missing fields')


def count(value, limit):
    return type(value) is int and 0 <= value <= limit


def check_quantiles(n, med, p95, maximum):
    if n < FLOOR:
        require(med is None and p95 is None, 'sparse costs must be withheld')
    else:
        require(number(med) and number(p95) and 0 <= med <= p95 <= maximum, 'invalid costs')


def check_measure(cell, slots, venue, net):
    fields(cell, 'n observed_n quoted_n median p95 available_pct quoted_pct')
    n, quoted, observed = (cell[k] for k in ('n', 'quoted_n', 'observed_n'))
    require(all(count(v, slots) for v in (n, quoted, observed)) and n <= quoted <= observed, 'invalid coverage')
    require(not (net or venue == 'omni') or n == quoted, 'book costs must count every usable quote')
    for key, amount in (('available_pct', n), ('quoted_pct', quoted)):
        require(number(cell[key]) and cell[key] == r6(100*amount/slots), 'coverage percentage differs from counts')
    check_quantiles(n, cell['median'], cell['p95'], round(MAX_SPREAD_BPS, 4) if venue == 'omni' else MAX_COST)


def check_pair(cell, slots, omni, peer):
    fields(cell, 'n omni_median peer_median omni_p95 peer_p95')
    n = cell['n']
    require(count(n, slots) and n <= min(omni['n'], peer['n']), 'invalid matched coverage')
    check_quantiles(n, cell['omni_median'], cell['omni_p95'], round(MAX_SPREAD_BPS, 4))
    check_quantiles(n, cell['peer_median'], cell['peer_p95'], MAX_COST)


def check_carry(carry, group, boundary):
    fields(carry, 'omni hl lighter')
    for venue, leg in carry.items():
        fields(leg, 'at long short')
        a, b = leg['long'], leg['short']
        limit = r6(MAX_RATE*10000/(360 if venue == 'omni' and group == 'swap' else 365))
        require(all(v is None or number(v) and abs(v) <= limit for v in (a, b)), 'invalid carry')
        if a is None and b is None:
            require(leg['at'] is None, 'missing carry has a clock')
            continue
        require(fresh(leg['at'], boundary) and (venue != 'omni' or leg['at'] == iso(boundary)), 'invalid carry clock')
        if venue != 'omni' or group != 'swap':
            require(a is not None and b is not None and a == -b, 'perpetual funding legs disagree')


def check_public(doc, *, history=False):
    """Strict schema, numerical bounds and minimum samples for the public-package boundary."""
    fields(doc, 'as_of start_exclusive slots sizes venues coverage method rows' +
           (' days day_ends slots_per_day' if history else ''))
    require(doc['slots'] == SLOTS and doc['sizes'] == list(SIZES) and doc['venues'] == list(VENUES), 'invalid scope')
    fields(doc['coverage'], 'omni_snapshot_slots compare_slots exec_slots')
    require(all(count(v, SLOTS) for v in doc['coverage'].values()), 'invalid source coverage')
    require(doc['method'] in (method(0), method(1)), 'unrecognized methodology')
    net = doc['method'] == method(1)
    boundary = capture_minute(doc['as_of'])
    if doc['as_of'] is None:
        require(doc['start_exclusive'] is None and not any(doc['coverage'].values()) and doc['rows'] == [], 'invalid missing boundary')
        ends = []
    else:
        require(boundary is not None and doc['start_exclusive'] == iso(boundary-timedelta(days=7)), 'invalid rolling window')
        ends = [iso(boundary-timedelta(days=d)) for d in range(6, -1, -1)]
    if history:
        require(doc['day_ends'] == ends and doc['days'] == [v[:10] for v in ends] and
                doc['slots_per_day'] == DAY_SLOTS, 'invalid day windows')
    require(isinstance(doc['rows'], list), 'invalid rows')
    seen = set()
    for row in doc['rows']:
        fields(row, 'id sizes' if history else 'id group kind name vol24h sizes carry')
        ticker = row['id']
        require(isinstance(ticker, str) and TICKER.fullmatch(ticker) and ticker not in seen, 'invalid market identity')
        seen.add(ticker)
        if not history:
            group = row['group']
            require(group in ('crypto', 'tradfi_perp', 'swap') and ((group == 'swap') == ticker.endswith('-SWAP')),
                    'invalid product group')
            require(row['kind'] in ('crypto', 'crypto_majors', 'other_crypto', 'index', 'equity', 'etf', 'commodity', 'fx', 'pre_ipo'),
                    'invalid asset class')
            require(isinstance(row['name'], str) and bool(row['name']) and number(row['vol24h']) and
                    row['vol24h'] >= 0, 'invalid public market fields')
            check_carry(row['carry'], group, boundary)
        fields(row['sizes'], ' '.join(SIZES))
        for cell in row['sizes'].values():
            if history:
                fields(cell, 'omni hl lighter')
                require(all(isinstance(v, list) and len(v) == len(ends) for v in cell.values()), 'invalid daily series length')
                for i in range(len(ends)):
                    for venue in VENUES:
                        check_measure(cell[venue][i], DAY_SLOTS, venue, net)
            else:
                fields(cell, 'omni hl lighter matched')
                fields(cell['matched'], 'hl lighter')
                for venue in VENUES:
                    check_measure(cell[venue], SLOTS, venue, net)
                for venue in PEERS:
                    check_pair(cell['matched'][venue], SLOTS, cell['omni'], cell[venue])
    return None


def check_documents(documents):
    """Check cross-file identities and sums before publishing any part of the package."""
    for mode, folder in enumerate(FOLDERS):
        summary = documents[folder + '/summary']
        history = documents[folder + '/history']
        check_public(summary)
        check_public(history, history=True)
        require(summary['method'] == method(mode), 'incorrect fee method for directory')
        require(all(summary[k] == history[k] for k in ('as_of', 'start_exclusive', 'slots', 'coverage', 'method')),
                'summary and history clocks differ')
        require([r['id'] for r in summary['rows']] == [r['id'] for r in history['rows']], 'market history identities differ')
        for row, trail in zip(summary['rows'], history['rows']):
            for size in SIZES:
                a, b = row['sizes'][size], trail['sizes'][size]
                for venue in VENUES:
                    require(all(a[venue][k] == sum(v[k] for v in b[venue]) for k in ('n', 'observed_n', 'quoted_n')),
                            'daily coverage does not sum to the week')
    all_in, net = (documents[f + '/summary'] for f in FOLDERS)
    require(all_in['as_of'] == net['as_of'], 'fee views have different windows')
    require([r['id'] for r in all_in['rows']] == [r['id'] for r in net['rows']], 'fee views have different markets')
    for a, b in zip(all_in['rows'], net['rows']):
        require(a['carry'] == b['carry'], 'fee views have different carry')
        for size in SIZES:
            x, y = a['sizes'][size], b['sizes'][size]
            for venue in VENUES:
                require(all(x[venue][k] == y[venue][k] for k in ('observed_n', 'quoted_n')) and
                        x[venue]['n'] <= y[venue]['n'], 'fee views disagree on quote coverage')
            require(x['omni'] == y['omni'], 'fee controls changed Omni costs')
            for venue in PEERS:
                require(x['matched'][venue]['n'] <= y['matched'][venue]['n'], 'fee-inclusive matches exceed book matches')


def write(config, store, latest, comparison, samples, out):
    documents = build(config, store, latest, comparison, samples)
    check_documents(documents)
    for key, doc in documents.items():
        write_json(Path(out) / (key + '.json'), doc)
    return documents
