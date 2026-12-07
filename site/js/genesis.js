const HOUR = 3600000, DAY = 24 * HOUR;
const TRADING_MAX_AGE = 36 * HOUR;
const address = value => (typeof value === 'string' && /^0x[0-9a-f]{40}$/i.test(value) ? value.toLowerCase() : null);
const chain = value => (typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null);
// The relay binds this opaque identity to the transfer history and its distribution rules.
export const validPayoutHistory = value => typeof value === 'string' && value.length > 0;
const count = value => Number.isSafeInteger(value) && value >= 0;

// Each daily reading has its own proof of coverage and clock, independent of the token ledger's live clock.
const readingTime = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.000)?)?Z$/.test(value)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value.slice(0, 10) ? time : NaN;
};
const nextCutoff = time => Math.floor((time - 6 * HOUR) / DAY) * DAY + DAY + 6 * HOUR;

export function readGenesisTrading(file, token, now = Date.now()) {
  const contract = address(token?.contract), network = chain(token?.chain);
  if (!file || file.fixture || file.rehearsal || file.sample || !contract || !network || !validPayoutHistory(token.payout_history) ||
      token.payout_history !== file.token?.payout_history || contract !== address(file.token?.address) || network !== chain(file.token?.chain)) return null;
  const asOf = readingTime(file.as_of), daily = file.trading?.daily;
  if (!Number.isFinite(asOf) || !Number.isFinite(now) || asOf > now || !Array.isArray(daily) || !daily.length) return null;
  let previous = -Infinity, eligible = 0;
  for (const point of daily) {
    const at = readingTime(point?.at), metric = point?.metric;
    if (!Number.isFinite(at) || (Number.isFinite(previous) && at !== nextCutoff(previous)) || at > asOf ||
        (metric !== null && (!count(metric?.traded) || !count(metric?.eligible) || metric.eligible < eligible || metric.traded > metric.eligible))) return null;
    if (previous === -Infinity && at % DAY !== 6 * HOUR && (metric?.traded !== 0 || metric.eligible > 1)) return null;
    if (metric) eligible = metric.eligible;
    previous = at;
  }
  if (previous !== asOf) return null;
  const expires = asOf + TRADING_MAX_AGE;
  return { as_of: file.as_of, daily, expires, stale: now >= expires };
}

export const GENESIS_WAVE_SERIES = [0, 1, 2, 3].map(index =>
  ['hours', 'held', 'released'].map(field => `genesis_${field}${index ? '_' + index : ''}`));

function holdingWave({ index, id, label, distributed_at }, series) {
  const keys = GENESIS_WAVE_SERIES[index];
  if (!keys || !Number.isFinite(Date.parse(distributed_at ?? ''))) return null;
  const [hours, held, released] = keys.map(k => series?.[k]);
  if (!Array.isArray(hours) || hours[0] !== 0 || !Array.isArray(held) || !Array.isArray(released) ||
      hours.length !== held.length || hours.length !== released.length) return null;
  if (hours.some((hour, i) => !Number.isFinite(hour) || (i > 0 && hour <= hours[i - 1]) || !Number.isFinite(held[i]) ||
      !Number.isFinite(released[i]) || released[i] <= 0 || held[i] < 0 || held[i] > released[i] || (i > 0 && released[i] < released[i - 1]))) return null;
  return { id, label, hours, values: held.map((value, i) => value / released[i]) };
}

// With no independently verified wave boundaries, the complete distribution is one observed series.
export function readGenesisHolding(distribution, series) {
  if (!distribution) return null;
  const definitions = distribution.waves ?? [{ index: 0, id: 'genesis', label: 'Genesis Distribution', distributed_at: distribution.distributed_at }];
  if (!Array.isArray(definitions) || definitions.length > GENESIS_WAVE_SERIES.length ||
      !definitions.every(w => Number.isInteger(w?.index) && typeof w.id === 'string' && w.id && typeof w.label === 'string' && w.label) ||
      new Set(definitions.map(w => w.id)).size !== definitions.length ||
      new Set(definitions.map(w => w.index)).size !== definitions.length) return null;
  const observed = definitions.map(w => holdingWave(w, series)).filter(Boolean);
  if (!observed.length) return null;
  const hours = [...new Set(observed.flatMap(w => w.hours))].sort((a, b) => a - b);
  const waves = observed.map(({ id, label, hours: waveHours, values }) => {
    const points = new Map(waveHours.map((hour, i) => [hour, values[i]]));
    return { id, label, values: hours.map(hour => points.get(hour) ?? null) };
  });
  return { hours, waves };
}
