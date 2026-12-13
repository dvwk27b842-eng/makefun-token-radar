// radar-2: category-calibrated implied launch value for pre-token protocols.
//
// The model is computed from the sealed snapshot at run time, never from a
// hand-kept list of names:
//   1. Calibrate a market-cap / TVL multiple per category from the live
//      tokens already trading in the snapshot (tokens deduplicated by
//      ticker; a token's TVL is the sum of every slug that carries it, so a
//      token listed on five versions is not counted five times). A category
//      needs at least 3 live tokens to set its own multiple; otherwise the
//      global median is used and the row says so.
//   2. implied = TVL x multiple x growth x maturity x scale, where growth
//      is a log-compressed 7-day TVL change, maturity is an inverted-U over
//      the protocol's tracked age (too new and too old both discount), and
//      scale is a small multi-chain bonus.
//   3. Every row also carries an interval [lo, hi] from the category's
//      p25/p75 multiples, so the board shows a range, not a false point.
//   4. A protocol only ranks if the snapshot records no token for it
//      (gecko_id and symbol both null) AND it is not a wrapped, staked or
//      bridged product of something that already trades (excluded
//      categories, versioned names, wrapped/staked/staking in the name, or
//      an exchange prefix). Excluded protocols are listed in an appendix
//      with their reason instead of vanishing silently.

export const MODEL_VERSION = "radar-2";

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

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export interface CategoryBenchmark {
  category: string;
  n: number;
  median: number;
  p25: number;
  p75: number;
}

export interface Calibration {
  globalN: number;
  globalMedian: number;
  globalP25: number;
  globalP75: number;
  byCategory: CategoryBenchmark[];
}

export interface Factors {
  multiple: number;
  multipleN: number;
  multipleSource: "category" | "global";
  growthMultiplier: number;
  maturityMultiplier: number;
  scaleMultiplier: number;
  ageDays: number | null;
}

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
  token_status: "pre-token";
  age_days: number | null;
  implied_value_usd: number;
  implied_lo_usd: number;
  implied_hi_usd: number;
  watchlist: boolean;
  model: Factors;
  farm_steps: string[];
}

export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number;
  symbol: string | null;
}

export interface ExcludedRow {
  slug: string;
  name: string;
  category: string | null;
  tvl_usd: number;
  reason: string;
}

export interface GrayRow {
  slug: string;
  name: string;
  category: string | null;
  tvl_usd: number;
  note: string;
}

export const MIN_CATEGORY_TOKENS = 3;
export const MULTIPLE_FLOOR = 0.03;
export const MULTIPLE_CAP = 1.0;
export const GROWTH_WEIGHT = 0.25;
export const GROWTH_CAP_PCT = 500;
export const MATURITY_PEAK_DAYS = 540;
export const MATURITY_FLOOR = 0.7;
export const UNKNOWN_AGE_MATURITY = 0.85;

const VERSION_NAME = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const EXCLUDED_CATEGORIES = new Set([
  "Bridge",
  "Canonical Bridge",
  "Liquid Staking",
  "Liquid Restaking",
  "Restaked BTC",
  "CEX",
]);
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
// Single-chain protocols on these chains get cautious wording: the snapshot
// does not say whether USDC is available there, so farm steps must not
// assume it.
const CAUTIOUS_CHAINS = new Set(["Bittensor", "Algorand"]);

function median(sorted: number[]): number {
  return sorted[Math.floor(sorted.length / 2)];
}

function quantile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** A protocol records no token when DefiLlama records neither a CoinGecko id nor a ticker. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.gecko_id == null && p.symbol == null;
}

/**
 * Why a pre-token protocol is not a launch candidate: it is a wrapped,
 * staked or bridged product of something that already trades, a versioned
 * copy, or an exchange product. Returns null when it is a candidate.
 * parentProtocol is not one of the snapshot's fields, so that rule cannot be
 * reproduced here and is stated as a limitation, not guessed.
 */
export function exclusionReason(p: SnapshotProtocol): string | null {
  if (p.category != null && EXCLUDED_CATEGORIES.has(p.category)) {
    return "category " + p.category + " (wrapped, staked or bridged product)";
  }
  if (VERSION_NAME.test(p.name)) return "versioned name";
  if (WRAPPED_WORD.test(p.name)) return "name contains wrapped/staked/staking";
  if (EXCHANGE_PREFIX.test(p.name)) return "exchange-prefixed name";
  return null;
}

export function ageDays(p: SnapshotProtocol, asOf: Date): number | null {
  if (!p.listed_at) return null;
  const listed = new Date(p.listed_at + "T00:00:00Z").getTime();
  return Math.max(0, Math.round((asOf.getTime() - listed) / 86400000));
}

/**
 * Calibrate market-cap / TVL multiples from the live tokens in the
 * snapshot. Tokens are deduplicated by ticker: a token's TVL is the sum of
 * every slug carrying it and its market cap is the sum of the market caps
 * those slugs record, so a token on five versions is not counted five
 * times. A token with no recorded market cap, or a zero one, is skipped.
 */
export function calibrate(snapshot: Snapshot): Calibration {
  const bySymbol = new Map<string, { tvl: number; mcap: number; catOfMax: string | null; maxTvl: number }>();
  for (const p of snapshot.protocols) {
    if (!p.symbol) continue;
    let t = bySymbol.get(p.symbol);
    if (!t) {
      t = { tvl: 0, mcap: 0, catOfMax: null, maxTvl: -1 };
      bySymbol.set(p.symbol, t);
    }
    t.tvl += p.tvl_usd;
    if (p.mcap_usd != null) t.mcap += p.mcap_usd;
    if (p.tvl_usd > t.maxTvl) {
      t.maxTvl = p.tvl_usd;
      t.catOfMax = p.category;
    }
  }
  const multiples: { category: string | null; m: number }[] = [];
  for (const t of bySymbol.values()) {
    if (t.mcap > 0 && t.tvl > 0) multiples.push({ category: t.catOfMax, m: t.mcap / t.tvl });
  }
  const all = multiples.map((x) => x.m).sort((a, b) => a - b);
  const byCat = new Map<string, number[]>();
  for (const x of multiples) {
    if (x.category == null) continue;
    if (!byCat.has(x.category)) byCat.set(x.category, []);
    byCat.get(x.category)!.push(x.m);
  }
  const byCategory: CategoryBenchmark[] = [];
  for (const [category, arr] of byCat) {
    arr.sort((a, b) => a - b);
    byCategory.push({
      category,
      n: arr.length,
      median: median(arr),
      p25: quantile(arr, 0.25),
      p75: quantile(arr, 0.75),
    });
  }
  byCategory.sort((a, b) => b.n - a.n || a.category.localeCompare(b.category));
  return {
    globalN: all.length,
    globalMedian: median(all),
    globalP25: quantile(all, 0.25),
    globalP75: quantile(all, 0.75),
    byCategory,
  };
}

function benchmarkFor(category: string | null, cal: Calibration): CategoryBenchmark | null {
  if (category == null) return null;
  const b = cal.byCategory.find((x) => x.category === category);
  if (!b || b.n < MIN_CATEGORY_TOKENS) return null;
  return b;
}

/** Log-compressed 7-day TVL change: +10% -> ~1.02, +120% -> ~1.20, +4448% -> ~1.45, -28% -> ~0.94. Null means no data, not 0%. */
export function growthMultiplier(change7d: number | null): number {
  if (change7d == null) return 1;
  const c = change7d;
  return 1 + GROWTH_WEIGHT * Math.sign(c) * Math.log1p(Math.min(Math.abs(c), GROWTH_CAP_PCT) / 100);
}

/**
 * Inverted-U maturity: a protocol tracked ~540 days scores highest; very
 * new (<90 days) and very old (>4 years with no token) both discount.
 * Unknown age scores a neutral 0.85 and is flagged, never a made-up age.
 */
export function maturityMultiplier(age: number | null): number {
  if (age == null) return UNKNOWN_AGE_MATURITY;
  const z = (age - MATURITY_PEAK_DAYS) / MATURITY_PEAK_DAYS;
  return MATURITY_FLOOR + (1 - MATURITY_FLOOR) * Math.exp(-z * z);
}

/** Small multi-chain bonus, capped at +10%. */
export function scaleMultiplier(chains: string[]): number {
  return 0.9 + 0.1 * (Math.min(chains.length, 10) / 10);
}

export function impliedValue(p: SnapshotProtocol, cal: Calibration, asOf: Date): {
  value: number;
  lo: number;
  hi: number;
  factors: Factors;
} {
  const bench = benchmarkFor(p.category, cal);
  const rawMultiple = bench ? bench.median : cal.globalMedian;
  const multiple = clamp(rawMultiple, MULTIPLE_FLOOR, MULTIPLE_CAP);
  const p25 = clamp(bench ? bench.p25 : cal.globalP25, MULTIPLE_FLOOR, MULTIPLE_CAP);
  const p75 = clamp(bench ? bench.p75 : cal.globalP75, MULTIPLE_FLOOR, MULTIPLE_CAP);
  const growth = growthMultiplier(p.change_7d);
  const age = ageDays(p, asOf);
  const maturity = maturityMultiplier(age);
  const scale = scaleMultiplier(p.chains);
  const base = p.tvl_usd * multiple * growth * maturity * scale;
  return {
    value: Math.max(1, Math.round(base)),
    lo: Math.max(1, Math.round(p.tvl_usd * p25 * growth * maturity * scale)),
    hi: Math.max(1, Math.round(p.tvl_usd * p75 * growth * maturity * scale)),
    factors: {
      multiple,
      multipleN: bench ? bench.n : cal.globalN,
      multipleSource: bench ? "category" : "global",
      growthMultiplier: growth,
      maturityMultiplier: maturity,
      scaleMultiplier: scale,
      ageDays: age,
    },
  };
}

function principalFor(tvlUsd: number): number {
  if (tvlUsd >= 1_000_000_000) return 250;
  if (tvlUsd >= 100_000_000) return 150;
  if (tvlUsd >= 10_000_000) return 100;
  return 50;
}

function holdFor(p: SnapshotProtocol, age: number | null): { days: number; why: string } {
  if (age == null) return { days: 45, why: "its tracked age is not in the snapshot" };
  if (age < 180) return { days: 60, why: "it is under 180 days old, so a longer history helps" };
  if (p.change_7d != null && p.change_7d > 0) return { days: 45, why: "its TVL grew over the last 7 days" };
  return { days: 30, why: "a month of activity is the usual minimum" };
}

function chainPhrase(p: SnapshotProtocol): string {
  if (p.chains.length <= 1) return "on " + p.chains[0];
  const rest = p.chains.slice(1);
  const tail = rest.length === 1 ? rest[0] : rest.slice(0, 2).join(", ") + (rest.length > 2 ? ", and " + (rest.length - 2) + " more" : "");
  return "on " + p.chains[0] + " (it also records TVL on " + tail + ")";
}

/** True when farm steps may name USDC for this protocol's chain setup. */
function usdcOk(p: SnapshotProtocol): boolean {
  if (p.chains.length > 1) return true;
  return !CAUTIOUS_CHAINS.has(p.chains[0]);
}

function mainAction(p: SnapshotProtocol, principal: number): string {
  const chain = chainPhrase(p);
  const cautious = !usdcOk(p);
  const note = cautious
    ? ` The snapshot does not say whether USDC is available on ${p.chains[0]}, so use the chain's native asset or a stable asset it supports.`
    : "";
  const asset = cautious
    ? `about $${principal} in the chain's native asset or a stable asset that chain supports`
    : `$${principal} USDC`;
  switch (p.category) {
    case "Lending":
      return `Supply ${asset} to ${p.name}'s lending market ${chain} and leave the position open; you can withdraw whenever the pool has liquidity, and no lock is named in the snapshot.`;
    case "CDP":
      return `Open a collateralised position ${chain} with about $${principal} of collateral and mint the protocol's stable asset; keep the collateral ratio above the minimum the app shows.${note}`;
    case "Collateral Markets":
      return `Supply ${asset} of collateral to ${p.name}'s market ${chain} and borrow only a small amount against it, keeping the position well above liquidation.`;
    case "Dexs":
      return `Add liquidity of about $${principal} to a ${p.name} pool ${chain}, pairing the chain's native asset with a stable asset; impermanent loss applies if prices move apart.${note}`;
    case "Yield":
      return `Deposit ${asset} into ${p.name}'s yield vault ${chain} and hold the vault shares; yield compounds in the vault and redemptions follow the vault's own terms in the app.`;
    case "Yield Aggregator":
      return `Deposit ${asset} into ${p.name}'s aggregator vault ${chain}, which routes across strategies; hold the vault shares and check the vault's own redemption terms first.`;
    case "RWA":
      return `Mint or deposit ${asset} into ${p.name}'s yield-bearing vault ${chain}; the vault holds real-world assets, so read the redemption terms in the app before depositing.`;
    case "Risk Curators":
      return `Deposit ${asset} into a curator vault ${chain} and hold the vault shares; the vault allocates across strategies and redemptions follow the vault's own terms in the app.`;
    case "Onchain Capital Allocator":
      return `Deposit ${asset} into an allocator vault ${chain} and hold the vault shares; the vault allocates capital across strategies and redemptions follow the vault's own terms.`;
    case "Basis Trading":
      return `Open a small delta-neutral position of about $${principal} between the perpetual and spot legs ${chain}; this is a trading position, not a deposit, and it can lose money if the hedge slips.`;
    case "Restaking":
      return `Restake $${principal} of liquid staking tokens with ${p.name} ${chain} and hold the position; restaked assets carry slashing risk, so read the terms in the app first.`;
    case "Staking Pool":
      return `Stake $${principal} in ${p.name}'s pool ${chain} and hold the staked position; unstaking follows the pool's own waiting period in the app.`;
    case "Insurance":
      return `Buy $${principal} of cover from ${p.name} ${chain} for a protocol you already use; cover pays only for the events the policy names, so read them in the app first.`;
    case "Prediction Market":
      return `Place small bets totalling about $${principal} on markets ${chain}; only bet what you can lose, and markets resolve on the outcome they state.`;
    case "Chain":
    case "Payments":
      return `There is no typical farm action for a ${p.category.toLowerCase()} network in this snapshot; watch its official channels for an incentive program and only move a small test amount if one opens.`;
    default:
      return `Deposit ${asset} into ${p.name}'s main pool or vault ${chain} and hold the position; check the app for the exact pool the protocol counts for activity.`;
  }
}

function weeklyAction(p: SnapshotProtocol): string {
  switch (p.category) {
    case "Lending":
    case "CDP":
    case "Collateral Markets":
      return "deposit, borrow, repay or vote";
    case "Dexs":
      return "add or rebalance liquidity, or swap";
    case "Yield":
    case "Yield Aggregator":
      return "deposit, or claim and re-deposit yield";
    case "RWA":
    case "Risk Curators":
    case "Onchain Capital Allocator":
      return "deposit, or vote on a vault proposal";
    case "Basis Trading":
      return "rebalance the hedge";
    case "Prediction Market":
      return "settle finished markets and place new bets";
    case "Chain":
    case "Payments":
      return "check for a new incentive program";
    default:
      return "deposit, use a feature, or vote";
  }
}

/**
 * Six farm steps per row. Every step carries its cost and time, and says
 * which snapshot field it rests on; anything the snapshot does not carry
 * (lock periods, points rules, claim mechanics) is stated as not in the
 * snapshot rather than invented.
 */
export function farmSteps(p: SnapshotProtocol, asOf: Date): string[] {
  const principal = principalFor(p.tvl_usd);
  const age = ageDays(p, asOf);
  const hold = holdFor(p, age);
  const gas = p.tvl_usd >= 1_000_000_000 ? 8 : 4;
  const steps = [
    "Create a fresh wallet for this farm only and store its seed phrase offline; never reuse an exchange withdrawal address. Cost: $0. Time: 10 minutes.",
    mainAction(p, principal) + ` Cost: $${principal} plus about $${gas} gas. Time: 20 minutes.`,
    `Repeat one qualifying action each week — ${weeklyAction(p)} — and log the date and transaction hash. Cost: about $${gas} gas per week. Time: 10 minutes a week.`,
    `Hold the position for at least ${hold.days} days, because ${hold.why}; closing earlier may miss the snapshot the protocol uses to weight activity. Cost: $0. Time: ${hold.days} days.`,
    "Claim rewards only from the protocol's own app and never pay to claim; any site asking for a fee or a seed phrase to release an airdrop is a scam. Cost: $0. Time: 5 minutes.",
    "Keep a farm log with the wallet, chain, amounts, dates and transaction hashes, so you can prove activity and spot missed steps. Cost: $0. Time: 5 minutes a week.",
  ];
  // Gate safety net: steps must be 20-600 characters after trimming.
  return steps.map((s) => {
    const t = s.trim();
    if (t.length > 600) return t.slice(0, 596).trimEnd() + "...";
    if (t.length < 20) return t + " Log the step with its date and transaction hash.";
    return t;
  });
}

export interface BoardBuild {
  rows: BoardRow[];
  live: LiveRow[];
  excluded: ExcludedRow[];
  gray: GrayRow[];
  calibration: Calibration;
  counts: { protocols: number; watchlist: number; early: number; live: number; excluded: number; gray: number };
}

/** Build the whole board from the snapshot. Deterministic: no time, no randomness, fixed sort keys. */
export function buildBoard(snapshot: Snapshot): BoardBuild {
  const asOf = new Date(snapshot.as_of + "T00:00:00Z");
  const cal = calibrate(snapshot);
  const watch = new Set(snapshot.watchlist);
  const bySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));

  const rows: BoardRow[] = [];
  const excluded: ExcludedRow[] = [];
  const gray: GrayRow[] = [];

  // Watchlist rows: all 40, unconditionally (the house's own list).
  for (const slug of snapshot.watchlist) {
    const p = bySlug.get(slug);
    if (!p) continue;
    const iv = impliedValue(p, cal, asOf);
    rows.push(toRow(p, iv, true, asOf));
  }
  // Early rows: pre-token, below the floor, not a wrapped/staked/bridged product.
  for (const p of snapshot.protocols) {
    if (watch.has(p.slug)) continue;
    if (!isPreToken(p)) continue;
    if (p.tvl_usd >= snapshot.floor_usd) {
      // Above the floor but left off the watchlist: the house excluded it for
      // a reason the snapshot cannot show (parentProtocol is not a field).
      // Never silently rank it; list it separately with an honest note.
      if (!exclusionReason(p)) {
        gray.push({
          slug: p.slug,
          name: p.name,
          category: p.category,
          tvl_usd: p.tvl_usd,
          note: "Pre-token and above the $50M floor, but not on the official watchlist; the reason is not verifiable from the snapshot (it may be a parent protocol), so it is not ranked.",
        });
      } else {
        excluded.push({ slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd, reason: exclusionReason(p)! });
      }
      continue;
    }
    const reason = exclusionReason(p);
    if (reason) {
      excluded.push({ slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd, reason });
      continue;
    }
    const iv = impliedValue(p, cal, asOf);
    rows.push(toRow(p, iv, false, asOf));
  }

  // Rank by implied value, then by 7-day growth (data first), then by age
  // closeness to the maturity peak, then by slug for a fixed order.
  rows.sort((a, b) => {
    if (b.implied_value_usd !== a.implied_value_usd) return b.implied_value_usd - a.implied_value_usd;
    const ga = a.change_7d ?? -Infinity;
    const gb = b.change_7d ?? -Infinity;
    if (gb !== ga) return gb - ga;
    const da = a.age_days == null ? Infinity : Math.abs(a.age_days - MATURITY_PEAK_DAYS);
    const db = b.age_days == null ? Infinity : Math.abs(b.age_days - MATURITY_PEAK_DAYS);
    if (da !== db) return da - db;
    return a.slug.localeCompare(b.slug);
  });
  rows.forEach((r, i) => {
    r.rank = i + 1;
  });

  // Live view: tokens that already trade, by market cap, CEX excluded.
  const live = snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== "CEX" && p.mcap_usd != null && p.mcap_usd > 0)
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || a.slug.localeCompare(b.slug))
    .slice(0, 24)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      mcap_usd: p.mcap_usd as number,
      symbol: p.symbol,
    }));

  excluded.sort((a, b) => b.tvl_usd - a.tvl_usd || a.slug.localeCompare(b.slug));
  gray.sort((a, b) => b.tvl_usd - a.tvl_usd || a.slug.localeCompare(b.slug));

  return {
    rows,
    live,
    excluded,
    gray,
    calibration: cal,
    counts: {
      protocols: snapshot.protocols.length,
      watchlist: snapshot.watchlist.length,
      early: rows.length - snapshot.watchlist.length,
      live: live.length,
      excluded: excluded.length,
      gray: gray.length,
    },
  };
}

function toRow(p: SnapshotProtocol, iv: { value: number; lo: number; hi: number; factors: Factors }, watchlist: boolean, asOf: Date): BoardRow {
  return {
    rank: 0,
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
    token_status: "pre-token",
    age_days: iv.factors.ageDays,
    implied_value_usd: iv.value,
    implied_lo_usd: iv.lo,
    implied_hi_usd: iv.hi,
    watchlist,
    model: iv.factors,
    farm_steps: farmSteps(p, asOf),
  };
}
