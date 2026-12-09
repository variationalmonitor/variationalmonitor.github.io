const markets = [
  {ticker: 'XAU-PERP', name: 'Gold', contract_type: 'perpetual', mark_price: '42', volume_24h_usdc: '600',
    trader_open_interest_usdc: '50', long_open_interest_usdc: '30', short_open_interest_usdc: '20', quotes: {}},
  {ticker: 'US100-SWAP', name: 'US100', contract_type: 'swap', mark_price: '105', volume_24h_usdc: '400',
    trader_open_interest_usdc: '70', long_open_interest_usdc: '40', short_open_interest_usdc: '30', quotes: {}},
  {ticker: 'EXAMPLE-PERP', name: 'Example', contract_type: 'perpetual', mark_price: '7', volume_24h_usdc: '100',
    trader_open_interest_usdc: '30', long_open_interest_usdc: '10', short_open_interest_usdc: '20', quotes: {}},
];

function snapshot(date, cumulative) {
  return {date, observed_at: `${date}T09:00:00Z`, markets,
    totals: {num_markets_reported: 3, volume_24h_usdc: '1100', trader_open_interest_usdc: '150',
      open_interest_total_usdc: '300', cumulative_total_volume_usdc: cumulative},
    by_contract_type: [
      {contract_type: 'perpetual', markets: 2, volume_24h_usdc: '700', trader_open_interest_usdc: '80'},
      {contract_type: 'swap', markets: 1, volume_24h_usdc: '400', trader_open_interest_usdc: '70'},
    ]};
}

export const history = {schema_version: 2, snapshots: [snapshot('2026-11-11', '3000'), snapshot('2026-11-20', '5000')]};
export const marketFile = {schema_version: 2, latest: history.snapshots.at(-1), source: {url: 'https://example.com/stats'}};
export const classifications = {schema_version: 1, observed_at: '2026-11-20T00:00:00Z', mappings: [
  {ticker: 'XAU-PERP', name: 'Gold', contract_type: 'perpetual', scope: 'tradfi', asset_class: 'commodity', listed_at: null},
  {ticker: 'US100-SWAP', name: 'US100', contract_type: 'swap', scope: 'tradfi', asset_class: 'index', listed_at: null},
]};
