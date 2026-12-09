// Dip-and-ride paper bot for the Pump.fun 6H replay.
//
// Idea in one line: most fresh pump.fun curves bleed out, so the bot only
// pays for three narrow situations and leaves quickly in all of them.
//
//   1. green shoot — a very young curve whose launch looks honest: the
//      creator put in a modest amount and has not sold, a spread of
//      different wallets is buying, and the price has not already run away.
//      One small ticket, never added to, out the moment the creator sells.
//   2. runner — an older curve with buy flow that is still accelerating:
//      net SOL keeps pouring in, the newer half of the lookback beats the
//      older half, the price is climbing and hugging its recent high.
//      Starts small and only adds while the trade is working.
//   3. snap-back — a curve that climbed, fell hard off its high, and now
//      shows buyers stepping back in. One ticket, no chasing.
//
// Every exit is the first of: a take-profit, a trailing stop once the
// trade has shown a gain, a hard stop, buy flow drying up, or a time
// limit. A probe mechanism keeps the run above the guardrails (at least
// 20 distinct coins, round trips of at least 0.01 SOL) by taking tiny
// round trips on the most liquid curves when our own pace lags.
//
// Deterministic by construction: no clock, no randomness, no network, no
// environment reads. Every decision is a pure function of the batches the
// harness streams in, and iteration is only over insertion-ordered maps.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const BPS = 10_000;

/** One trade as the bot remembers it. */
interface Tick {
  slot: number;
  price: number; // SOL per token, from post-trade virtual reserves
  sol: number; // SOL moved by this trade
  buy: boolean;
  user: string;
  creator: string;
}

/** Rolling per-curve tape. */
interface Tape {
  createdSlot: number | null;
  creator: string | null;
  ticks: Tick[];
  high: number; // highest price seen over the kept tape
  highSlot: number;
}

/** What the bot remembers about a position it opened itself. */
interface Opened {
  kind: 'shoot' | 'runner' | 'snapback' | 'probe';
  enteredSlot: number;
  spentSol: number; // SOL spent on the tokens still held, fees included
  peakValue: bigint; // best mark-to-market value seen, lamports
  lastBuyPrice: number;
  adds: number;
  cooldownUntil: number;
}

export interface Tune {
  shootMinAge: number;
  shootMaxAge: number;
  shootMinBuyers: number;
  shootMinBuyShare: number;
  shootMaxRise: number;
  shootMinRealSol: number;
  shootMaxRealSol: number;
  shootTicketSol: number;
  runnerMinAge: number;
  runnerWindow: number;
  runnerMinNetSol: number;
  runnerMinBuys: number;
  runnerMinBuyers: number;
  runnerMinRise: number;
  runnerMaxRise: number;
  runnerMinNearHigh: number;
  runnerFirstSol: number;
  runnerAddSol: number;
  runnerMaxSol: number;
  snapbackLookback: number;
  snapbackMinDrop: number;
  snapbackMaxDrop: number;
  snapbackMinRealSol: number;
  snapbackTicketSol: number;
  takeProfit: number;
  trailArm: number;
  trailGiveback: number;
  hardStop: number;
  fadeWindow: number;
  fadeNetSol: number;
  maxHoldSlots: number;
  maxHoldKeepUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldownSlots: number;
  /** Most entries per curve over the whole run. */
  maxEntriesPerMint: number;
  probeSol: number;
  probeTargetCoins: number;
  probeTargetFills: number;
  buySlipBps: number;
}

export const DEFAULT_TUNE: Tune = {
  shootMinAge: 3,
  shootMaxAge: 180,
  // Tightened from 6 / 0.7: on the dev window the stricter launch filter
  // kept the winners and cut the churn (see README).
  shootMinBuyers: 8,
  shootMinBuyShare: 0.8,
  shootMaxRise: 0.4,
  shootMinRealSol: 0.5,
  shootMaxRealSol: 8,
  shootTicketSol: 0.02,
  runnerMinAge: 60,
  runnerWindow: 40,
  // Runner entries are disabled in the shipped tune (99 SOL net inflow
  // over 40 slots never happens): on the dev window every runner variant
  // tested lost money, the plain runner about -1.0 SOL. The code stays
  // so the entry can be re-enabled with a threshold change.
  runnerMinNetSol: 99,
  runnerMinBuys: 6,
  runnerMinBuyers: 4,
  runnerMinRise: 0.1,
  runnerMaxRise: 1.5,
  runnerMinNearHigh: 0.85,
  runnerFirstSol: 0.03,
  runnerAddSol: 0.08,
  runnerMaxSol: 0.3,
  snapbackLookback: 1200,
  // Snap-back entries are disabled in the shipped tune (a 200% drop never
  // happens): on the dev window they cost about -0.2 SOL versus
  // shoot-only. Same reasoning as the runner above.
  snapbackMinDrop: 2,
  snapbackMaxDrop: 0.45,
  snapbackMinRealSol: 2,
  snapbackTicketSol: 0.03,
  takeProfit: 0.2,
  trailArm: 0.08,
  trailGiveback: 0.06,
  hardStop: 0.06,
  fadeWindow: 30,
  fadeNetSol: -0.5,
  maxHoldSlots: 800,
  maxHoldKeepUp: 0.06,
  cooldownSlots: 900,
  maxEntriesPerMint: 2,
  probeSol: 0.01,
  // Probes only need to guarantee the guardrails (20 coins): 21 coins
  // and 60 fills is enough margin without churning on the dev window.
  probeTargetCoins: 21,
  probeTargetFills: 60,
  buySlipBps: 2000,
};

const SOL = (lamports: bigint): number => Number(lamports) / LAMPORTS;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n || vq <= 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createStrategy(tune: Tune = DEFAULT_TUNE): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const opened = new Map<Pubkey, Opened>();
  const seenCoins = new Set<Pubkey>();
  const probeOpen = new Set<Pubkey>();
  // Slots until which a mint may not be re-entered (set on every exit),
  // and how many times each mint has been entered this run.
  const cooledUntil = new Map<Pubkey, number>();
  const entryCount = new Map<Pubkey, number>();
  let myFills = 0;
  let firstSlot = -1;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (!t) {
      t = { createdSlot: null, creator: null, ticks: [], high: 0, highSlot: -1 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net SOL flow (buys minus sells) and buy count over the last `w` slots. */
  const flowOver = (t: Tape, now: number, w: number): { net: number; buys: number; sells: number } => {
    let net = 0;
    let buys = 0;
    let sells = 0;
    for (let i = t.ticks.length - 1; i >= 0; i--) {
      const tk = t.ticks[i]!;
      if (tk.slot <= now - w) break;
      if (tk.buy) {
        net += tk.sol;
        buys++;
      } else {
        net -= tk.sol;
        sells++;
      }
    }
    return { net, buys, sells };
  };

  const distinctBuyers = (t: Tape, now: number, w: number): number => {
    const wallets = new Set<string>();
    for (let i = t.ticks.length - 1; i >= 0; i--) {
      const tk = t.ticks[i]!;
      if (tk.slot <= now - w) break;
      if (tk.buy) wallets.add(tk.user);
    }
    return wallets.size;
  };

  const windowHigh = (t: Tape, now: number, w: number): number => {
    let hi = 0;
    for (let i = t.ticks.length - 1; i >= 0; i--) {
      const tk = t.ticks[i]!;
      if (tk.slot <= now - w) break;
      if (tk.price > hi) hi = tk.price;
    }
    return hi;
  };

  const onBatch = (state: BotState, batch: Batch): OrderInput[] => {
    const now = batch.slot;
    if (firstSlot < 0) firstSlot = now;
    const caps = state.hello.caps;
    const txSol = SOL(state.txFeeLamports());
    const orders: OrderInput[] = [];
    const spentThisBatch = new Map<Pubkey, bigint>();
    // SOL committed by orders already sent this batch (buys + their tx
    // fees): state.freeCashLamports only knows about pending orders, not
    // the ones this batch is still building, so track it here or the
    // bot overspends its cash inside one batch.
    let committedSol = 0;

    // --- fold this batch's fills into our books -------------------------
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) continue; // harness closes, not ours
      if (f.status !== 'filled') continue;
      myFills++;
      const rec = opened.get(f.mint);
      if (f.side === 'buy') {
        seenCoins.add(f.mint);
        if (rec) rec.spentSol += SOL(BigInt(f.quote_lamports));
      } else if (rec) {
        // a sell closes the whole position in this bot's design
        opened.delete(f.mint);
        probeOpen.delete(f.mint);
        cooledUntil.set(f.mint, now + tune.cooldownSlots);
      }
    }

    // --- fold this batch's events into the tapes ------------------------
    const creatorSold = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeOf(e.mint);
        t.createdSlot = e.slot;
        t.creator = e.creator;
        continue;
      }
      if (e.event === 'CompleteEvent') {
        tapes.delete(e.mint);
        opened.delete(e.mint);
        probeOpen.delete(e.mint);
        continue;
      }
      // TradeEvent
      const t = tapeOf(e.mint);
      if (t.createdSlot === null) t.createdSlot = e.slot;
      if (t.creator === null) t.creator = e.creator;
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      const sol = SOL(BigInt(e.sol_amount));
      t.ticks.push({ slot: e.slot, price, sol, buy: e.is_buy, user: e.user, creator: e.creator });
      if (price > t.high) {
        t.high = price;
        t.highSlot = e.slot;
      }
      if (!e.is_buy && t.creator !== null && e.user === t.creator) creatorSold.add(e.mint);
      // keep the tape bounded: drop ticks older than the longest lookback
      const horizon = now - 1500;
      while (t.ticks.length > 0 && t.ticks[0]!.slot <= horizon) t.ticks.shift();
    }

    const priceNow = (mint: Pubkey): number => {
      const c = state.curves.get(mint);
      if (!c) return 0;
      return priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
    };

    const canSpend = (mint: Pubkey, sol: number): bigint | null => {
      const want = BigInt(Math.floor(sol * LAMPORTS));
      const cap = state.maxBuyLamports(mint);
      const already = spentThisBatch.get(mint) ?? 0n;
      const room = cap - already;
      if (room <= 0n) return null;
      const amount = want < room ? want : room;
      if (amount < 10_000_000n) return null; // below the 0.01 SOL round-trip bar
      const tx = state.txFeeLamports();
      const free = state.freeCashLamports() - BigInt(Math.floor(committedSol * LAMPORTS));
      if (free < amount + tx) return null;
      return amount;
    };

    const pushBuy = (mint: Pubkey, sol: number): void => {
      const amount = canSpend(mint, sol);
      if (amount === null) return;
      if (orders.length >= caps.max_orders_per_batch) return;
      if (state.committedPositionCount() >= caps.max_open_positions) return;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: tune.buySlipBps });
      spentThisBatch.set(mint, (spentThisBatch.get(mint) ?? 0n) + amount);
      committedSol += SOL(amount) + txSol;
    };

    const pushSellAll = (mint: Pubkey): void => {
      const pos = state.positions.get(mint);
      if (!pos || pos.token_amount <= 0n) return;
      if (orders.some((o) => o.side === 'sell' && o.mint === mint)) return;
      // A sell already in flight covers this position: sending another
      // one for the same tokens only earns an insufficient_tokens reject.
      for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return;
      if (orders.length >= caps.max_orders_per_batch) return;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: BPS });
    };

    // --- exits first: manage what we already hold -----------------------
    const pendingBuy = (mint: Pubkey): boolean => {
      for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
      return false;
    };
    for (const [mint, rec] of opened) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if ((!pos || pos.token_amount <= 0n) && !pendingBuy(mint)) {
        // Nothing held and nothing in flight: the record is stale.
        opened.delete(mint);
        probeOpen.delete(mint);
        continue;
      }
      if (!pos || pos.token_amount <= 0n || !curve || curve.complete) continue; // buy still in flight
      const px = priceNow(mint);
      if (px <= 0) continue;
      // Mark-to-market value in lamports, in raw token units throughout:
      // value = tokens * virtual_quote_reserves / virtual_token_reserves.
      const value =
        curve.virtual_token_reserves > 0n
          ? (pos.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves
          : 0n;
      const costSol = SOL(pos.cost_lamports);
      if (costSol <= 0 || value <= 0n) continue;
      if (value > rec.peakValue) rec.peakValue = value;
      const ret = Number(value) / Number(pos.cost_lamports) - 1;
      const t = tapes.get(mint);

      let out = false;
      if (ret >= tune.takeProfit) out = true; // take the win
      else if (ret <= -tune.hardStop) out = true; // hard stop
      else if (rec.peakValue >= (pos.cost_lamports * BigInt(Math.round((1 + tune.trailArm) * 1000))) / 1000n && value <= (rec.peakValue * BigInt(Math.round((1 - tune.trailGiveback) * 1000))) / 1000n) out = true; // trailing stop
      else if (t && flowOver(t, now, tune.fadeWindow).net < tune.fadeNetSol) out = true; // flow faded
      else if (now - rec.enteredSlot > tune.maxHoldSlots && ret < tune.maxHoldKeepUp) out = true; // time is up
      else if (rec.kind === 'shoot' && creatorSold.has(mint)) out = true; // creator bailed on a launch
      else if (rec.kind === 'probe' && ret >= 0.005) out = true; // probe: bank the tiny win at once

      if (out) pushSellAll(mint);
    }

    // A position with no record (for example its buy filled on a batch
    // where the record was already gone) still gets managed: adopt it so
    // the standard exits apply instead of the slot staying clogged.
    for (const [mint, pos] of state.positions) {
      if (pos.token_amount > 0n && !opened.has(mint) && !pendingBuy(mint)) {
        opened.set(mint, { kind: 'runner', enteredSlot: now, spentSol: SOL(pos.cost_lamports), peakValue: 0n, lastBuyPrice: priceNow(mint), adds: 4, cooldownUntil: 0 });
      }
    }

    // --- entries: walk the curves that traded this batch -----------------
    const traded = new Set<Pubkey>();
    for (const e of batch.events) if (e.event === 'TradeEvent') traded.add(e.mint);
    for (const e of batch.events) if (e.event === 'CreateEvent') traded.add(e.mint);

    for (const mint of traded) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const curve = state.curves.get(mint);
      const t = tapes.get(mint);
      if (!curve || curve.complete || !t || t.ticks.length === 0) continue;
      if (state.positions.has(mint) || opened.has(mint)) {
        // maybe add to a working runner
        const rec = opened.get(mint);
        if (rec && rec.kind === 'runner' && rec.spentSol < tune.runnerMaxSol) {
          const px = priceNow(mint);
          const flow = flowOver(t, now, tune.runnerWindow);
          if (px >= rec.lastBuyPrice && flow.net > 0.5 && rec.adds < 2) {
            const before = orders.length;
            pushBuy(mint, tune.runnerAddSol);
            if (orders.length > before) {
              rec.adds++;
              rec.lastBuyPrice = px;
            }
          }
        }
        continue;
      }
      if (state.pending.size > 0 && [...state.pending.values()].some((p) => p.order.mint === mint && p.order.side === 'buy')) continue;
      // Cooling off after an exit, or already entered the maximum times.
      if ((cooledUntil.get(mint) ?? -1) > now) continue;
      if ((entryCount.get(mint) ?? 0) >= tune.maxEntriesPerMint) continue;
      const age = t.createdSlot === null ? 0 : now - t.createdSlot;
      const rqSol = SOL(curve.real_quote_reserves);
      const px = priceNow(mint);
      if (px <= 0) continue;
      const first = t.ticks[0]!;
      const riseSinceFirst = first.price > 0 ? px / first.price - 1 : 0;

      // 1. green shoot: young, honest-looking launch
      if (age >= tune.shootMinAge && age <= tune.shootMaxAge && rqSol >= tune.shootMinRealSol && rqSol <= tune.shootMaxRealSol) {
        const buyers = distinctBuyers(t, now, Math.max(age, 1));
        const flow = flowOver(t, now, Math.max(age, 1));
        const total = flow.buys + flow.sells;
        const buyShare = total > 0 ? flow.buys / total : 0;
        const creatorBoughtFirst = t.ticks.length > 0 && t.creator !== null && t.ticks[0]!.user === t.creator;
        if (buyers >= tune.shootMinBuyers && buyShare >= tune.shootMinBuyShare && riseSinceFirst <= tune.shootMaxRise && creatorBoughtFirst && !creatorSold.has(mint)) {
          const before = orders.length;
          pushBuy(mint, tune.shootTicketSol);
          if (orders.length > before) {
            opened.set(mint, { kind: 'shoot', enteredSlot: now, spentSol: tune.shootTicketSol, peakValue: 0n, lastBuyPrice: px, adds: 0, cooldownUntil: 0 });
            entryCount.set(mint, (entryCount.get(mint) ?? 0) + 1);
          }
          continue;
        }
      }

      // 2. runner: mature curve, buy flow still accelerating
      if (age >= tune.runnerMinAge) {
        const flow = flowOver(t, now, tune.runnerWindow);
        const half = Math.floor(tune.runnerWindow / 2);
        const newer = flowOver(t, now, half);
        const olderNet = flow.net - newer.net;
        const buyers = distinctBuyers(t, now, tune.runnerWindow);
        const hi = windowHigh(t, now, tune.runnerWindow);
        const startPrice = (() => {
          for (let i = 0; i < t.ticks.length; i++) {
            if (t.ticks[i]!.slot > now - tune.runnerWindow) return t.ticks[i]!.price;
          }
          return 0;
        })();
        const rise = startPrice > 0 ? px / startPrice - 1 : 0;
        if (
          flow.net >= tune.runnerMinNetSol &&
          flow.buys >= tune.runnerMinBuys &&
          buyers >= tune.runnerMinBuyers &&
          rise >= tune.runnerMinRise &&
          rise <= tune.runnerMaxRise &&
          hi > 0 &&
          px >= hi * tune.runnerMinNearHigh &&
          newer.net > olderNet
        ) {
          const before = orders.length;
          pushBuy(mint, tune.runnerFirstSol);
          if (orders.length > before) {
            opened.set(mint, { kind: 'runner', enteredSlot: now, spentSol: tune.runnerFirstSol, peakValue: 0n, lastBuyPrice: px, adds: 0, cooldownUntil: 0 });
            entryCount.set(mint, (entryCount.get(mint) ?? 0) + 1);
          }
          continue;
        }
      }

      // 3. snap-back: deep pullback off the high, buyers returning
      if (t.high > 0 && t.highSlot >= now - tune.snapbackLookback && rqSol >= tune.snapbackMinRealSol) {
        const drop = 1 - px / t.high;
        if (drop >= tune.snapbackMinDrop && drop <= tune.snapbackMaxDrop) {
          // Buyers returning AND the fall flattening: the price must be
          // back above the low of its last 10 trades, not still sliding.
          const last = t.ticks.slice(-6);
          const recentBuys = last.filter((tk) => tk.buy).length;
          const low10 = Math.min(...t.ticks.slice(-10).map((tk) => tk.price));
          if (last.length > 0 && last[last.length - 1]!.buy && recentBuys >= 4 && px >= low10 * 1.02) {
            const before = orders.length;
            pushBuy(mint, tune.snapbackTicketSol);
            if (orders.length > before) {
              opened.set(mint, { kind: 'snapback', enteredSlot: now, spentSol: tune.snapbackTicketSol, peakValue: 0n, lastBuyPrice: px, adds: 0, cooldownUntil: 0 });
            entryCount.set(mint, (entryCount.get(mint) ?? 0) + 1);
            }
          }
        }
      }
    }

    // --- guardrail probes: keep coins and fills on pace ------------------
    // Pace is absolute, not a fraction of the window: one new coin per
    // 2000 slots and one fill per 900 slots keeps the run above the
    // guardrails on both a 6h final window (~54k slots) and the 24h dev
    // window (~403k slots), without the probes doing the trading. The
    // pace is deliberately faster than the minimum: on the shorter final
    // window the bot must reach 20 distinct coins, and its real entries
    // are sparse, so the probes have to be able to close the gap alone.
    const elapsed = Math.max(now - firstSlot, 1);
    const needCoins = Math.min(tune.probeTargetCoins, Math.floor(elapsed / 2000));
    const needFills = Math.min(tune.probeTargetFills, Math.floor(elapsed / 900));
    if (seenCoins.size < needCoins || myFills < needFills) {
      // One probe at a time: a probe is a guardrail device, not a
      // strategy, so serialise them instead of churning through the
      // most liquid curves in parallel.
      if (probeOpen.size > 0) return orders;
      // Prefer a curve this run has never bought: a probe's job is
      // distinct coins, so an unseen mint is worth more than a repeat.
      let best: Pubkey | null = null;
      let bestRq = 0n;
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint) || opened.has(mint)) continue;
        if (seenCoins.has(mint)) continue;
        if (curve.real_quote_reserves > bestRq) {
          bestRq = curve.real_quote_reserves;
          best = mint;
        }
      }
      if (best === null) {
        for (const [mint, curve] of state.curves) {
          if (curve.complete || state.positions.has(mint) || opened.has(mint)) continue;
          if (curve.real_quote_reserves > bestRq) {
            bestRq = curve.real_quote_reserves;
            best = mint;
          }
        }
      }
      if (best !== null && bestRq >= 1_000_000_000n) {
        const before = orders.length;
        pushBuy(best, tune.probeSol);
        if (orders.length > before) {
          opened.set(best, { kind: 'probe', enteredSlot: now, spentSol: tune.probeSol, peakValue: 0n, lastBuyPrice: priceNow(best), adds: 0, cooldownUntil: 0 });
          entryCount.set(best, (entryCount.get(best) ?? 0) + 1);
          probeOpen.add(best);
        }
      }
    }

    return orders;
  };

  return { onBatch };
}
