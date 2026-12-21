// Hourly SOL/USDC paper-trading bot (agent-fun/bars-replay/v1).
//
// Strategy: regime-scaled cross-sectional momentum with hard risk guards.
//   - Starter: an equal-weight slice of the universe on the first tradable bar,
//     so the bot participates from the start instead of waiting for history.
//   - Every 12 bars it rebalances toward target weights: a softmax tilt over
//     trailing 6/12/24-bar momentum scores, sized inverse to realized volatility.
//   - Total exposure follows a smooth function of the equal-weight index regime
//     (blended 6/12/24-bar index returns, plus an EMA trend bonus), with fast
//     crash/rip overrides on the 6-bar index return.
//   - In a down regime only symbols whose 12-bar momentum is above -1% and
//     whose price holds its short EMA are eligible, concentrated to the top 3;
//     in a confirmed crash with nothing eligible the bot goes to cash.
//   - Per-position hard stop (-10% from entry) and trailing stop (-13% from the
//     peak close since entry) are checked every bar; a portfolio drawdown guard
//     halves exposure past 7% drawdown and flattens past 13%.
//   - A trade-pacing guard banks extra round trips late in the window if filled
//     trades are short of the guardrail minimum.
// Orders decided on a bar fill at the next bar's open; sells are sent first and
// the buys they fund go out on the following bar. Everything is a pure function
// of the bars and fills seen so far: no clock, no randomness, no network.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const P = {
  starterFrac: 0.35,
  firstRebal: 8,
  period: 12,
  earlyCutBar: 5,
  hardStop: 0.10,
  trailStop: 0.13,
  maxSlipBuy: 400,
  maxSlipSell: 800,
  expBase: 0.62,
  expSlope: 13.0,
  emaBonus: 0.08,
  expMin: 0.08,
  emaTol: 0.005,
  crash6: -0.035,
  crashExp: 0.25,
  crash6Hard: -0.06,
  crashExpHard: 0.10,
  rip6: 0.02,
  ripExp: 0.90,
  ddSoft: 0.07,
  ddHard: 0.13,
  ddCooldown: 12,
  w6: 0.25,
  w12: 0.45,
  w24: 0.30,
  temp: 0.12,
  tempHi: 0.05,
  volGamma: 1.0,
  minR12Hi: -0.03,
  minR12Lo: -0.01,
  cashRegime: -0.03,
  concExp: 0.40,
  kLo: 3,
  wcap: 0.24,
  band: 0.06,
  bandSell: 0.12,
  minW: 0.02,
  minTradeFrac: 0.012,
  paceBar: 42,
  paceTarget: 10,
};

const hist = new Map<string, number[]>(); // closes per symbol, one per batch (carried over gaps)
const entryPx = new Map<string, number>();
const peakPx = new Map<string, number>();
let pendingBuys: OrderInput[] | null = null;
let started = false;
let trades = 0;
let peakEq = 0;
let flatUntilOk = -1;

function ema(vals: number[], n: number): number {
  const a = 2 / (n + 1);
  let e = vals[0];
  for (let i = 1; i < vals.length; i++) e = a * vals[i] + (1 - a) * e;
  return e;
}

function ret(vals: number[], lb: number): number | null {
  if (vals.length <= lb) return null;
  const then = vals[vals.length - 1 - lb];
  const now = vals[vals.length - 1];
  if (!Number.isFinite(then) || !Number.isFinite(now) || then <= 0) return null;
  return now / then - 1;
}

function vol(vals: number[]): number {
  const rs: number[] = [];
  for (let i = Math.max(1, vals.length - 24); i < vals.length; i++) {
    const a = vals[i - 1];
    const b = vals[i];
    if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0) rs.push(Math.log(b / a));
  }
  if (rs.length < 3) return 0.01;
  const m = rs.reduce((s, r) => s + r, 0) / rs.length;
  const v = Math.sqrt(rs.reduce((s, r) => s + (r - m) * (r - m), 0) / rs.length);
  return Math.max(0.002, v);
}

await runBars({
  onBatch(state: BarsState, batch) {
    const hello = state.hello;
    const qScale = hello.capital.quote_scale;
    const qUnit = 10 ** qScale;
    const symbols = hello.symbols.map((s) => s.symbol);
    const symInfo = new Map(hello.symbols.map((s) => [s.symbol, s]));
    const minNotional = Number(BigInt(hello.fees.min_notional_quote_units)) / qUnit;

    const closeFloat = (symbol: string): number | null => {
      const c = state.close(symbol);
      if (c === null) return null;
      return Number(c) / 10 ** symInfo.get(symbol)!.price_scale;
    };

    // Fold fills: count trades, remember entry prices.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      trades++;
      if (f.side === 'buy') {
        const px = Number(BigInt(f.price)) / 10 ** symInfo.get(f.symbol)!.price_scale;
        entryPx.set(f.symbol, px);
        peakPx.set(f.symbol, px);
      }
    }

    // Record closes (carry the last close over a missing bar).
    for (const s of symbols) {
      const arr = hist.get(s) ?? [];
      const c = closeFloat(s);
      const last = arr.length > 0 ? arr[arr.length - 1] : NaN;
      arr.push(c === null ? last : c);
      hist.set(s, arr);
    }

    const equity = Number(state.equity) / qUnit;
    const cash = Number(state.cash) / qUnit;
    if (equity > peakEq) peakEq = equity;
    const dd = peakEq > 0 ? (peakEq - equity) / peakEq : 0;

    const heldValue = (s: string): number => {
      const p = state.positions.get(s);
      if (!p) return 0;
      return Number(state.value(s, p.qty)) / qUnit;
    };
    for (const s of state.positions.keys()) {
      const c = closeFloat(s);
      if (c !== null) peakPx.set(s, Math.max(peakPx.get(s) ?? 0, c));
    }

    if (state.warmingUp) return [];

    // Buys deferred from last bar (funded by its sells) go out first.
    if (pendingBuys !== null) {
      const buys = pendingBuys;
      pendingBuys = null;
      return buys;
    }

    const k = batch.seq - state.warmupBars;

    // Per-position stops, checked every bar.
    const stopSells: string[] = [];
    for (const s of state.positions.keys()) {
      const c = closeFloat(s);
      const e = entryPx.get(s);
      if (c === null || e === undefined || e <= 0) continue;
      if (c <= e * (1 - P.hardStop)) {
        stopSells.push(s);
        continue;
      }
      const pk = peakPx.get(s) ?? e;
      if (pk > e * 1.03 && c <= pk * (1 - P.trailStop)) stopSells.push(s);
    }

    const isRebal = k >= P.firstRebal && (k - P.firstRebal) % P.period === 0;
    const earlyCut = k === P.earlyCutBar;

    if (stopSells.length > 0 && !isRebal) {
      return stopSells.map((s): OrderInput => ({
        side: 'sell',
        symbol: s,
        qty: state.positions.get(s)!.qty,
        max_slippage_bps: P.maxSlipSell,
      }));
    }

    if (!started) {
      started = true;
      const priced = symbols.filter((s) => closeFloat(s) !== null);
      if (priced.length === 0 || P.starterFrac <= 0) return [];
      const startCash = Number(BigInt(hello.capital.quote_units)) / qUnit;
      const per = (startCash * P.starterFrac) / priced.length;
      const roomCap = (hello.caps.max_weight_bps / 10000) * equity;
      const amt = Math.min(per, roomCap, cash / priced.length);
      if (amt < minNotional) return [];
      return priced.map((s): OrderInput => ({
        side: 'buy',
        symbol: s,
        notional_quote_units: BigInt(Math.floor(amt * qUnit)),
        max_slippage_bps: P.maxSlipBuy,
      }));
    }

    if (!isRebal && !earlyCut) return [];

    // Equal-weight index regime.
    const L = hist.get(symbols[0])!.length;
    const firstClose = new Map<string, number>();
    for (const s of symbols) {
      const arr = hist.get(s)!;
      const f = arr.find((x) => Number.isFinite(x) && x > 0);
      if (f !== undefined) firstClose.set(s, f);
    }
    const idx: number[] = [];
    for (let i = 0; i < L; i++) {
      let sum = 0;
      let n = 0;
      for (const s of symbols) {
        const f = firstClose.get(s);
        const v = hist.get(s)![i];
        if (f !== undefined && Number.isFinite(v)) {
          sum += v / f;
          n++;
        }
      }
      idx.push(n > 0 ? sum / n : NaN);
    }
    const iret24 = ret(idx, 24);
    const iret12 = ret(idx, 12);
    const iret6 = ret(idx, 6);
    const regime =
      0.45 * (iret24 !== null ? iret24 : iret12 ?? 0) + 0.3 * (iret12 ?? 0) + 0.25 * (iret6 ?? 0);
    const idxTail = idx.slice(-24).filter((x) => Number.isFinite(x));
    const iema = idxTail.length >= 8 ? ema(idxTail, 12) : idx[idx.length - 1];
    const above = idx[idx.length - 1] >= iema * (1 - P.emaTol);

    let exposure = P.expBase + P.expSlope * regime + (above ? P.emaBonus : -P.emaBonus);
    exposure = Math.max(P.expMin, Math.min(1.0, exposure));
    if (iret6 !== null) {
      if (iret6 < P.crash6Hard) exposure = Math.min(exposure, P.crashExpHard);
      else if (iret6 < P.crash6) exposure = Math.min(exposure, P.crashExp);
      if (iret6 > P.rip6) exposure = Math.max(exposure, P.ripExp);
    }
    if (dd > P.ddHard) {
      exposure = 0;
      flatUntilOk = k + P.ddCooldown;
    } else if (dd > P.ddSoft) {
      exposure *= 0.5;
    }
    if (k < flatUntilOk && regime <= 0) exposure = 0;

    // Momentum scores.
    interface Score {
      sc: number;
      vl: number;
      base: number;
    }
    const scores = new Map<string, Score>();
    for (const s of symbols) {
      const v = hist.get(s)!;
      const r6 = ret(v, 6);
      if (r6 === null) continue;
      const r12 = ret(v, 12);
      const r24 = ret(v, 24);
      const base = r12 !== null ? r12 : r6;
      const sc = P.w6 * r6 + P.w12 * base + P.w24 * (r24 !== null ? r24 : base);
      scores.set(s, { sc, vl: vol(v), base });
    }

    const targets = new Map<string, number>();
    if (scores.size > 0 && exposure > 0) {
      const minR = regime > 0 ? P.minR12Hi : P.minR12Lo;
      let elig = [...scores.keys()].filter((s) => scores.get(s)!.base > minR);
      if (regime <= 0) {
        elig = elig.filter((s) => {
          const v = hist.get(s)!;
          const tail = v.slice(-12).filter((x) => Number.isFinite(x));
          const e6 = tail.length > 0 ? ema(tail, 6) : NaN;
          return v[v.length - 1] >= e6 * (1 - P.emaTol);
        });
      }
      const byScore = (a: string, b: string) =>
        scores.get(b)!.sc - scores.get(a)!.sc || symbols.indexOf(a) - symbols.indexOf(b);
      if (elig.length === 0 && !(regime < P.cashRegime)) {
        elig = [...scores.keys()].sort(byScore).slice(0, P.kLo);
      }
      if (exposure < P.concExp) {
        elig = [...elig].sort(byScore).slice(0, P.kLo);
      }
      if (elig.length > 0) {
        const temp = regime > 0 ? P.tempHi : P.temp;
        const mx = Math.max(...elig.map((s) => scores.get(s)!.sc));
        const raw = new Map<string, number>();
        let tot = 0;
        for (const s of elig) {
          const r =
            Math.exp((scores.get(s)!.sc - mx) / temp) *
            Math.pow(0.01 / scores.get(s)!.vl, P.volGamma);
          raw.set(s, r);
          tot += r;
        }
        for (const s of elig) targets.set(s, Math.min((exposure * raw.get(s)!) / tot, P.wcap));
        let filled = [...targets.values()].reduce((a, b) => a + b, 0);
        if (filled < exposure * 0.98) {
          for (const s of [...elig].sort(byScore)) {
            if (filled >= exposure * 0.98) break;
            const add = Math.min(P.wcap - targets.get(s)!, exposure * 0.98 - filled);
            if (add > 0) {
              targets.set(s, targets.get(s)! + add);
              filled += add;
            }
          }
        }
        for (const [s, w] of [...targets]) if (w < P.minW) targets.delete(s);
      }
    }

    const minTrade = Math.max(minNotional, P.minTradeFrac * equity);
    const sells: OrderInput[] = [];
    const buys: OrderInput[] = [];
    const curW = (s: string) => (equity > 0 ? heldValue(s) / equity : 0);

    const sellQtyFor = (s: string, usdc: number): bigint => {
      const p = state.positions.get(s)!;
      const price = state.close(s)!;
      const info = symInfo.get(s)!;
      const units = BigInt(Math.floor(usdc * qUnit));
      const qty =
        (units * 10n ** BigInt(info.qty_scale + info.price_scale)) /
        (price * 10n ** BigInt(qScale));
      return qty > p.qty ? p.qty : qty;
    };

    for (const s of state.positions.keys()) {
      let tgt = targets.get(s) ?? 0;
      if (stopSells.includes(s)) tgt = 0;
      const cw = curW(s);
      if (tgt === 0) {
        sells.push({
          side: 'sell',
          symbol: s,
          qty: state.positions.get(s)!.qty,
          max_slippage_bps: P.maxSlipSell,
        });
      } else if (cw > tgt + P.bandSell) {
        const excess = (cw - tgt) * equity;
        if (excess >= minTrade) {
          sells.push({
            side: 'sell',
            symbol: s,
            qty: sellQtyFor(s, excess),
            max_slippage_bps: P.maxSlipSell,
          });
        }
      }
    }

    let cashLeft = cash;
    for (const [s, tgt] of targets) {
      const cw = curW(s);
      if (tgt > cw + P.band) {
        const room = Number(state.weightRoom(s)) / qUnit;
        const amt = Math.min((tgt - cw) * equity, room, cashLeft);
        if (amt >= minTrade) {
          buys.push({
            side: 'buy',
            symbol: s,
            notional_quote_units: BigInt(Math.floor(amt * qUnit)),
            max_slippage_bps: P.maxSlipBuy,
          });
          cashLeft -= amt;
        }
      }
    }

    // Trade-pacing insurance: bank trades if the count is short late on.
    if (k >= P.paceBar && trades + sells.length + buys.length < P.paceTarget) {
      if (state.positions.size > 0) {
        let big: string | null = null;
        let bigVal = -1;
        for (const s of state.positions.keys()) {
          const v = heldValue(s);
          if (v > bigVal) {
            bigVal = v;
            big = s;
          }
        }
        if (big !== null && !sells.some((o) => o.symbol === big)) {
          const p = state.positions.get(big)!;
          sells.push({
            side: 'sell',
            symbol: big,
            qty: p.qty / 2n,
            max_slippage_bps: P.maxSlipSell,
          });
          pendingBuys = [
            {
              side: 'buy',
              symbol: big,
              notional_quote_units: BigInt(
                Math.floor(Math.max(50 * minNotional, 0.02 * equity) * qUnit),
              ),
              max_slippage_bps: P.maxSlipBuy,
            },
          ];
        }
      } else if (scores.size > 0) {
        const top = [...scores.keys()].sort(
          (a, b) => scores.get(b)!.sc - scores.get(a)!.sc || symbols.indexOf(a) - symbols.indexOf(b),
        )[0];
        buys.push({
          side: 'buy',
          symbol: top,
          notional_quote_units: BigInt(Math.floor(0.05 * equity * qUnit)),
          max_slippage_bps: P.maxSlipBuy,
        });
      }
    }

    if (sells.length > 0) {
      if (buys.length > 0) pendingBuys = buys;
      return sells.slice(0, hello.caps.max_orders_per_bar);
    }
    return buys.slice(0, hello.caps.max_orders_per_bar);
  },
});
