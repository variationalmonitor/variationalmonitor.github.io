"""segments.json: implied gross revenue by market segment, over the trailing 90 days. Standard library only.

Daily gross revenue implied from Protocol Treasury inflow (spreads_daily.json `implied`, the fin.daily series) is
regressed on three segments' daily volume (volume_daily.json groups) by non-negative least squares with no intercept:
  crypto_majors   Crypto majors
  tradfi_swap     TradFi swaps
  other           Other markets: other crypto plus TradFi perpetuals (the two cannot be separated reliably)
A segment's rate is its coefficient (bps of its volume) and its revenue the rate times its volume. The window is the
90 days ending on the last day both series have a figure; only days with both count. The file is published (the card
shown) with at least MIN_DAYS days and R squared (1 - SSR / SST about the mean of daily revenue) of MIN_R2 or more;
otherwise it says why and holds no shares.

NNLS for three variables is solved exactly: of the least-squares fits on every non-empty subset of the segments, the
one with every coefficient non-negative and the smallest residual sum of squares (the others at zero).
"""
from itertools import combinations

WINDOW = 90
MIN_DAYS = 80
MIN_R2 = 0.8
SEGMENTS = [("crypto_majors", "Crypto majors"), ("tradfi_swap", "TradFi swaps"), ("other", "Other markets")]


def _solve(a, b):
    """Gaussian elimination with partial pivoting; None when singular."""
    n = len(b)
    m = [row[:] + [b[i]] for i, row in enumerate(a)]
    for c in range(n):
        p = max(range(c, n), key=lambda r: abs(m[r][c]))
        if abs(m[p][c]) < 1e-12:
            return None
        m[c], m[p] = m[p], m[c]
        for r in range(n):
            if r != c:
                f = m[r][c] / m[c][c]
                for k in range(c, n + 1):
                    m[r][k] -= f * m[c][k]
    return [m[i][n] / m[i][i] for i in range(n)]


def nnls(xs, y):
    """Coefficients >= 0 minimising sum (y - X b)^2, no intercept. xs: one list per variable."""
    k = len(xs)
    best = None
    for size in range(1, k + 1):
        for sub in combinations(range(k), size):
            a = [[sum(xs[i][t] * xs[j][t] for t in range(len(y))) for j in sub] for i in sub]
            rhs = [sum(xs[i][t] * y[t] for t in range(len(y))) for i in sub]
            sol = _solve(a, rhs)
            if sol is None or any(v < 0 for v in sol):
                continue
            b = [0.0] * k
            for i, v in zip(sub, sol):
                b[i] = v
            ssr = sum((y[t] - sum(b[i] * xs[i][t] for i in range(k))) ** 2 for t in range(len(y)))
            if best is None or ssr < best[1] - 1e-9:
                best = (b, ssr)
    return best if best else ([0.0] * k, sum(v * v for v in y))


def build(spreads, volume):
    """segments.json from the spreads_daily.json and volume_daily.json objects."""
    rev = {d: v for d, v in zip(spreads["dates"], spreads["implied"]) if v is not None}
    g = volume["group"]
    seg = {}
    for i, d in enumerate(volume["dates"]):
        parts = [g["crypto_majors"][i], g["tradfi_swap"][i], g["other_crypto"][i], g["tradfi_perp"][i]]
        if all(v is not None for v in parts):
            seg[d] = (parts[0], parts[1], parts[2] + parts[3])
    both = sorted(set(rev) & set(seg))
    out = {"as_of": spreads.get("as_of"), "method": "non-negative least squares, no intercept, of daily implied gross revenue "
           "(spreads_daily.implied) on the segments' daily volume (volume_daily groups); revenue = rate x volume",
           "window": None, "days": 0, "r2": None, "published": False, "reason": None,
           "segments": [{"key": k, "label": label} for k, label in SEGMENTS]}
    if not both:
        out["reason"] = "no day has both implied gross revenue and the segments' volume"
        return out
    last = both[-1]
    from datetime import date, timedelta
    first = (date.fromisoformat(last) - timedelta(days=WINDOW - 1)).isoformat()
    days = [d for d in both if d >= first]
    y = [rev[d] for d in days]
    xs = [[seg[d][j] for d in days] for j in range(3)]
    b, ssr = nnls(xs, y)
    mean = sum(y) / len(y)
    sst = sum((v - mean) ** 2 for v in y)
    r2 = 1 - ssr / sst if sst > 0 else None
    vol = [sum(x) for x in xs]
    fitted = [b[j] * vol[j] for j in range(3)]
    out.update(window={"from": first, "to": last}, days=len(days), r2=round(r2, 4) if r2 is not None else None)
    for j, s in enumerate(out["segments"]):
        s.update(rate_bps=round(b[j] * 1e4, 2), volume=round(vol[j], 2), revenue=round(fitted[j], 2),
                 volume_share=round(vol[j] / sum(vol), 4) if sum(vol) else None,
                 revenue_share=round(fitted[j] / sum(fitted), 4) if sum(fitted) else None)
    if len(days) < MIN_DAYS:
        out["reason"] = "%d days with both figures in the window, fewer than %d" % (len(days), MIN_DAYS)
    elif r2 is None or r2 < MIN_R2:
        out["reason"] = "R squared %s, below %s" % (out["r2"], MIN_R2)
    else:
        out["published"] = True
    if not out["published"]:
        for s in out["segments"]:
            s["volume_share"] = s["revenue_share"] = None
    return out
