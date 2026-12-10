import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { checkSnapshot, checkState, publish, STAKING } from './publish-check.mjs';

const state = (cursor = 120) => ({ schema: 3, chainId: 8453, contract: STAKING, cursor, balances: {} });
const snapshot = (throughBlock = 120, extra = {}) => ({
  schema: 1, chainId: 8453, contract: STAKING, generatedAt: '2026-12-09T23:00:00.000Z', throughBlock,
  throughTimestamp: '2026-12-09T22:27:07.000Z', definitions: {},
  rows: [
    { day: '2026-12-08', activeStakers: 200, totalStaked: 10, totalContributed: 5 },
    { day: '2026-12-09', activeStakers: 201, totalStaked: 11, totalContributed: 6 },
  ],
  pools: { 0: { contributions: 1, seedClaims: 2, annualAwards: 0, rows: [{ day: '2026-12-09', activeStakers: 3 }] } },
  ...extra,
});

async function folders(t) {
  const root = await mkdtemp(join(tmpdir(), 'obn-publish-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const incoming = join(root, 'incoming'), checkout = join(root, 'data');
  await mkdir(incoming); await mkdir(checkout);
  const put = (directory, name, value) => writeFile(join(directory, name), typeof value === 'string' ? value : JSON.stringify(value));
  const read = async name => JSON.parse(await readFile(join(checkout, name), 'utf8'));
  return { root, incoming, checkout, put, read };
}

test('a first publication and a normal daily update are copied', async t => {
  const f = await folders(t);
  await f.put(f.incoming, 'state.json', state(120));
  await f.put(f.incoming, 'analytics.json', snapshot(120));
  assert.deepEqual(await publish(f.incoming, f.checkout), { cursor: 120, published: true });
  assert.equal((await f.read('state.json')).cursor, 120);
  await f.put(f.incoming, 'state.json', state(130));
  await f.put(f.incoming, 'analytics.json', snapshot(130));
  await publish(f.incoming, f.checkout);
  assert.equal((await f.read('analytics.json')).throughBlock, 130);
});

test('a run that stopped early keeps the published charts and saves its progress', async t => {
  const f = await folders(t);
  await f.put(f.checkout, 'state.json', state(120));
  await f.put(f.checkout, 'analytics.json', snapshot(120));
  // The worker hands back the charts it restored, unchanged, with a later checkpoint.
  await f.put(f.incoming, 'state.json', state(125));
  await f.put(f.incoming, 'analytics.json', snapshot(120));
  assert.deepEqual(await publish(f.incoming, f.checkout), { cursor: 125, published: true });
  assert.equal((await f.read('analytics.json')).throughBlock, 120);
  // A rebuild in progress has a checkpoint and no charts yet.
  await rm(join(f.incoming, 'analytics.json'));
  await f.put(f.incoming, 'state.json', state(126));
  assert.deepEqual(await publish(f.incoming, f.checkout), { cursor: 126, published: false });
  assert.equal((await f.read('analytics.json')).throughBlock, 120);
});

test('nothing is copied when the files move backwards or disagree', async t => {
  const f = await folders(t);
  await f.put(f.checkout, 'state.json', state(120));
  await f.put(f.checkout, 'analytics.json', snapshot(120));
  const before = async () => [await readFile(join(f.checkout, 'state.json'), 'utf8'), await readFile(join(f.checkout, 'analytics.json'), 'utf8')];
  const original = await before();
  const refuse = async (incomingState, incomingSnapshot, reason) => {
    await f.put(f.incoming, 'state.json', incomingState);
    if (incomingSnapshot === null) await rm(join(f.incoming, 'analytics.json'), { force: true });
    else await f.put(f.incoming, 'analytics.json', incomingSnapshot);
    await assert.rejects(publish(f.incoming, f.checkout), reason);
    assert.deepEqual(await before(), original);
  };
  await refuse(state(119), snapshot(119), /checkpoint \(block 119\) is older/);
  await refuse(state(125), snapshot(110), /chart data \(block 110\) is older/);
  await refuse(state(125), snapshot(126), /runs past the checkpoint/);
  await refuse('{"schema":3', null, /not valid JSON/);
  await refuse({ ...state(125), chainId: 84532 }, null, /not for Base mainnet/);
  await refuse({ ...state(125), contract: '0x0000000000000000000000000000000000000001' }, null, /another contract/);
  await refuse(state(125), snapshot(125, { rows: [] }), /no daily rows/);
  await refuse(state(125), '[]', /not an object/);
});

test('only the two expected regular files are accepted', async t => {
  const f = await folders(t);
  await f.put(f.incoming, 'state.json', state(120));
  await f.put(f.incoming, 'other.json', '{}');
  await assert.rejects(publish(f.incoming, f.checkout), /unexpected files were handed over: other.json/);
  await rm(join(f.incoming, 'other.json'));
  await rm(join(f.incoming, 'state.json'));
  await assert.rejects(publish(f.incoming, f.checkout), /no checkpoint was handed over/);
  await mkdir(join(f.incoming, 'state.json'));
  await assert.rejects(publish(f.incoming, f.checkout), /not a regular file/);
  await rm(join(f.incoming, 'state.json'), { recursive: true });
  // A link is refused, not followed (skipped where the system does not allow creating links).
  await f.put(f.root, 'elsewhere.json', state(120));
  let linked = true;
  try { await symlink(join(f.root, 'elsewhere.json'), join(f.incoming, 'state.json')); } catch { linked = false; }
  if (linked) await assert.rejects(publish(f.incoming, f.checkout), /not a regular file/);
});

test('shape rules', () => {
  assert.equal(checkState(state()), null);
  assert.match(checkState({ ...state(), schema: 2 }), /schema/);
  assert.match(checkState({ ...state(), cursor: 0 }), /block position/);
  assert.match(checkState(null), /not an object/);
  assert.equal(checkSnapshot(snapshot()), null);
  assert.equal(checkSnapshot(snapshot(120, { pools: undefined })), null);
  const rows = snapshot().rows;
  assert.match(checkSnapshot(snapshot(120, { rows: [rows[1], rows[0]] })), /invalid daily row/);
  assert.match(checkSnapshot(snapshot(120, { rows: [rows[0], { ...rows[1], totalContributed: 4 }] })), /invalid daily row/);
  assert.match(checkSnapshot(snapshot(120, { rows: [rows[0]] })), /last daily row/);
  assert.match(checkSnapshot(snapshot(120, { generatedAt: '2026-12-09T22:00:00.000Z' })), /invalid times/);
  assert.match(checkSnapshot(snapshot(120, { throughBlock: 1.5 })), /block position/);
  assert.match(checkSnapshot(snapshot(120, { pools: { x: {} } })), /pool x/);
  assert.match(checkSnapshot(snapshot(120, { pools: { 0: { contributions: 1, seedClaims: 2, annualAwards: -1, rows: [{ day: '2026-12-09', activeStakers: 3 }] } } })), /pool 0/);
});

test('the command exits 1 with the reason and 0 on success', async t => {
  const f = await folders(t);
  const script = fileURLToPath(new URL('./publish-check.mjs', import.meta.url));
  const run = promisify(execFile);
  await f.put(f.incoming, 'state.json', { ...state(120), schema: 9 });
  await assert.rejects(run(process.execPath, [script, f.incoming, f.checkout]), error => error.code === 1 && /Not published: the checkpoint has an unexpected schema/.test(error.stderr));
  await f.put(f.incoming, 'state.json', state(120));
  const { stdout } = await run(process.execPath, [script, f.incoming, f.checkout]);
  assert.match(stdout, /Checked: checkpoint at block 120, no chart data yet\./);
  await assert.rejects(run(process.execPath, [script]), error => error.code === 1 && /Usage/.test(error.stderr));
});
