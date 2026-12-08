/**
 * Aquarius AMM decoder, keyed on the router (mainnet CBQDHNBF…6QUK, from AquariusDeFi/aquarius-sdk
 * networks.ts). The router is a singleton, so an event it emitted is Aquarius by construction: no
 * pool verification is needed. Its events name the real user; pool events do not (a pool's `trade`
 * names the router as trader, and `deposit_liquidity` / `withdraw_liquidity` name nobody).
 *
 * Shapes observed on mainnet (57,916 router events, ledgers 65,776,9xx-65,893,9xx, 2026-12):
 *   swap      [name, [tokenA, tokenB], user]  [pool, token_in, token_out, in_amount, out_amount]
 *   deposit   [name, [tokenA, tokenB], user]  [pool, [amountA, amountB], shares_minted]
 *   withdraw  [name, [tokenA, tokenB], user]  [pool, shares_burnt, [amountA, amountB]]   (shares first)
 *   claim     [name, [tokenA, tokenB], user]  [pool, reward_token, amount]
 * The token list is the pool's (sorted); deposit/withdraw amounts follow its order.
 *
 * Swaps: the router holds the tokens between hops. The user sends the total input to the router and
 * receives the total output from it; pools only ever trade with the router. One transaction may hold
 * several hops (chained), several pools for one pair (split), or a cycle back to the input token
 * (arbitrage). All three reduce to one rule: per token, the net of the account's swap events must
 * equal the net of the account's transfers with the router, exactly. Only then are those transfers
 * claimed and one exact `trade` emitted, with gross legs (a cycle is a disposal and a re-acquisition
 * of the same asset, which realises its gain). Any mismatch leaves the transfers to the generic path.
 *
 * Deposit, withdraw and claim are matched to the CAP-67 movements that really touch the account (the
 * LP share token mints and burns with the legacy SEP-41 shape, see flows.ts). If any movement the
 * event states is missing, nothing is claimed and the generic path classifies the transfers.
 */
import type { LedgerEvent, Leg, RawEvent } from '../types.ts';
import type { Flow } from './flows.ts';
import { baseEvent, type ClassifyCtx } from './ctx.ts';

export const AQUARIUS_ROUTER = 'CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK';

const big = (v: unknown): bigint | null => (typeof v === 'bigint' ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const bigs = (v: unknown): bigint[] | null => {
  if (!Array.isArray(v)) return null;
  const out = v.map(big);
  return out.every((x) => x !== null) ? (out as bigint[]) : null;
};
const strs = (v: unknown): string[] | null => {
  if (!Array.isArray(v)) return null;
  const out = v.map(str);
  return out.every((x) => x !== null) ? (out as string[]) : null;
};

/** Pick unclaimed flows matching each predicate, all or nothing, without claiming them yet. */
function pickAll(ctx: ClassifyCtx, preds: ((f: Flow) => boolean)[]): Flow[] | null {
  const taken = new Set<number>();
  const out: Flow[] = [];
  for (const p of preds) {
    const f = ctx.flows.find((x) => !ctx.claimed.has(x.eventIndex) && !taken.has(x.eventIndex) && p(x));
    if (!f) return null;
    taken.add(f.eventIndex);
    out.push(f);
  }
  return out;
}

const claim = (ctx: ClassifyCtx, flows: Flow[]): void => {
  for (const f of flows) ctx.claimed.add(f.eventIndex);
};

export function decodeAquarius(ctx: ClassifyCtx): LedgerEvent[] {
  const acct = ctx.account;
  const mine = ctx.tx.events.filter(
    (e) => e.type === 'contract' && e.contractId === AQUARIUS_ROUTER && e.topics.length === 3 && e.topics[2] === acct,
  );
  if (mine.length === 0) return [];
  const out: LedgerEvent[] = [];
  const leg = (direction: 'in' | 'out', asset: string, amount: bigint): Leg => ({ direction, asset, amount, decimals: ctx.reg.decimalsOf(asset) });

  const swaps = mine.filter((e) => e.topics[0] === 'swap');
  if (swaps.length > 0) {
    const ev = decodeSwaps(ctx, swaps, leg);
    if (ev) out.push(ev);
  }

  for (const e of mine) {
    const name = e.topics[0];
    const d = e.data;
    if (!Array.isArray(d)) continue;
    const pool = str(d[0]);
    const tokens = strs(e.topics[1]);
    if (!pool || !tokens) continue;

    if (name === 'deposit') {
      const amounts = bigs(d[1]);
      const shares = big(d[2]);
      if (!amounts || shares === null || amounts.length !== tokens.length || shares <= 0n) continue;
      const paid = tokens.map((t, i) => [ctx.reg.canonical(t), amounts[i]!] as const).filter(([, a]) => a > 0n);
      const got = pickAll(ctx, [
        ...paid.map(([asset, a]) => (f: Flow) => f.kind === 'transfer' && f.from === acct && f.asset === asset && f.amount === a),
        (f: Flow) => f.kind === 'mint' && f.to === acct && f.amount === shares,
      ]);
      if (!got) continue;
      claim(ctx, got);
      const share = got[got.length - 1]!.asset;
      out.push(baseEvent(ctx, {
        kind: 'lp_add', protocol: 'aquarius', confidence: 'exact', counterparty: pool,
        legs: [...paid.map(([asset, a]) => leg('out', asset, a)), leg('in', share, shares)],
        note: `Aquarius liquidity added to pool ${pool.slice(0, 8)}…`,
      }));
    } else if (name === 'withdraw') {
      const shares = big(d[1]);
      const amounts = bigs(d[2]);
      if (!amounts || shares === null || amounts.length !== tokens.length || shares <= 0n) continue;
      const received = tokens.map((t, i) => [ctx.reg.canonical(t), amounts[i]!] as const).filter(([, a]) => a > 0n);
      const got = pickAll(ctx, [
        (f: Flow) => f.kind === 'burn' && f.from === acct && f.amount === shares,
        ...received.map(([asset, a]) => (f: Flow) => f.kind === 'transfer' && f.to === acct && f.asset === asset && f.amount === a),
      ]);
      if (!got) continue;
      claim(ctx, got);
      const share = got[0]!.asset;
      out.push(baseEvent(ctx, {
        kind: 'lp_remove', protocol: 'aquarius', confidence: 'exact', counterparty: pool,
        legs: [leg('out', share, shares), ...received.map(([asset, a]) => leg('in', asset, a))],
        note: `Aquarius liquidity removed from pool ${pool.slice(0, 8)}…`,
      }));
    } else if (name === 'claim') {
      const token = str(d[1]);
      const amount = big(d[2]);
      if (!token || amount === null || amount <= 0n) continue;
      const asset = ctx.reg.canonical(token);
      const got = pickAll(ctx, [(f: Flow) => f.kind === 'transfer' && f.to === acct && f.asset === asset && f.amount === amount]);
      if (!got) continue;
      claim(ctx, got);
      out.push(baseEvent(ctx, {
        kind: 'reward_claim', protocol: 'aquarius', confidence: 'exact', counterparty: pool,
        legs: [leg('in', asset, amount)],
        note: `Aquarius liquidity rewards from pool ${pool.slice(0, 8)}…`,
      }));
    }
  }
  return out;
}

/** All of the account's router swaps in one transaction become one trade, if the transfers agree exactly. */
function decodeSwaps(
  ctx: ClassifyCtx,
  swaps: RawEvent[],
  leg: (direction: 'in' | 'out', asset: string, amount: bigint) => Leg,
): LedgerEvent | null {
  const acct = ctx.account;
  const eventNet = new Map<string, bigint>();
  const add = (m: Map<string, bigint>, k: string, v: bigint) => m.set(k, (m.get(k) ?? 0n) + v);
  const pools = new Set<string>();
  for (const e of swaps) {
    const d = e.data;
    if (!Array.isArray(d) || d.length < 5) return null;
    const pool = str(d[0]);
    const tin = str(d[1]);
    const tout = str(d[2]);
    const ain = big(d[3]);
    const aout = big(d[4]);
    if (!pool || !tin || !tout || ain === null || aout === null) return null;
    pools.add(pool);
    add(eventNet, ctx.reg.canonical(tin), -ain);
    add(eventNet, ctx.reg.canonical(tout), aout);
  }

  const flows = ctx.flows.filter(
    (f) => !ctx.claimed.has(f.eventIndex) && f.kind === 'transfer'
      && ((f.from === acct && f.to === AQUARIUS_ROUTER) || (f.from === AQUARIUS_ROUTER && f.to === acct)),
  );
  const flowNet = new Map<string, bigint>();
  const gross = new Map<string, { out: bigint; in: bigint }>();
  for (const f of flows) {
    const inbound = f.to === acct;
    add(flowNet, f.asset, inbound ? f.amount : -f.amount);
    const g = gross.get(f.asset) ?? { out: 0n, in: 0n };
    if (inbound) g.in += f.amount;
    else g.out += f.amount;
    gross.set(f.asset, g);
  }

  const assets = new Set([...eventNet.keys(), ...flowNet.keys()]);
  for (const a of assets) if ((eventNet.get(a) ?? 0n) !== (flowNet.get(a) ?? 0n)) return null;
  if (flows.length === 0) return null;

  claim(ctx, flows);
  const legs: Leg[] = [];
  for (const [asset, g] of gross) if (g.out > 0n) legs.push(leg('out', asset, g.out));
  for (const [asset, g] of gross) if (g.in > 0n) legs.push(leg('in', asset, g.in));
  const cycle = [...gross.values()].some((g) => g.out > 0n && g.in > 0n);
  return baseEvent(ctx, {
    kind: 'trade', protocol: 'aquarius', confidence: 'exact', counterparty: AQUARIUS_ROUTER,
    legs,
    note: `Aquarius swap: ${swaps.length} hop(s) across ${pools.size} pool(s)${cycle ? ', cycle back to the input asset' : ''}`,
  });
}
