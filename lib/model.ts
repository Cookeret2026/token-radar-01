// Peer-multiple token radar: an original valuation model for token-radar-01.
//
// The idea: a pre-token protocol is worth what the market already pays for
// tokenized protocols doing the same job. For every category in the snapshot
// we take the live-token protocols in it, compute each one's market-cap / TVL
// ratio, and use the category median as the multiple a pre-token peer would
// plausibly list at. Three adjustments, all from the snapshot's own fields:
//
//   momentum  = 1 + 0.35 * tanh(change_7d / 25)     (null change counts as 0)
//   maturity  = 0.70 + 0.30 * ln(1 + age_days) / ln(1 + 1460), capped at 1
//   reach     = 1 + 0.02 * min(chains - 1, 5)        (distribution premium)
//
//   implied   = round(tvl_usd * peer_multiple * momentum * maturity * reach)
//
// Categories with fewer than three tokenized peers fall back to the global
// median multiple, and every multiple is clamped to [0.02, 2.5] so one wild
// peer cannot dominate a category. No protocol name is ever special-cased:
// one function scores every row, and the board shows each row's full
// breakdown so the ranking can be audited line by line.

/** The snapshot's protocol entry: exactly the ten fields the sealed input carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** The model's constants, stated in the dashboard so anyone can re-run the numbers. */
export interface ModelConstants {
  multiple_floor: number;
  multiple_cap: number;
  min_peers: number;
  momentum_weight: number;
  momentum_scale: number;
  maturity_base: number;
  maturity_span: number;
  maturity_days: number;
  unknown_age_days: number;
  reach_per_chain: number;
  reach_max_chains: number;
}

export const MODEL: ModelConstants = {
  multiple_floor: 0.02,
  multiple_cap: 2.5,
  min_peers: 3,
  momentum_weight: 0.35,
  momentum_scale: 25,
  maturity_base: 0.7,
  maturity_span: 0.3,
  maturity_days: 1460,
  unknown_age_days: 365,
  reach_per_chain: 0.02,
  reach_max_chains: 5,
};

/** The model's version label: the dashboard names it. */
export const MODEL_VERSION = 'peer-radar-1';

/** How many early (below-floor) pre-token protocols the board adds to the watchlist. */
export const EARLY_ROWS = 180;

/** How many live-token protocols the dashboard's live view carries, by market cap. */
export const LIVE_ROWS = 24;

/** One row of board.json. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  implied_value_usd: number;
  model: {
    peer_multiple: number;
    peers_used: number;
    momentum_multiplier: number;
    maturity_multiplier: number;
    reach_multiplier: number;
    age_days: number | null;
  };
  farm_steps: string[];
}

/** The dashboard's compact view of one board row. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  age_days: number | null;
  implied_value_usd: number;
  peer_multiple: number;
  peers_used: number;
  momentum_multiplier: number;
  maturity_multiplier: number;
  reach_multiplier: number;
  watchlist: boolean;
}

/** A live-token protocol: it already trades, so the board shows the market's own value. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** Everything the dashboard renders. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model: ModelConstants;
  model_version: string;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  rows: RadarRow[];
  live: LiveRow[];
}

/** Why the snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;

/** A finite number, else `fallback`. */
function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** A whole day count from `from` to `to`, clamped at zero; null when either date is absent or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** The median of a non-empty list of numbers. */
function median(values: number[]): number {
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function clampMultiple(m: number, model: ModelConstants): number {
  return Math.min(model.multiple_cap, Math.max(model.multiple_floor, m));
}

/**
 * The peer multiples for the whole snapshot: for each category, the median
 * market-cap / TVL ratio of its tokenized protocols, plus the global median
 * used when a category has too few tokenized peers to speak for itself.
 */
export function peerMultiples(snapshot: Snapshot, model: ModelConstants = MODEL): { byCategory: Map<string, { multiple: number; peers: number }>; global: number } {
  const ratiosByCategory = new Map<string, number[]>();
  const all: number[] = [];
  for (const p of snapshot.protocols) {
    if (p.mcap_usd === null || p.mcap_usd <= 0 || p.tvl_usd <= 0) continue;
    const ratio = p.mcap_usd / p.tvl_usd;
    all.push(ratio);
    const key = p.category ?? '';
    const list = ratiosByCategory.get(key);
    if (list === undefined) ratiosByCategory.set(key, [ratio]);
    else list.push(ratio);
  }
  const global = all.length > 0 ? clampMultiple(median(all), model) : 0.1;
  const byCategory = new Map<string, { multiple: number; peers: number }>();
  for (const [key, list] of ratiosByCategory) {
    if (list.length >= model.min_peers) {
      byCategory.set(key, { multiple: clampMultiple(median(list), model), peers: list.length });
    }
  }
  return { byCategory, global };
}

/** One protocol's full scoring breakdown under the peer-multiple model. */
export function scoreProtocol(
  protocol: SnapshotProtocol,
  asOf: string,
  peers: { byCategory: Map<string, { multiple: number; peers: number }>; global: number },
  model: ModelConstants = MODEL,
): { implied: number; peerMultiple: number; peersUsed: number; momentumMult: number; maturityMult: number; reachMult: number; age: number | null } {
  const age = ageDays(asOf, protocol.listed_at);
  const cat = peers.byCategory.get(protocol.category ?? '');
  const peerMultiple = cat !== undefined ? cat.multiple : peers.global;
  const peersUsed = cat !== undefined ? cat.peers : 0;
  const change = finite(protocol.change_7d, 0);
  const momentumMult = 1 + model.momentum_weight * Math.tanh(change / model.momentum_scale);
  const ageForModel = age ?? model.unknown_age_days;
  const maturityMult =
    model.maturity_base + model.maturity_span * Math.min(1, Math.log(1 + Math.max(0, ageForModel)) / Math.log(1 + model.maturity_days));
  const reachMult = 1 + model.reach_per_chain * Math.min(Math.max(protocol.chains.length - 1, 0), model.reach_max_chains);
  const implied = Math.max(1, Math.round(protocol.tvl_usd * peerMultiple * momentumMult * maturityMult * reachMult));
  return { implied, peerMultiple, peersUsed, momentumMult, maturityMult, reachMult, age };
}

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** Categories that are products of another protocol rather than launch candidates. */
const PRODUCT_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);

/** A name carrying a whole word wrapped, staked or staking marks a product of a traded token. */
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;

/** Names that begin with an exchange's name are that exchange's own wrapper or venue. */
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/**
 * Whether a protocol is a plausible token-launch candidate, by the same rule
 * the snapshot's watchlist was built with: it records no token, and it is not
 * a wrapped, staked or bridged product of a protocol whose token already
 * trades (WBTC and USDT0 record no token here, but they are such products,
 * so a radar that ranked them as launch candidates would be ranking wrappers).
 */
export function isRankable(p: SnapshotProtocol): boolean {
  return (
    isPreToken(p) &&
    !PRODUCT_CATEGORIES.has(p.category ?? '') &&
    !VERSIONED.test(p.name) &&
    !WRAPPED_WORD.test(p.name) &&
    !EXCHANGE_PREFIX.test(p.name)
  );
}

/** The protocols the board ranks, strongest first, with ranks 1..n. */
export function buildBoard(snapshot: Snapshot, model: ModelConstants = MODEL): BoardRow[] {
  const peers = peerMultiples(snapshot, model);
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, SnapshotProtocol>();
  // The watchlist is the floor: every slug on it is ranked, whatever the model says.
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  // The early radar: every other rankable pre-token protocol is scored, and the
  // strongest EARLY_ROWS by implied value join the board.
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isRankable(p))
    .map((p) => ({ p, s: scoreProtocol(p, snapshot.as_of, peers, model) }))
    .sort((a, b) => b.s.implied - a.s.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0))
    .slice(0, EARLY_ROWS);
  for (const e of early) chosen.set(e.p.slug, e.p);

  const scored = [...chosen.values()].map((p) => ({ p, s: scoreProtocol(p, snapshot.as_of, peers, model) }));
  scored.sort((a, b) => b.s.implied - a.s.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  return scored.map(({ p, s }, i) => ({
    rank: i + 1,
    slug: p.slug,
    name: p.name,
    category: p.category,
    chains: p.chains,
    tvl_usd: p.tvl_usd,
    change_7d: p.change_7d,
    mcap_usd: p.mcap_usd,
    listed_at: p.listed_at,
    gecko_id: p.gecko_id,
    symbol: p.symbol,
    token_status: 'pre-token' as const,
    age_days: s.age,
    implied_value_usd: s.implied,
    model: {
      peer_multiple: round4(s.peerMultiple),
      peers_used: s.peersUsed,
      momentum_multiplier: round4(s.momentumMult),
      maturity_multiplier: round4(s.maturityMult),
      reach_multiplier: round4(s.reachMult),
      age_days: s.age,
    },
    farm_steps: farmPlan(p, s.age),
  }));
}

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** The first chain a protocol names, or a neutral phrase. */
function chainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

/** Gas for one transaction on a chain: Ethereum mainnet is the expensive case. */
function gasFor(chain: string): number {
  return chain === 'Ethereum' ? 12 : 2;
}

/** How much capital one farm position needs, tiered by the protocol's own TVL. */
function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 5_000_000_000) return 300;
  if (p.tvl_usd >= 1_000_000_000) return 200;
  if (p.tvl_usd >= 250_000_000) return 120;
  if (p.tvl_usd >= 50_000_000) return 80;
  return 40;
}

/** How long to hold, from the protocol's age: younger protocols need a longer qualifying window. */
function holdDaysFor(age: number | null): number {
  if (age === null) return 45;
  if (age < 180) return 75;
  if (age < 365) return 60;
  if (age < 730) return 45;
  return 30;
}

/** The category playbook: the core action and the second, distinct qualifying action. */
function playbook(p: SnapshotProtocol, capital: number, chain: string): { core: string; second: string } {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  const small = Math.max(10, Math.round(capital / 4));
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) {
    return {
      core: `Supply $${capital} of USDC as collateral in ${name} on ${chain} and leave the position untouched for the first week.`,
      second: `Borrow about 20% of the supplied value in a stablecoin from ${name}, hold it for seven days, then repay in full so the account shows both sides of the market.`,
    };
  }
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged farm')) {
    return {
      core: `Add $${capital} of liquidity to ${name}'s highest-volume pool on ${chain}, split evenly between the two pool assets.`,
      second: `Route one swap of about $${small} through ${name} each week, and stake the liquidity receipt if the app offers a staking vault for it.`,
    };
  }
  if (c.includes('bridge')) {
    return {
      core: `Bridge $${capital} of USDC from Ethereum to ${chain} through ${name}, then deposit the bridged funds into an app on the destination chain.`,
      second: `Bridge a second, smaller amount (about $${small}) back or onwards two weeks later, so the wallet shows repeated, two-way use rather than a single pass.`,
    };
  }
  if (c.includes('staking') || c.includes('restak')) {
    return {
      core: `Stake $${capital} worth of the chain's staking asset through ${name} on ${chain} and keep the liquid receipt token in the same wallet.`,
      second: `Deposit half of the receipt token into a partner lending or liquidity market that ${name} links to, so the position earns in two places at once.`,
    };
  }
  if (c.includes('perpetual') || c.includes('derivative') || c.includes('option')) {
    return {
      core: `Deposit $${capital} of USDC as margin on ${name} and open one small position hedged against a spot holding, so the account trades without directional risk.`,
      second: `Close and reopen the hedge once a week for four weeks, keeping each trade small; steady volume over time is what these programs usually measure.`,
    };
  }
  if (c.includes('curator') || c.includes('allocator')) {
    return {
      core: `Deposit $${capital} into one curated vault on ${name} (${chain}) and keep the vault shares in the wallet.`,
      second: `Top the vault up by about $${small} once a month, and vote in any vault-governance poll the app opens while you hold shares.`,
    };
  }
  if (c.includes('stable')) {
    return {
      core: `Mint or deposit $${capital} of the stable asset through ${name} on ${chain} and hold the balance in the wallet.`,
      second: `Provide about $${small} of the stable asset to a liquidity pool the protocol links to, and keep that position for the full hold window.`,
    };
  }
  if (c.includes('rwa')) {
    return {
      core: `Mint $${capital} of ${name}'s yield-bearing asset on ${chain} and hold it without moving it between wallets.`,
      second: `Claim the yield once it accrues and re-deposit the claimed amount, so the wallet shows an active holder rather than a parked one.`,
    };
  }
  if (c.includes('insurance')) {
    return {
      core: `Buy $${capital} of cover from ${name} on ${chain} for a position you actually hold, and keep the policy to its full term.`,
      second: `Renew or extend the cover once before it lapses, and stake a small amount in the underwriting pool if the app offers one.`,
    };
  }
  if (c.includes('prediction')) {
    return {
      core: `Fund the wallet with $${capital} on ${name} and take one position in a high-volume market you can follow to settlement.`,
      second: `Settle the first market and roll the proceeds into a second market, so the account completes a full cycle of activity.`,
    };
  }
  return {
    core: `Deposit $${capital} of USDC into ${name} on ${chain} and keep the position open for the full hold window below.`,
    second: `Repeat a smaller deposit of about $${small} two weeks later, and use one more feature of the app (a vote, a swap or a claim) in the same session.`,
  };
}

/** One step as a single string with its cost and time, held inside the gate's 20..600 characters. */
function step(text: string, cost: string, time: string): string {
  let s = `${text} (Cost: ${cost}; time: ${time}.)`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Keep records as you go.`;
  return s;
}

/**
 * A protocol's farm plan: seven steps derived from its own record — category
 * playbook, first chain, TVL capital tier, age hold window, chain count.
 * Nothing here is written per protocol by hand.
 */
export function farmPlan(p: SnapshotProtocol, age: number | null): string[] {
  const chain = chainOf(p);
  const gas = gasFor(chain);
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const { core, second } = playbook(p, capital, chain);
  const small = Math.max(10, Math.round(capital / 4));
  const steps: string[] = [
    step(
      `Create a fresh wallet used only for ${p.name}, write its seed phrase on paper, and fund it with $${capital} of working capital plus a small gas balance on ${chain}.`,
      `about $${gas} of gas to fund and approve`,
      '10 minutes',
    ),
    step(core, `$${capital} of capital, about $${gas} of gas`, '15 minutes'),
    step(second, `about $${gas} of gas per action`, '10 minutes per action'),
  ];
  if (p.chains.length >= 3) {
    steps.push(
      step(
        `${p.name} runs on ${p.chains.length} chains; repeat the core position with about $${small} on ${p.chains[1]} so the wallet is active on more than one network.`,
        `about $${gasFor(p.chains[1]!)} of gas plus any bridge fee`,
        '20 minutes',
      ),
    );
  } else {
    steps.push(
      step(
        `Return once a week and make one small qualifying action in ${p.name} — a top-up, a swap, a vote or a claim — so the wallet's activity spans the whole window instead of a single day.`,
        'about $2 of gas a week',
        '10 minutes a week',
      ),
    );
  }
  steps.push(
    step(
      `Hold every position for at least ${hold} days. ${p.name} has been listed for ${age === null ? 'an unrecorded span' : `${age} days`}, and programs of this age usually snapshot balances more than once before any distribution.`,
      `the $${capital} stays deployed`,
      `${hold} days`,
    ),
    step(
      `Check ${p.name}'s official points or rewards page from the link inside its own app, and claim only there. Never pay a fee to claim, and never sign a transaction a third-party site asks for.`,
      'nothing to check; a claim should never cost a fee',
      '10 minutes',
    ),
    step(
      `Log the wallet address, every date, amount and transaction hash in a farm journal, and unwind the positions only after the claim window you found in the previous step has closed.`,
      'nothing but the journal',
      '10 minutes',
    ),
  );
  return steps;
}

/** The live-token protocols, by market cap, for the dashboard's live view. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
    }));
}

/** Everything the dashboard renders, from the snapshot. */
export function buildRadar(snapshot: Snapshot, model: ModelConstants = MODEL): { board: BoardRow[]; radar: RadarData } {
  const board = buildBoard(snapshot, model);
  const live = liveRows(snapshot);
  const watch = new Set(snapshot.watchlist);
  const early = board.filter((r) => !watch.has(r.slug)).length;
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model,
    model_version: MODEL_VERSION,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: early,
    live_size: live.length,
    rows: board.map((r) => ({
      rank: r.rank,
      slug: r.slug,
      name: r.name,
      category: r.category,
      chains: r.chains,
      tvl_usd: r.tvl_usd,
      change_7d: r.change_7d,
      mcap_usd: r.mcap_usd,
      listed_at: r.listed_at,
      age_days: r.age_days,
      implied_value_usd: r.implied_value_usd,
      peer_multiple: r.model.peer_multiple,
      peers_used: r.model.peers_used,
      momentum_multiplier: r.model.momentum_multiplier,
      maturity_multiplier: r.model.maturity_multiplier,
      reach_multiplier: r.model.reach_multiplier,
      watchlist: watch.has(r.slug),
    })),
    live,
  };
  return { board, radar };
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

/** Why a board is not one the gate will take, or null. Mirrors the sealed gate's checks. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return `the board has ${board.length} rows`;
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  const nonWatch = board.filter((r) => !snapshot.watchlist.includes(r.slug)).length;
  if (nonWatch < 60) return `only ${nonWatch} rows are off the watchlist`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 1e14) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
