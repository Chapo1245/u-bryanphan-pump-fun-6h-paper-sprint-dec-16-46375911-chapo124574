// Pump.fun 6H paper sprint bot — three sleeves, one rule: never chase a vertical move.
//
// The replay fills an order two slots after the batch that decided it, against whatever
// the curve looks like then. On pump.fun most of a coin's life happens inside a few
// slots, so a bot that buys "because it pumped" systematically fills at the top and
// exits into the dump. Every buy here therefore carries a tight max_slippage_bps:
// if the price ran away during the latency, the order is rejected for free and we
// simply never owned it. That single filter is the strategy's spine.
//
// Sleeve 1 — organic-breadth scalp. When a young curve's real SOL reserve first
// crosses 12 SOL with at least 16 distinct buyers in the last 180 seconds and a
// sell share under 20% of flow, the buying is broad rather than one bundled wallet
// painting the chart. Broad early demand tends to continue for a few minutes:
// accumulate up to 0.75 SOL inside a price band, take profit at +26%, stop at -14%,
// trailing stop once up 25%, hard time stop at 15 minutes.
//
// Sleeve 2 — late completion ride. A curve crossing 40 SOL of real reserve with
// few buyers (<=12) and low sell share is usually a coordinated push toward
// migration. Downside is bimodal: the curve either completes (large gain), goes
// quiet (flattened near entry, only fees lost), or dumps (stop-loss). Accumulate
// up to 1.2 SOL, trailing exit, 30-minute stagnation exit.
//
// Sleeve 3 — guardrail filler. The competition wants round trips of at least
// 0.01 SOL on at least 20 coins. Filler trades are exactly 0.012 SOL on fresh
// curves crossing 1.2 SOL real reserve, exited within 90 seconds, paced so the
// round-trip count stays ahead of schedule. Their expected bleed is a few
// hundredths of a SOL per window — cheap insurance for the guardrail.
//
// Risk: at most 5 open positions (the cap), one shot per mint per sleeve, no
// re-entry into a coin that already stopped us out, position targets halve if
// equity drawdown passes 15%, and new risk stops entirely past 25% drawdown.
// Everything is deterministic: decisions depend only on the hello/batch stream.

import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000;
const FEE_MULT = 1.0125; // protocol 95bps + creator 30bps, charged on both legs

interface Curve {
  vq: number; // virtual quote reserves, lamports
  vt: number; // virtual token reserves, base units
  real: number; // real quote reserves, lamports
  prevReal: number; // real reserves at the end of the previous batch
  complete: boolean;
  hist: { t: number; sol: number; user: string | null }[]; // signed flow, last 300s
}

interface Intent {
  kind: 'scalp' | 'ride' | 'fill';
  t0: number;
  entryPrice: number;
  accUntil: number;
  target: number; // lamports to accumulate
  peakPnl: number;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

const curves = new Map<string, Curve>();
const intents = new Map<string, Intent>();
const seenScalp = new Set<string>();
const seenRide = new Set<string>();
const seenFill = new Set<string>();
const pendingBuy = new Map<string, number>(); // mint -> lamports in flight
const pendingById = new Map<string, { mint: string; amount: number }>();
const pendingSell = new Set<string>();

let cash = 10 * LAMPORTS;
let positions = new Map<string, { tokens: number; cost: number }>();
let maxOpen = 5;
let maxOrders = 16;
let orderSeq = 0;
let roundTrips = 0;
let startT = -1;
let nowT = 0;
let lastSlot = -1;

function price(c: Curve): number {
  return c.vt > 0 ? c.vq / c.vt : 0;
}

function flowStats(c: Curve, windowSec: number): { sellShare: number; buyers: number } {
  let buyVol = 0;
  let sellVol = 0;
  const buyers = new Set<string>();
  for (const h of c.hist) {
    if (h.t < nowT - windowSec) continue;
    if (h.sol > 0) {
      buyVol += h.sol;
      if (h.user) buyers.add(h.user);
    } else {
      sellVol -= h.sol;
    }
  }
  const total = buyVol + sellVol;
  return { sellShare: total > 0 ? sellVol / total : 1, buyers: buyers.size };
}

function positionValue(mint: string): number {
  const pos = positions.get(mint);
  const c = curves.get(mint);
  if (!pos || !c || pos.tokens <= 0) return 0;
  const gross = (c.vq * pos.tokens) / (c.vt + pos.tokens);
  return gross / FEE_MULT;
}

function equity(): number {
  let eq = cash;
  for (const mint of positions.keys()) eq += positionValue(mint);
  return eq;
}

function openCount(): number {
  const mints = new Set<string>([...positions.keys(), ...pendingBuy.keys()]);
  return mints.size;
}

function decide(batchSlot: number): Order[] {
  const orders: Order[] = [];
  const elapsed = startT >= 0 ? nowT - startT : 0;
  const eq = equity();
  const dd = 1 - eq / (10 * LAMPORTS);
  const sizeScale = dd > 0.15 ? 0.5 : 1;
  const riskOn = dd <= 0.25;

  let spendable = cash;
  for (const amt of pendingBuy.values()) spendable -= amt + 105_000;
  const pushBuy = (mint: string, lamports: number, slipBps: number) => {
    const amount = Math.floor(lamports);
    if (amount < 10_000_000 || orders.length >= maxOrders) return false;
    if (amount + 200_000 > spendable) return false;
    const clientId = `o${++orderSeq}`;
    orders.push({
      side: 'buy',
      client_id: clientId,
      mint,
      quote_lamports: String(amount),
      max_slippage_bps: slipBps,
    });
    pendingBuy.set(mint, (pendingBuy.get(mint) ?? 0) + amount);
    pendingById.set(clientId, { mint, amount });
    spendable -= amount + 105_000;
    return true;
  };

  const pushSell = (mint: string) => {
    const pos = positions.get(mint);
    if (!pos || pos.tokens <= 0 || pendingSell.has(mint) || orders.length >= maxOrders) return;
    orders.push({
      side: 'sell',
      client_id: `o${++orderSeq}`,
      mint,
      token_amount: String(Math.floor(pos.tokens)),
      max_slippage_bps: 10_000, // exits always fill; a rejected exit is worse than a bad price
    });
    pendingSell.add(mint);
  };

  // Drop intents whose buy was rejected (slippage) and never became a position.
  for (const [mint, intent] of intents) {
    if (!positions.has(mint) && !pendingBuy.has(mint) && nowT - intent.t0 > 180) {
      intents.delete(mint);
    }
  }

  // Exits first: free the slots before considering new risk.
  for (const [mint, intent] of intents) {
    const pos = positions.get(mint);
    if (!pos || pos.cost <= 0) continue;
    const pnl = positionValue(mint) / pos.cost - 1;
    if (pnl > intent.peakPnl) intent.peakPnl = pnl;
    const age = nowT - intent.t0;
    let exit = false;
    if (intent.kind === 'fill') {
      exit = pnl <= -0.2 || pnl >= 0.25 || age >= 90;
    } else if (intent.kind === 'scalp') {
      exit =
        pnl <= -0.14 ||
        pnl >= 0.26 ||
        age >= 900 ||
        (intent.peakPnl >= 0.25 && pnl <= intent.peakPnl - 0.18);
    } else {
      exit =
        pnl <= -0.22 ||
        age >= 5400 ||
        (intent.peakPnl >= 0.45 && pnl <= intent.peakPnl - 0.32) ||
        (age >= 1800 && pnl < 0.05);
    }
    if (exit) pushSell(mint);
  }

  if (!riskOn) return orders;

  // Sleeve 1: organic-breadth scalp at the 12 SOL crossing.
  for (const [mint, c] of curves) {
    if (c.complete || seenScalp.has(mint) || intents.has(mint)) continue;
    if (!(c.prevReal < 12 * LAMPORTS && c.real >= 12 * LAMPORTS)) continue;
    seenScalp.add(mint);
    const { sellShare, buyers } = flowStats(c, 180);
    if (sellShare > 0.2 || buyers < 16 || openCount() >= maxOpen) continue;
    const target = 0.75 * LAMPORTS * sizeScale;
    if (pushBuy(mint, Math.min(c.real / 100, target), 50)) {
      intents.set(mint, {
        kind: 'scalp',
        t0: nowT,
        entryPrice: price(c),
        accUntil: nowT + 180,
        target,
        peakPnl: -9,
      });
    }
  }

  // Sleeve 2: late completion ride at the 40 SOL crossing.
  for (const [mint, c] of curves) {
    if (c.complete || seenRide.has(mint) || intents.has(mint)) continue;
    if (!(c.prevReal < 40 * LAMPORTS && c.real >= 40 * LAMPORTS)) continue;
    seenRide.add(mint);
    const { sellShare, buyers } = flowStats(c, 180);
    if (sellShare > 0.18 || buyers > 12 || openCount() >= maxOpen) continue;
    const target = 1.2 * LAMPORTS * sizeScale;
    if (pushBuy(mint, Math.min(c.real / 100, target), 200)) {
      intents.set(mint, {
        kind: 'ride',
        t0: nowT,
        entryPrice: price(c),
        accUntil: nowT + 600,
        target,
        peakPnl: -9,
      });
    }
  }

  // Accumulation adds: the size cap is 1% of real reserves per batch, so a
  // full position is built over several batches — only while the price stays
  // inside the band around the first decision, never chasing a vertical leg
  // and never averaging into a dump.
  for (const [mint, intent] of intents) {
    if (intent.kind === 'fill') continue;
    const c = curves.get(mint);
    if (!c || c.complete || nowT > intent.accUntil) continue;
    const held = positions.get(mint)?.cost ?? 0;
    const room = intent.target - held - (pendingBuy.get(mint) ?? 0);
    if (room <= 10_000_000) continue;
    const p = price(c);
    const lo = intent.kind === 'scalp' ? 0.95 : 0.94;
    const hi = intent.kind === 'scalp' ? 1.2 : 1.25;
    if (p < intent.entryPrice * lo || p > intent.entryPrice * hi) continue;
    if (intent.kind === 'ride' && c.real < 34 * LAMPORTS) continue;
    pushBuy(mint, Math.min(c.real / 100, room), intent.kind === 'scalp' ? 50 : 200);
  }

  // Sleeve 3: guardrail filler, paced ahead of the 20 round-trip requirement.
  const wantTrips = Math.min(24, 5 + Math.floor(elapsed / 800));
  if (roundTrips + openCount() < wantTrips && openCount() < maxOpen - 1) {
    for (const [mint, c] of curves) {
      if (c.complete || seenFill.has(mint) || intents.has(mint)) continue;
      if (!(c.prevReal < 1.2 * LAMPORTS && c.real >= 1.2 * LAMPORTS)) continue;
      seenFill.add(mint);
      if (pushBuy(mint, Math.min(c.real / 100, 0.012 * LAMPORTS), 300)) {
        intents.set(mint, {
          kind: 'fill',
          t0: nowT,
          entryPrice: price(c),
          accUntil: 0,
          target: 0.012 * LAMPORTS,
          peakPnl: -9,
        });
        break; // one filler per batch is plenty of pace
      }
    }
  }

  void batchSlot;
  return orders;
}

function applyBatch(batch: any): void {
  // Fills resolve orders we sent earlier; release the cash reservation and
  // count completed round trips for the guardrail pace.
  for (const f of batch.fills ?? []) {
    if (f.side === 'buy') {
      const rec = pendingById.get(f.client_id);
      if (rec) {
        pendingById.delete(f.client_id);
        const left = (pendingBuy.get(rec.mint) ?? 0) - rec.amount;
        if (left <= 0) pendingBuy.delete(rec.mint);
        else pendingBuy.set(rec.mint, left);
      }
    } else {
      pendingSell.delete(f.mint);
      if (f.status === 'filled' && !String(f.client_id).startsWith('_')) {
        const intent = intents.get(f.mint);
        if (intent) roundTrips += 1;
        intents.delete(f.mint);
      }
      if (String(f.client_id).startsWith('_')) intents.delete(f.mint);
    }
  }
  cash = Number(batch.account.cash_lamports);
  positions = new Map(
    (batch.account.positions ?? [])
      .filter((p: any) => Number(p.token_amount) > 0)
      .map((p: any) => [p.mint, { tokens: Number(p.token_amount), cost: Number(p.cost_lamports) }]),
  );
  // Any mint we hold without an intent (e.g. a fill landed after expiry)
  // gets a ride-style intent so it still has an exit rule.
  for (const mint of positions.keys()) {
    if (!intents.has(mint)) {
      const c = curves.get(mint);
      intents.set(mint, {
        kind: 'ride',
        t0: nowT,
        entryPrice: c ? price(c) : 0,
        accUntil: 0,
        target: 0,
        peakPnl: -9,
      });
    }
  }

  const touched = new Set<string>();
  for (const e of batch.events ?? []) {
    const t = Number(e.timestamp ?? nowT);
    if (t > nowT) nowT = t;
    if (startT < 0) startT = nowT;
    let c = curves.get(e.mint);
    if (!c) {
      c = { vq: 30 * LAMPORTS, vt: 1_073_000_000_000_000, real: 0, prevReal: 0, complete: false, hist: [] };
      curves.set(e.mint, c);
    }
    if (e.event === 'CreateEvent') {
      c.vq = Number(e.virtual_quote_reserves);
      c.vt = Number(e.virtual_token_reserves);
      c.real = 0;
    } else if (e.event === 'TradeEvent') {
      c.vq = Number(e.virtual_quote_reserves);
      c.vt = Number(e.virtual_token_reserves);
      c.real = Number(e.real_quote_reserves);
      const sol = Number(e.sol_amount) / LAMPORTS;
      c.hist.push({ t, sol: e.is_buy ? sol : -sol, user: e.is_buy ? e.user : null });
      while (c.hist.length > 0 && c.hist[0].t < nowT - 300) c.hist.shift();
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
    touched.add(e.mint);
  }
  if (startT < 0) startT = nowT;
  lastSlot = batch.slot;
  void lastSlot;

  const orders = decide(batch.slot);
  for (const mint of touched) {
    const c = curves.get(mint);
    if (c) c.prevReal = c.real;
  }
  process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === 'hello') {
    cash = Number(msg.capital.lamports);
    maxOpen = msg.caps.max_open_positions;
    maxOrders = msg.caps.max_orders_per_batch;
  } else if (msg.type === 'batch') {
    applyBatch(msg);
  } else if (msg.type === 'done') {
    rl.close();
  }
});
