/**
 * Count the Aquarius router's recent events by name and print a few samples of each, with full
 * transaction hashes for `capture-fixture.ts`:
 *   node scripts/aquarius-probe.ts [samplesPerName=3] [ledgersBack=100000]
 * CONTRACT=C... probes a pool (or any contract) instead. Public RPC keeps about 7 days (F-7).
 */
import { scValToNative, xdr } from '@stellar/stellar-sdk';
import { rpcCall } from '../src/sources/rpc.ts';
import { AQUARIUS_ROUTER } from '../src/classify/aquarius.ts';
const dec = (b64: string) => scValToNative(xdr.ScVal.fromXDR(b64, 'base64'));
const j = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
const per = Number(process.argv[2] ?? 3);
const back = Number(process.argv[3] ?? 100_000);
const contract = process.env.CONTRACT ?? AQUARIUS_ROUTER;
const filters = [{ type: 'contract', contractIds: [contract] }];
const latest = (await rpcCall('getLatestLedger', null)).sequence;
const counts = new Map<string, number>();
let cursor: string | undefined;
let total = 0;
for (let page = 0; page < 300; page++) {
  const r: any = await rpcCall('getEvents', cursor
    ? { pagination: { cursor, limit: 1000 }, filters }
    : { startLedger: latest - back, pagination: { limit: 1000 }, filters });
  for (const e of r.events) {
    total++;
    const topics = e.topic.map(dec);
    const name = String(topics[0]);
    const seen = counts.get(name) ?? 0;
    counts.set(name, seen + 1);
    if (seen < per) console.log(`L${e.ledger} tx=${e.txHash} ${j(topics).slice(0, 300)} ${j(dec(e.value)).slice(0, 300)}`);
  }
  cursor = r.cursor;
  if (r.events.length < 1000) break;
}
console.error(`${contract}: ${total} events since ledger ${latest - back}`, j(Object.fromEntries(counts)));
