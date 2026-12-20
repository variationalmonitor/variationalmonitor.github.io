// Visible copy only. Keep the full context for standalone PNGs and assistive text.

const actions = {
  'ov.volume': 'for market breakdown', 'mk.volume': 'for market breakdown',
  'ov.oi': 'for market breakdown', 'mk.oi': 'for market breakdown',
  'ov.profit': 'for profit breakdown', 'ov.olp': 'for OLP breakdown', 'olp.period': 'for OLP breakdown',
  'mk.ls': 'to compare markets', 'mk.concentration': 'for top markets', 'mk.flow': 'for market changes',
  'tf.classes': 'to compare asset classes', 'tf.share': 'for TradFi markets', 'mk.peers': 'to compare venues',
  'sh.vol_ex': 'to compare exchanges', 'sh.vol_dex': 'to compare venues',
  'sh.oi_dex': 'to compare venues', 'sh.oi_ex': 'to compare exchanges',
  'rt.tiers': 'to compare payer tiers', 'rt.activity': 'for trader mix', 'ac.weekly_retention': 'for trader breakdown',
  'rt.trend': 'to compare tiers', 'ac.trader_cohorts': 'to compare cohorts',
  'ac.volper': 'for account breakdown', 'ac.rev_per': 'for payer breakdown', 'dp.flows': 'for funding activity',
};

export function detailAction(id, view, cfg) {
  if (!view?.pick) return;
  if (id === 'rt.activity' && cfg.view === 'follow') return 'for returning traders';
  if (id === 'rt.trend') {
    if (view.type === 'heatmap') return 'for cohort history';
    if (cfg.tier === 'frequency') return 'to compare groups';
  }
  return actions[id];
}

export function readable(m, i) {
  if (!m?.pick || i < 0) return false;
  if(m.execution) return !!m.cats[i];
  if (m.type === 'waterfall') return !!m.period;
  return m.type === 'time' && m.series.some(s => !s.hidden && Number.isFinite(s.values?.[i]));
}

// Explicit pairs avoid suppressing a qualifier when a control changes the meaning of a figure.
const redundant = {
  'ov.t_volume': 'All time', 'ov.t_accounts': 'All time',
  'ov.tvl': 'Latest', 'mk.peers': 'Latest', 'ov.treasury': 'Latest', 'ov.vault': 'Latest',
  'mk.oi': 'Latest', 'mk.ls': 'Latest', 'mk.concentration': 'Latest',
  'sh.t_oi_hl': 'Latest', 'sh.t_oi_bn': 'Latest', 'sh.t_vol_hl': 'Latest 24h', 'sh.t_vol_bn': 'Latest 24h',
  'dp.balances': 'Latest', 'olp.vault': 'Latest', 'tr.t_share': 'Of gross revenue',
  'olp.pnl': 'Reported', 'ac.volper': 'Latest month', 'ac.rev_per': 'Latest month',
};

export function shortLabel(id, label, view) {
  if (!label || redundant[id] === label) return '';
  if (['ov.weekly_retention', 'ac.weekly_retention', 'rt.tiers'].includes(id) && label.startsWith('Week ended ')) return '';
  if (id === 'rt.activity' && view.stacked) return label.split(',')[0];
  if (['ov.traded', 'ac.traded'].includes(id) && label.startsWith('Within ')) return '';
  if (id === 'ov.oi' && label.startsWith('Latest, ')) return '';
  return label;
}

const intervalCards = ['ov.volume', 'ov.revenue', 'mk.volume', 'ac.new', 'dp.flows', 'fin.daily', 'tr.inflow', 'rw.paid'];

export function shortUnit(id, view) {
  const u = view.unitLabel;
  if (!u || (view.sampled && id !== 'tf.classes')) return u;
  if (id === 'ex.venue' && view.type === 'dots') return null;
  if (id === 'mk.concentration' && u === 'Share of volume') return null;
  if (id === 'tf.classes') return u.replace(/^Share per day, /, '');
  if (['mk.turnover', 'tf.share'].includes(id) && u === '7-day average') return null;
  if (['sh.vol_ex', 'sh.vol_dex', 'sh.oi_dex'].includes(id) && ['7D volume', 'Open interest'].includes(u)) return null;
  if (['ac.volper', 'ac.rev_per'].includes(id) && u === 'USD per month') return null;
  if (['ov.profit', 'ov.olp', 'olp.period'].includes(id) && u === 'USD per two weeks') return null;
  if (id === 'rw.points' && u === 'per week') return null;
  if (id === 'rw.paid' && u === 'Wallets') return null;
  if (intervalCards.includes(id) && view.interval?.offered?.length > 1 && /^(USD |Share )?per (day|week|month)$/.test(u)) return null;
  return u;
}
