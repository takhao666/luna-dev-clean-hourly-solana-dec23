// Clean Hourly Solana paper bot (bars-replay/v1).
// Deterministic, no clock/random/network. About 98% invested across the
// universe; the edge is relative weights, not market timing. Every 6 bars
// each token is scored on blended 6h/12h/24h log returns minus a volatility
// term, and target weights lean against recent runners (mean reversion),
// capped under the venue weight cap. Corrections under 2.5% of equity are
// skipped to save fees/impact; sell proceeds are spent the following bar
// (a sell never funds a same-reply buy). A drawdown past 17% halves the
// target exposure for 12 bars.
import { createInterface } from 'node:readline';

type Sym = { symbol: string; price_scale: number; qty_scale: number };
let symbols: Sym[] = [];
let quoteScale = 6;
let maxWeightBps = 2500;
let maxOrders = 20;
let warmup = 0;
let cash = 0n;
let equity = 0n;
let peakEquity = 0n;
let defensiveUntil = -1;
let ordersSent = 0;
let pendingBuys: { symbol: string; notional: bigint }[] = [];
const history = new Map<string, number[]>();
const positions = new Map<string, bigint>();
const latestClose = new Map<string, bigint>();
let clientSeq = 0;

function valueOf(sym: Sym, qty: bigint): bigint {
  const c = latestClose.get(sym.symbol);
  if (c === undefined || qty === 0n) return 0n;
  return (qty * c * 10n ** BigInt(quoteScale)) / 10n ** BigInt(sym.qty_scale + sym.price_scale);
}

function score(symbol: string): number {
  const h = history.get(symbol) ?? [];
  if (h.length < 2) return 0;
  const ret = (n: number) => {
    const a = h[Math.max(0, h.length - 1 - n)];
    const b = h[h.length - 1];
    return a > 0 && b > 0 ? Math.log(b / a) : 0;
  };
  let vol = 0;
  const tail = h.slice(-13);
  for (let i = 1; i < tail.length; i++) {
    if (tail[i - 1] > 0 && tail[i] > 0) vol += Math.abs(Math.log(tail[i] / tail[i - 1]));
  }
  vol = tail.length > 1 ? vol / (tail.length - 1) : 0;
  return 0.5 * ret(6) + 0.3 * ret(12) + 0.2 * ret(24) - 0.35 * vol;
}

function targetWeights(seq: number): Map<string, number> {
  const cap = Math.min(0.24, maxWeightBps / 10000 - 0.01);
  const exposure = seq <= defensiveUntil ? 0.49 : 0.98;
  const raw = symbols.map((s) => Math.exp(-18 * score(s.symbol)));
  const weights = new Map<string, number>();
  let remaining = exposure;
  let pool = symbols.map((s, i) => ({ symbol: s.symbol, raw: raw[i] }));
  // Water-fill so no weight exceeds the cap.
  while (pool.length > 0 && remaining > 1e-9) {
    const total = pool.reduce((a, p) => a + p.raw, 0);
    const capped = pool.filter((p) => (remaining * p.raw) / total > cap);
    if (capped.length === 0) {
      for (const p of pool) weights.set(p.symbol, (remaining * p.raw) / total);
      break;
    }
    for (const p of capped) { weights.set(p.symbol, cap); remaining -= cap; }
    pool = pool.filter((p) => !capped.includes(p));
  }
  return weights;
}

function decide(seq: number): unknown[] {
  if (seq < warmup || equity === 0n) return [];
  const orders: unknown[] = [];
  const slip = 300;
  // Spend yesterday's sell proceeds first.
  if (pendingBuys.length > 0) {
    const stillPending: { symbol: string; notional: bigint }[] = [];
    for (const b of pendingBuys) {
      if (orders.length >= maxOrders) { stillPending.push(b); continue; }
      const spend = b.notional < cash ? b.notional : cash;
      if (spend > 0n) {
        orders.push({ side: 'buy', client_id: `o${++clientSeq}`, symbol: b.symbol, notional_quote_units: spend.toString(), max_slippage_bps: slip });
        cash -= spend;
      }
      // Sale proceeds may not have landed yet: carry the unspent rest
      // to the next bar instead of dropping the rebalance leg.
      if (spend < b.notional) stillPending.push({ symbol: b.symbol, notional: b.notional - spend });
    }
    pendingBuys = stillPending;
    ordersSent += orders.length;
    return orders;
  }
  const firstTrade = ordersSent === 0;
  if (!firstTrade && seq % 6 !== 0) return [];
  if (equity > peakEquity) peakEquity = equity;
  if (peakEquity > 0n && equity * 100n < peakEquity * 83n) defensiveUntil = seq + 12;
  const weights = targetWeights(seq);
  const sells: unknown[] = [];
  const buys: { symbol: string; notional: bigint }[] = [];
  for (const sym of symbols) {
    const target = BigInt(Math.floor((weights.get(sym.symbol) ?? 0) * Number(equity)));
    const held = valueOf(sym, positions.get(sym.symbol) ?? 0n);
    const diff = target - held;
    const minMove = equity / 40n; // 2.5% of equity
    if (diff < -minMove && held > 0n) {
      const qty = positions.get(sym.symbol) ?? 0n;
      const sellQty = (-diff * qty) / held;
      if (sellQty > 0n) sells.push({ side: 'sell', client_id: `o${++clientSeq}`, symbol: sym.symbol, qty: sellQty.toString(), max_slippage_bps: slip });
    } else if (diff > minMove || (firstTrade && diff > 0n)) {
      buys.push({ symbol: sym.symbol, notional: diff });
    }
  }
  if (sells.length > 0) {
    pendingBuys = buys; // proceeds land next bar; spend them then
    ordersSent += sells.length;
    return sells.slice(0, maxOrders);
  }
  for (const b of buys) {
    if (orders.length >= maxOrders) break;
    const spend = b.notional < cash ? b.notional : cash;
    if (spend > 0n) {
      orders.push({ side: 'buy', client_id: `o${++clientSeq}`, symbol: b.symbol, notional_quote_units: spend.toString(), max_slippage_bps: slip });
      cash -= spend;
    }
  }
  ordersSent += orders.length;
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    symbols = msg.symbols;
    quoteScale = msg.capital.quote_scale;
    maxWeightBps = msg.caps.max_weight_bps;
    maxOrders = msg.caps.max_orders_per_bar;
    warmup = msg.warmup_bars ?? 0;
    cash = equity = BigInt(msg.capital.quote_units);
    peakEquity = equity;
  } else if (msg.type === 'batch') {
    for (const bar of msg.bars) {
      const sym = symbols.find((s) => s.symbol === bar.symbol);
      const price = Number(bar.c) / 10 ** (sym?.price_scale ?? 0);
      // Abnormal-bar guard: a missing, non-positive, or non-finite close
      // must never enter the return history, where one bad print would
      // poison the blended score for the next 24 bars. Clean bars take
      // exactly the same path as before; only corrupt prints are dropped
      // and the last good close stays in place for valuation.
      if (!Number.isFinite(price) || price <= 0) continue;
      latestClose.set(bar.symbol, BigInt(bar.c));
      const h = history.get(bar.symbol) ?? [];
      h.push(price);
      // Bound the retained history: scoring only ever looks back 24 bars
      // (plus a 13-bar volatility tail), so keeping the newest 64 closes
      // preserves every signal input exactly while stopping memory from
      // growing without limit on long replays.
      const HISTORY_KEEP = 64;
      if (h.length > HISTORY_KEEP) h.splice(0, h.length - HISTORY_KEEP);
      history.set(bar.symbol, h);
    }
    cash = BigInt(msg.account.cash_quote_units);
    equity = BigInt(msg.account.equity_quote_units);
    positions.clear();
    for (const p of msg.account.positions) positions.set(p.symbol, BigInt(p.qty));
    const orders = decide(msg.seq);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
