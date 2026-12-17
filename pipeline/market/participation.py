"""Point-in-time participation, liquidity and concentration from published market observations."""
from collections import defaultdict
from datetime import date, timedelta
from pathlib import Path
from statistics import median
import json
import math
import re

from .common import write_if_changed


def _valid(n):
    return isinstance(n, (float, int)) and not isinstance(n, bool) and math.isfinite(n)


def summarize(rows):
    # Rows are ordered independently each day. Notional is not a measure of collateral.
    totals = {}
    if not rows:
        return None
    for key in ('v', 'oi'):
        if not all(_valid(r[key]) and r[key] >= 0 for r in rows):
            return None
        ordered = sorted([r[key] for r in rows if r[key] > 0], reverse=True)
        n = sum(ordered)
        totals[key] = n
        totals[key+'Names'] = len(ordered)
        totals[key+'Leader'] = ordered[0] if ordered else None
        totals[key+'Top'] = sum(ordered[:10])
        totals[key+'Effective'] = round(n*n/sum(x*x for x in ordered), 3) if n else None
    # Compare quotes at like sizes on precisely the same set of contracts.
    paired = [r for r in rows if all(_valid(r[k]) and r[k]>=0 for k in ('small','large'))]
    totals['paired'] = len(paired)
    totals['small'] = median(r['small'] for r in paired) if paired else None
    totals['large'] = median(r['large'] for r in paired) if paired else None
    totals['quotedOI'] = sum(r['oi'] for r in paired)
    totals['markets'] = len(rows)
    totals['leader'] = max(rows, key=lambda x: x['v'])['symbol'] if totals['v'] else None
    if all(_valid(r['net']) for r in rows):
        totals['long'] = sum(max(0,r['net']) for r in rows)
        totals['short'] = sum(max(0,-r['net']) for r in rows)
    for category in ('swap','tradfi_perp','crypto'):
        filtered = [r for r in rows if r['seg'] == category]
        totals[category] = [sum(r[f] for r in filtered) for f in ('v','oi')]
    return totals


def rotation(prior, current, field):
    """Reconcile change on contracts with a recorded row. Separate entry from growth."""
    a = {row['symbol']: row[field] for row in prior}
    b = {row['symbol']: row[field] for row in current}
    common = sorted(a.keys() & b.keys())
    moves = [b[k] - a[k] for k in common]
    top = lambda m: set(sorted((k for k in m if m[k]>0), key=lambda k: (-m[k], k))[:10])
    return {'up': sum(x for x in moves if x>0), 'down': sum(x for x in moves if x<0),
            'added': sum(b[k] for k in b.keys()-a.keys()), 'lost': -sum(a[k] for k in a.keys()-b.keys()),
            'prior': sum(a.values()), 'risers': sum(x>0 for x in moves), 'fallers': sum(x<0 for x in moves),
            'both': len(common), 'leaders': len(top(a) & top(b)) if min(len(top(a)),len(top(b)))==10 else None}


SCOPES = {'all.all': ('crypto','swap','tradfi_perp'), 'all.perp': ('crypto','tradfi_perp'),
          'crypto.perp': ('crypto',), 'tradfi.all': ('swap','tradfi_perp'),
          'tradfi.swap': ('swap',), 'tradfi.perp': ('tradfi_perp',)}

TICKER = re.compile(r'[A-Za-z0-9_.-]+-(?:PERP|SWAP)')


def documents(read):
    """Rebuild only from the final public day and instrument contracts."""
    index = read('day/index')
    marks = defaultdict(dict)
    for ticker in read('market/index')['tickers']:
        if not isinstance(ticker, str) or not TICKER.fullmatch(ticker):
            raise ValueError('Invalid quote symbol')
        doc = read('market/'+ticker)
        if (doc['ticker'] != ticker or len(set(doc['dates'])) != len(doc['dates']) or
                any(len(doc[k]) != len(doc['dates']) for k in ('ba100k_bps', 'ba1m_bps'))):
            raise ValueError('Inconsistent quote series')
        for i,d in enumerate(doc['dates']):
            marks[d][ticker] = (doc['ba100k_bps'][i], doc['ba1m_bps'][i])
    days = {scope:{} for scope in SCOPES}
    history = {}
    d, end = map(date.fromisoformat, (index['markets_from'], index['last']))
    while d<=end:
        day = d.isoformat()
        doc = read('day/'+day)
        markets = doc['markets']
        if day != doc['date'] or len({r[0] for r in markets}) != len(markets):
            raise ValueError('Bad daily market keys')
        rows = []
        for r in markets:
            symbol, seg, asset, v, oi, _, long = r[:7]
            if not isinstance(symbol, str) or not TICKER.fullmatch(symbol):
                raise ValueError('Invalid daily market symbol')
            if seg not in SCOPES['all.all']:
                raise ValueError('Unexpected instrument segment')
            small, large = marks[day].get(symbol,(None,None))
            rows.append(dict(symbol=symbol,seg=seg,asset=asset,v=v,oi=oi,net=2*long-oi if _valid(long) and _valid(oi) else None,
                             small=small,large=large))
        history[d] = rows
        for scope, segments in SCOPES.items():
            selected = [r for r in rows if r['seg'] in segments]
            point = summarize(selected)
            if selected and point is None:
                raise ValueError('Invalid daily market measures')
            if point:
                if scope=='tradfi.all':
                    point['assets'] = {asset: [sum(r[f] for r in selected if r['asset']==asset)
                                          for f in ('v','oi')] for asset in sorted({r['asset'] for r in selected})}
                for n in (7,28):
                    dt = d - timedelta(days=n)
                    if dt.isoformat() in days[scope]:
                        prior = [r for r in history[dt] if r['seg'] in segments]
                        for field in ('v','oi'):
                            point[field+str(n)] = rotation(prior, selected, field)
                days[scope][day] = point
        history.pop(d-timedelta(days=28),None)
        d += timedelta(days=1)
    return {'participation-' + key: {'as_of': index['as_of'], 'days': records}
            for key, records in days.items()}


def build(root):
    root = Path(root)

    def read(name):
        return json.loads((root / (name + '.json')).read_text())

    for name, doc in documents(read).items():
        write_if_changed(str(root / (name + '.json')), doc)
