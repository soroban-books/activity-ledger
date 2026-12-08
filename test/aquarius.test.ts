import test from 'node:test';
import assert from 'node:assert/strict';
import type { LedgerEvent, RawTx } from '../src/types.ts';
import { AssetRegistry } from '../src/assets.ts';
import { extractFlows } from '../src/classify/flows.ts';
import { AQUARIUS_ROUTER } from '../src/classify/aquarius.ts';
import { buildLedger } from '../src/pipeline.ts';
import { loadFixture, classifyAll, fixedPrices, USDC } from './helpers.ts';

// All fixtures are real mainnet transactions (ledgers 65,779,303-65,892,929, 2026-12).
const LP_USER = 'GACBDYR3MNVUYY7NXP47ZL6JAWZNFXXXHTHLKWENADUMAWRO762L32WW';
const CLAIMER = 'GCM6H6P6J4JSF5AGVZPN23D3INT2YC7H76EAHWPF3ISQFCUG7ODWIG5Q';
const CHAIN = 'GBTU72UJV766YP5VM7QZGKZ27H7YGQQJOLUNOM2ZA3XBE6FZYVPI2PW5'; // BTC -> sUSD -> USDC
const SINGLE = 'GCUOPCVUWWN5H4NTVH4UTD63UHPREBSS4Q3J33RRE6MIU3RDBZ6TLJMR'; // USDC -> XLM
const CYCLE = 'GBTDDKYYANQMDFQVJ4WJOQS7V6ZADJFMOMJX6ZWHSW4RBDJ6CRNPMHS4'; // XLM -> sUSD -> AQUA -> XLM
const CYCLE_FEE_PAYER = 'GAPHLGOQ7KKBGLKK6URW3QW3U57HKKHLQFR7NPVIHVZYRDLCG2UYHCL3';
const SPLIT = 'GD6ZS3W7RXRCRFF6EU4MUEDHI4GIR6VWO5ZF5C2K774QPXK2Q4FQDC5K'; // XLM -> USDC over two pools
const AQUA = 'AQUA:GBNZILSTVQZ4R7IKQDGHYGY2QXL5QOFJYQMXPKWRRM5PAV7Y4M67AQUA';
const BTC = 'BTC:GDPJALI4AZKUU2W426U5WKMAT6CN3AJRPIIRYR2YM54TL2GDWO5O2MZM';
const LP_SHARE = 'CBOHAVUYKQD4C7FIVXEDJCVLUZYUO6RN3VIKEDOTIJGDDV3QN33Y4T4D'; // XLM/AQUA pool share token
const POOL = 'CCY2PXGMKNQHO7WNYXEWX76L2C5BH3JUW3RCATGUYKY7QQTRILBZIFWV';

const legs = (e: LedgerEvent) => e.legs.map((l) => [l.direction, l.asset, l.amount]);
const notFee = (ev: LedgerEvent[]) => ev.filter((e) => e.kind !== 'fee');
const swapTx = (hashPrefix: string): RawTx[] => loadFixture('aquarius-swap').filter((t) => t.hash.startsWith(hashPrefix));

test('aquarius: deposit and withdraw round trips are exact LP events against the real share token', () => {
  const ev = notFee(classifyAll(loadFixture('aquarius-lp'), LP_USER));
  assert.deepEqual(ev.map((e) => e.kind), ['lp_add', 'lp_remove', 'lp_add', 'lp_remove']);
  assert.ok(ev.every((e) => e.protocol === 'aquarius' && e.confidence === 'exact' && e.counterparty === POOL));
  assert.deepEqual(legs(ev[0]!), [['out', 'native', 5_000_000n], ['out', AQUA, 3_043_571_425n], ['in', LP_SHARE, 116_865_574n]]);
  assert.deepEqual(legs(ev[1]!), [['out', LP_SHARE, 116_865_574n], ['in', 'native', 4_999_999n], ['in', AQUA, 3_043_571_409n]]);
  // Reconciliation: each withdraw burns exactly the shares its deposit minted, and returns no more
  // of either token than went in (the pool rounds down by a few base units).
  const trips: [LedgerEvent, LedgerEvent][] = [[ev[0]!, ev[1]!], [ev[2]!, ev[3]!]];
  for (const [dep, wd] of trips) {
    assert.equal(dep.legs.at(-1)!.amount, wd.legs[0]!.amount);
    for (const asset of ['native', AQUA]) {
      const put = dep.legs.find((l) => l.asset === asset)!.amount;
      const back = wd.legs.find((l) => l.asset === asset)!.amount;
      assert.ok(back <= put && put - back < 1_000n, `${asset}: put ${put}, back ${back}`);
    }
  }
});

test('aquarius: the decoder explains every movement of the account, nothing is counted twice', () => {
  const cases: [string, RawTx[]][] = [
    [LP_USER, loadFixture('aquarius-lp')], [CLAIMER, loadFixture('aquarius-claim')],
    [CHAIN, swapTx('39d76577')], [SINGLE, swapTx('a04e2ce5')], [CYCLE, swapTx('c4b2c9f5')], [SPLIT, swapTx('bbe19a16')],
  ];
  for (const [acct, txs] of cases) {
    const ev = notFee(classifyAll(txs, acct));
    assert.ok(ev.length > 0 && ev.every((e) => e.protocol === 'aquarius'), `${acct}: ${ev.map((e) => `${e.kind}/${e.protocol}`)}`);
    // Every CAP-67 movement touching the account equals the sum of the decoded legs, per asset and direction.
    const reg = new AssetRegistry();
    const fromChain = new Map<string, bigint>();
    for (const tx of txs) {
      reg.learn(tx.events);
      for (const f of extractFlows(tx, reg)) {
        if (f.from === acct) fromChain.set(`out ${f.asset}`, (fromChain.get(`out ${f.asset}`) ?? 0n) + f.amount);
        if (f.to === acct) fromChain.set(`in ${f.asset}`, (fromChain.get(`in ${f.asset}`) ?? 0n) + f.amount);
      }
    }
    const decoded = new Map<string, bigint>();
    for (const e of ev) for (const l of e.legs) decoded.set(`${l.direction} ${l.asset}`, (decoded.get(`${l.direction} ${l.asset}`) ?? 0n) + l.amount);
    assert.deepEqual(decoded, fromChain, acct);
  }
});

test('aquarius: router reward claim is income in AQUA, paid by the rewards distributor not the pool', () => {
  const ev = notFee(classifyAll(loadFixture('aquarius-claim'), CLAIMER));
  assert.equal(ev.length, 1);
  assert.equal(ev[0]!.kind, 'reward_claim');
  assert.deepEqual(legs(ev[0]!), [['in', AQUA, 45_574_475n]]);
});

test('aquarius: single, split and chained swaps each become one exact trade of the outer assets', () => {
  const one = (acct: string, prefix: string) => {
    const ev = notFee(classifyAll(swapTx(prefix), acct));
    assert.equal(ev.length, 1);
    assert.equal(ev[0]!.kind, 'trade');
    assert.equal(ev[0]!.confidence, 'exact');
    return ev[0]!;
  };
  assert.deepEqual(legs(one(SINGLE, 'a04e2ce5')), [['out', USDC, 5_216_496_454n], ['in', 'native', 42_508_220_193n]]);
  // split: 25,245,038,188 + 75,735,114,564 XLM through two pools, 3,108,875,784 + 9,333,453,908 USDC back
  assert.deepEqual(legs(one(SPLIT, 'bbe19a16')), [['out', 'native', 100_980_152_752n], ['in', USDC, 12_442_329_692n]]);
  // chain: the intermediate sUSD never touches the account and must not appear
  const chain = one(CHAIN, '39d76577');
  assert.deepEqual(legs(chain), [['out', BTC, 2_626n], ['in', USDC, 121_889_078n]]);
  assert.match(chain.note, /2 hop\(s\) across 2 pool\(s\)/);
});

test('aquarius: an arbitrage cycle books gross legs of the same asset; the fee payer is not the trader', () => {
  const ev = classifyAll(swapTx('c4b2c9f5'), CYCLE);
  assert.equal(ev.length, 1, 'the trader paid no fee: another account submitted the transaction');
  assert.deepEqual(legs(ev[0]!), [['out', 'native', 1_650_000_000n], ['in', 'native', 1_650_855_458n]]);
  assert.match(ev[0]!.note, /cycle/);
  const payer = classifyAll(swapTx('c4b2c9f5'), CYCLE_FEE_PAYER);
  // the submitter moved nothing: its fee, plus the existing 'contract call with no asset movement' marker
  assert.deepEqual(payer.map((e) => e.kind), ['fee', 'unclassified']);
});

test('aquarius: events from any contract other than the router are not trusted', () => {
  const txs = swapTx('a04e2ce5');
  const FAKE = 'CAG5LRYQ5JVEUI5TEID72EYOVX44TTUJT5BQR2J6J77FH65PCCFAJDDH'; // the Soroswap router: real, not Aquarius
  for (const e of txs[0]!.events) if (e.contractId === AQUARIUS_ROUTER && e.topics[0] === 'swap') e.contractId = FAKE;
  const ev = notFee(classifyAll(txs, SINGLE));
  assert.ok(ev.every((e) => e.protocol !== 'aquarius'));
  // the transfers are still classified, by the generic heuristic
  assert.equal(ev[0]!.kind, 'trade');
  assert.equal(ev[0]!.confidence, 'heuristic');
});

test('aquarius: if the transfers disagree with the router event, nothing is claimed and the generic path decides', () => {
  const txs = swapTx('a04e2ce5');
  const payout = txs[0]!.events.find((e) => e.topics[0] === 'transfer' && e.topics[2] === SINGLE)!;
  payout.data = 42_508_220_192n; // one stroop short of what the router event states
  const ev = notFee(classifyAll(txs, SINGLE));
  assert.deepEqual(ev.map((e) => [e.kind, e.protocol, e.confidence]), [['trade', 'generic', 'heuristic']]);

  const lp = loadFixture('aquarius-lp').slice(0, 1);
  const mint = lp[0]!.events.find((e) => e.topics[0] === 'mint')!;
  mint.data = 116_865_573n;
  assert.ok(notFee(classifyAll(lp, LP_USER)).every((e) => e.protocol !== 'aquarius'));
});

test('aquarius: a deposit straight into the pool (no router event) is still an LP add, by the generic path', () => {
  const txs = loadFixture('aquarius-lp').slice(0, 1);
  txs[0]!.events = txs[0]!.events.filter((e) => e.contractId !== AQUARIUS_ROUTER);
  const ev = notFee(classifyAll(txs, LP_USER));
  assert.deepEqual(ev.map((e) => [e.kind, e.confidence]), [['lp_add', 'heuristic']]);
  assert.deepEqual(ev[0]!.legs.find((l) => l.direction === 'in')!.asset, LP_SHARE);
});

test('end to end: an Aquarius LP round trip acquires and disposes the share token it really holds', async () => {
  const { result } = await buildLedger(new Map([[LP_USER, loadFixture('aquarius-lp')]]), fixedPrices);
  assert.equal(result.openBalances.find((b) => b.asset === LP_SHARE)?.units ?? 0n, 0n);
  assert.ok(!result.warnings.some((w) => w.code === 'no_lots' && w.message.includes(LP_SHARE)), 'share lots exist when withdrawn');
  // XLM and AQUA that funded the first deposit arrived before this history: reported, not hidden
  assert.ok(result.warnings.some((w) => w.code === 'no_lots' && w.message.includes(AQUA)));
});
