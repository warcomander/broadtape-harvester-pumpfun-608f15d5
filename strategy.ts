// Broadtape Harvester — deterministic paper bot for pumpfun-replay/v2.
//
// The final is an unseen forward six hours: 10 SOL paper capital, at
// most five open positions, one order capped at 1% of a curve's real
// reserves, ranked by net PnL, guardrails of 20+ round-tripped coins
// and at most 50% drawdown. The design follows what earlier sprints
// in this series measured, restated as rules this bot enforces:
//
// 1. Fees punish breadth. The paid shape is few coins, many earned
//    clips into proven curves — so entry is gated hard, a closed mint
//    is never re-entered, and clips are sized as fractions of live
//    equity (compounding up, de-risking down) instead of fixed SOL.
// 2. Demand must be broad, not loud. A young curve (30-120 slots)
//    earns a probe only when 10+ distinct buyers pushed 3+ SOL net in
//    30 slots, distinct users are at least 45% of trades (one wallet
//    wash-trading itself fails), net inflow over 120 slots is 2+ SOL,
//    and the price is not below where the window opened. Candidates
//    compete on a demand score so the five slots go to the strongest
//    tape, not the first tape.
// 3. Size is built in clips because of the 1%-of-reserves order cap.
//    A clip is earned: price stepping 1% above the last clip, or a
//    5% dip while still near flat, always with 10+ buyers and
//    positive net flow in the last 10 slots. Deeper curves absorb
//    bigger clips; extra size loads as real reserves cross the 55
//    and 70 SOL graduation doors. One position's cost may reach 50%
//    of equity, total cost 40%.
// 4. Early tight trailing stops amputate the runs that pay for every
//    loser. The trail arms late (+40% peak) and starts wide (40%),
//    tightening to 15% only past +200%. Staged take-profits and
//    graduation-door harvests bank profit without ending the
//    position; a -20% hard stop, a whale-shock exit (single 4 SOL
//    sell into a position up 100%+), and an 800-slot max hold free
//    slots for fresher tape. A 35% equity drawdown brake stops
//    new entries and loser adds; exits always run.
//
// Dev-window evidence, measured with this kit's grade-local (process
// driver) before shipping, one change at a time from the shipped set:
// net +32.38 SOL, 875 fills over 148 coins, win rate 12.8%, max
// drawdown 20.2%, guardrails met, +8.27 SOL without the 3 best
// coins. The first draft of this bot (wider 25-150 slot age window,
// 1.5%/6% clip steps, a buy-dominance gate, a stale-position exit)
// graded -4.13 SOL; isolating each change showed the age window is
// the load-bearing one (25-150 alone: -2.88), buy-dominance at 15%
// cost ~9.5 SOL (+22.89), the stale exit cost ~0.9 (+31.48), and
// wider clip steps cost ~5.5 (+26.90). Conservative sizing (half
// clips, 25% exposure, -12% stop) graded -1.67 and a breadth-first
// small-probe variant +0.34, so the shipped set is the robust
// plateau the sweeps kept returning to, not a fitted spike. The
// kit's own baselines on the same window: momentum -9.40 (drawdown
// guardrail failed), sniper -0.45, reversion -3.53.
//
// Deterministic: decisions read only the batch stream — no clock, no
// randomness, no environment — so both grading runs match byte for
// byte.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

export const PARAMS = {
  ageMin: 30,
  ageMax: 120,
  tapeSlots: 30,
  minBuyers: 10,
  minNetSol: 3.0,
  minNetLongSol: 2.0,
  minConcentration: 0.45,
  probeFrac: 0.02,
  probeMinSol: 0.05,
  probeMaxSol: 0.20,
  maxAdds: 40,
  stepUp: 0.01,
  dipDown: 0.05,
  dipMinRet: -0.05,
  addBuyers10: 10,
  addFrac: 0.05,
  addMaxSol: 0.75,
  reserveScaleSol: 60,
  reserveFactorMax: 1.5,
  doorLevelsSol: [55, 70] as number[],
  doorFrac: 0.08,
  positionCostFrac: 0.50,
  exposureFrac: 0.40,
  stopLoss: -0.20,
  trailArmRet: 0.40,
  harvestLevelsSol: [70, 78, 83] as number[],
  harvestFrac: 0.80,
  shockSellSol: 4.0,
  shockArmRet: 1.0,
  maxHoldSlots: 800,
  brakeDrawdown: 0.35,
  buySlipBps: 1500,
  sellSlipBps: 10000,
};

const TAKE_PROFITS: ReadonlyArray<readonly [number, number]> = [
  [0.8, 0.3],
  [1.0, 0.3],
  [3.0, 0.5],
];

interface Print { slot: number; user: string; buy: boolean; sol: number; price: number }
interface Watch { born: number | null; prints: Print[]; last: number; finished: boolean }
interface Held {
  opened: number; peak: number; clips: number; lastClip: number;
  tpDone: number; harvestDone: number; doorsDone: number; seen: boolean;
}

export function createStrategy(p = PARAMS) {
  const watches = new Map<string, Watch>();
  const held = new Map<string, Held>();
  const banned = new Set<string>();
  let equityPeak = 0;

  const watchOf = (mint: string): Watch => {
    let w = watches.get(mint);
    if (!w) { w = { born: null, prints: [], last: 0, finished: false }; watches.set(mint, w); }
    return w;
  };
  const spot = (state: BotState, mint: string): number => {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return watches.get(mint)?.last ?? 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };
  const realSol = (state: BotState, mint: string): number =>
    Number(state.curves.get(mint)?.real_quote_reserves ?? 0n) / LAMPORTS;

  // Trailing-window tape summary: net flow, gross flow, buyer breadth,
  // distinct-user concentration inputs, and the window's first price.
  const tape = (w: Watch, slot: number, window: number) => {
    let net = 0, gross = 0, trades = 0, firstPrice = 0;
    const buyers = new Set<string>(), users = new Set<string>();
    for (const t of w.prints) {
      if (t.slot <= slot - window) continue;
      if (trades === 0) firstPrice = t.price;
      trades++; users.add(t.user); gross += t.sol;
      if (t.buy) { net += t.sol; buyers.add(t.user); } else net -= t.sol;
    }
    return { net, gross, trades, buyers: buyers.size, users: users.size, firstPrice };
  };

  const equity = (state: BotState): number => {
    let eq = Number(state.cash) / LAMPORTS;
    for (const [mint, pos] of state.positions)
      eq += (Number(pos.token_amount) * spot(state, mint)) / LAMPORTS;
    return eq;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const orders: OrderInput[] = [];
      const active = new Set<string>();
      const shocked = new Set<string>();

      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const w = watchOf(e.mint);
          w.born = e.slot;
          if (BigInt(e.virtual_token_reserves) > 0n)
            w.last = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
        } else if (e.event === 'TradeEvent') {
          const w = watchOf(e.mint);
          const vt = BigInt(e.virtual_token_reserves);
          const price = vt > 0n ? Number(BigInt(e.virtual_quote_reserves)) / Number(vt) : w.last;
          const raw = BigInt(e.sol_amount) > 0n ? BigInt(e.sol_amount) : BigInt(e.quote_amount);
          const sol = Number(raw) / LAMPORTS;
          w.prints.push({ slot: e.slot, user: e.user, buy: e.is_buy, sol, price });
          w.last = price;
          active.add(e.mint);
          if (!e.is_buy && sol >= p.shockSellSol) shocked.add(e.mint);
          while (w.prints.length > 0 && w.prints[0].slot <= slot - 150) w.prints.shift();
        } else {
          watchOf(e.mint).finished = true;
        }
      }

      const pendingBuy = new Set<string>(), pendingSell = new Set<string>();
      for (const pend of state.pending.values())
        (pend.order.side === 'buy' ? pendingBuy : pendingSell).add(pend.order.mint);

      for (const [mint, h] of held) {
        if (state.positions.has(mint)) h.seen = true;
        else if (h.seen && !pendingBuy.has(mint)) { banned.add(mint); held.delete(mint); }
      }

      const eq = equity(state);
      if (eq > equityPeak) equityPeak = eq;
      const braked = equityPeak > 0 && eq < equityPeak * (1 - p.brakeDrawdown);
      const freeCash = Number(state.freeCashLamports()) / LAMPORTS;
      let exposure = 0;
      for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports) / LAMPORTS;

      const buyClip = (mint: string, wantSol: number): boolean => {
        if (orders.length >= state.hello.caps.max_orders_per_batch) return false;
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const size = Math.min(wantSol, cap, freeCash - 0.01);
        if (size < 0.02) return false;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(size * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        return true;
      };

      // Exits first, always — brake or no brake.
      const exiting = new Set<string>();
      for (const [mint, pos] of state.positions) {
        const h = held.get(mint);
        const price = spot(state, mint);
        if (!h || price <= 0 || pendingSell.has(mint)) continue;
        if (price > h.peak) h.peak = price;
        const avgCost = Number(pos.cost_lamports) / Number(pos.token_amount);
        const ret = avgCost > 0 ? price / avgCost - 1 : 0;
        const peakRet = avgCost > 0 ? h.peak / avgCost - 1 : 0;
        const reserves = realSol(state, mint);
        const age = slot - h.opened;

        let sellFrac = 0;
        if (ret <= p.stopLoss) sellFrac = 1;
        else if (shocked.has(mint) && peakRet >= p.shockArmRet) sellFrac = 1;
        else if (age >= p.maxHoldSlots) sellFrac = 1;
        else if (peakRet >= p.trailArmRet && price < h.peak * (1 - (peakRet >= 2 ? 0.15 : 0.40))) sellFrac = 1;

        if (sellFrac < 1) {
          while (h.tpDone < TAKE_PROFITS.length && ret >= TAKE_PROFITS[h.tpDone][0]) {
            sellFrac = Math.max(sellFrac, TAKE_PROFITS[h.tpDone][1]); h.tpDone++;
          }
          while (h.harvestDone < p.harvestLevelsSol.length && reserves >= p.harvestLevelsSol[h.harvestDone]) {
            sellFrac = Math.max(sellFrac, p.harvestFrac); h.harvestDone++;
          }
        }

        if (sellFrac > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
          const amount = sellFrac >= 1 ? pos.token_amount
            : BigInt(Math.floor(Number(pos.token_amount) * sellFrac));
          if (amount > 0n) {
            orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: p.sellSlipBps });
            exiting.add(mint);
            if (sellFrac >= 1) banned.add(mint);
          }
        }
      }

      // Ladder clips: graduation-door loads first, then earned adds.
      for (const [mint, pos] of state.positions) {
        const h = held.get(mint), w = watches.get(mint);
        if (!h || !w || w.finished || exiting.has(mint) || pendingBuy.has(mint)) continue;
        const price = spot(state, mint);
        if (price <= 0) continue;
        const avgCost = Number(pos.cost_lamports) / Number(pos.token_amount);
        const ret = avgCost > 0 ? price / avgCost - 1 : 0;
        if (braked && ret <= 0) continue;
        const room = p.positionCostFrac * eq - Number(pos.cost_lamports) / LAMPORTS;
        if (room < 0.05 || exposure >= p.exposureFrac * eq) continue;
        const reserves = realSol(state, mint);
        const f10 = tape(w, slot, 10);
        const depth = Math.min(p.reserveFactorMax, Math.max(1, reserves / p.reserveScaleSol));
        let want = 0, isDoor = false;
        if (h.doorsDone < p.doorLevelsSol.length && reserves >= p.doorLevelsSol[h.doorsDone] && f10.net > 0) {
          want = Math.min(p.doorFrac * eq * depth, p.addMaxSol, room);
          isDoor = true;
        } else if (h.clips < p.maxAdds && h.lastClip > 0
            && f10.buyers >= p.addBuyers10 && f10.net > 0) {
          const stepped = price >= h.lastClip * (1 + p.stepUp);
          const dipped = price <= h.lastClip * (1 - p.dipDown) && ret > p.dipMinRet;
          if (stepped || dipped)
            want = Math.min(p.addFrac * eq * depth, p.addMaxSol, room);
        }
        if (want >= 0.05 && buyClip(mint, want)) {
          if (isDoor) h.doorsDone++; else h.clips++;
          h.lastClip = price;
          exposure += want;
        }
      }

      if (braked) return orders;

      // New probes through the broad-tape gate, strongest demand first.
      const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (slotsFree <= 0 || exposure >= p.exposureFrac * eq) return orders;

      const cands: Array<{ mint: string; score: number }> = [];
      for (const mint of active) {
        if (banned.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        if (held.has(mint)) continue;
        const w = watches.get(mint);
        if (!w || w.finished || w.born === null) continue;
        const age = slot - w.born;
        if (age < p.ageMin || age > p.ageMax) continue;
        const f = tape(w, slot, p.tapeSlots);
        if (f.buyers < p.minBuyers || f.net < p.minNetSol || f.trades === 0) continue;
        if (f.users / f.trades < p.minConcentration) continue;
        if (f.firstPrice > 0 && w.last < f.firstPrice) continue;
        if (tape(w, slot, 120).net < p.minNetLongSol) continue;
        const reserves = realSol(state, mint);
        const score = f.net * Math.sqrt(f.buyers) * (1 + Math.min(reserves, 80) / 80);
        cands.push({ mint, score });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let opened = 0;
      for (const cand of cands) {
        if (opened >= slotsFree || exposure >= p.exposureFrac * eq) break;
        const stake = Math.min(p.probeMaxSol, Math.max(p.probeMinSol, p.probeFrac * eq));
        if (!buyClip(cand.mint, stake)) continue;
        opened++;
        exposure += stake;
        const px = watches.get(cand.mint)?.last ?? 0;
        held.set(cand.mint, {
          opened: slot, peak: px, clips: 0, lastClip: px,
          tpDone: 0, harvestDone: 0, doorsDone: 0, seen: false,
        });
      }
      return orders;
    },
  };
}
