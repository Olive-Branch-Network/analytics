// Last check before the daily job commits to the data branch. It runs in the job that can write,
// so it uses Node only (no dependencies) and trusts nothing about the files the worker job handed over.
//
//   node publish-check.mjs <incoming directory> <data branch checkout>
//
// It copies state.json (always) and analytics.json (when present) into the checkout, or exits 1
// with the reason and copies nothing.
import { lstat, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const STAKING = '0x2c4bd5b2a48a76f288d7f2db23afd3a03b9e7cd2';
export const MAX_BYTES = 8 * 1024 * 1024;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const block = value => Number.isSafeInteger(value) && value > 0;

/** The checkpoint: only what publishing relies on. The worker checks the rest when it resumes. */
export function checkState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return 'the checkpoint is not an object';
  if (state.schema !== 3) return 'the checkpoint has an unexpected schema';
  if (state.chainId !== 8453) return 'the checkpoint is not for Base mainnet';
  if (typeof state.contract !== 'string' || state.contract.toLowerCase() !== STAKING) return 'the checkpoint is for another contract';
  if (!block(state.cursor)) return 'the checkpoint has no valid block position';
  return null;
}

/** The chart data: the same shape rules the sites apply before showing it. */
export function checkSnapshot(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'the chart data is not an object';
  if (data.schema !== 1) return 'the chart data has an unexpected schema';
  if (data.chainId !== 8453) return 'the chart data is not for Base mainnet';
  if (typeof data.contract !== 'string' || data.contract.toLowerCase() !== STAKING) return 'the chart data is for another contract';
  if (!block(data.throughBlock)) return 'the chart data has no valid block position';
  const generated = Date.parse(data.generatedAt), through = Date.parse(data.throughTimestamp);
  if (typeof data.generatedAt !== 'string' || typeof data.throughTimestamp !== 'string' ||
    !Number.isFinite(generated) || !Number.isFinite(through) || through > generated) return 'the chart data has invalid times';
  if (!Array.isArray(data.rows) || !data.rows.length) return 'the chart data has no daily rows';
  const amount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const ordered = rows => rows.every((row, i) => row && typeof row === 'object' && typeof row.day === 'string' && DAY.test(row.day) &&
    Number.isFinite(Date.parse(row.day)) && (i === 0 || row.day > rows[i - 1].day) && count(row.activeStakers));
  if (!ordered(data.rows) || !data.rows.every((row, i) => amount(row.totalStaked) && amount(row.totalContributed) &&
    (i === 0 || row.totalContributed >= data.rows[i - 1].totalContributed))) return 'the chart data has an invalid daily row';
  const last = data.throughTimestamp.slice(0, 10);
  if (data.rows.at(-1).day !== last) return 'the last daily row is not the day the data runs through';
  if (data.pools !== undefined) {
    if (!data.pools || typeof data.pools !== 'object' || Array.isArray(data.pools)) return 'the pool data is not an object';
    for (const [pid, pool] of Object.entries(data.pools)) {
      if (!/^\d+$/.test(pid) || !pool || typeof pool !== 'object' ||
        ![pool.contributions, pool.seedClaims, pool.annualAwards].every(amount) ||
        !Array.isArray(pool.rows) || !pool.rows.length || !ordered(pool.rows) || pool.rows.at(-1).day !== last) {
        return `the data for pool ${pid} is invalid`;
      }
    }
  }
  return null;
}

async function regularFile(path) {
  try {
    const entry = await lstat(path);
    if (!entry.isFile()) throw new Error(`${path} is not a regular file`);
    if (entry.size < 2 || entry.size > MAX_BYTES) throw new Error(`${path} has an unexpected size`);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}
async function json(path) {
  const text = await readFile(path, 'utf8');
  try { return [JSON.parse(text), text]; }
  catch { throw new Error(`${path} is not valid JSON`); }
}

/** Checks the incoming files against each other and against what is already published, then copies them. */
export async function publish(incoming, checkout) {
  const extra = (await readdir(incoming)).filter(name => !['state.json', 'analytics.json'].includes(name));
  if (extra.length) throw new Error(`unexpected files were handed over: ${extra.join(', ')}`);
  if (!await regularFile(join(incoming, 'state.json'))) throw new Error('no checkpoint was handed over');
  const [state, stateText] = await json(join(incoming, 'state.json'));
  let problem = checkState(state);
  if (problem) throw new Error(problem);

  // Never move backwards. To rebuild history on purpose, remove the files from the data branch by hand first.
  if (await regularFile(join(checkout, 'state.json'))) {
    const [published] = await json(join(checkout, 'state.json'));
    if (block(published?.cursor) && state.cursor < published.cursor) {
      throw new Error(`the checkpoint (block ${state.cursor}) is older than the published one (block ${published.cursor})`);
    }
  }

  let snapshotText = null;
  if (await regularFile(join(incoming, 'analytics.json'))) {
    const [snapshot, text] = await json(join(incoming, 'analytics.json'));
    problem = checkSnapshot(snapshot);
    if (problem) throw new Error(problem);
    if (snapshot.throughBlock > state.cursor) throw new Error('the chart data runs past the checkpoint');
    if (await regularFile(join(checkout, 'analytics.json'))) {
      const [published] = await json(join(checkout, 'analytics.json'));
      if (block(published?.throughBlock) && snapshot.throughBlock < published.throughBlock) {
        throw new Error(`the chart data (block ${snapshot.throughBlock}) is older than the published data (block ${published.throughBlock})`);
      }
    }
    snapshotText = text;
  }

  await writeFile(join(checkout, 'state.json'), stateText);
  if (snapshotText !== null) await writeFile(join(checkout, 'analytics.json'), snapshotText);
  return { cursor: state.cursor, published: snapshotText !== null };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [incoming, checkout] = process.argv.slice(2);
  if (!incoming || !checkout) {
    console.error('Usage: node publish-check.mjs <incoming directory> <data branch checkout>');
    process.exit(1);
  }
  try {
    const result = await publish(resolve(incoming), resolve(checkout));
    console.log(`Checked: checkpoint at block ${result.cursor}${result.published ? ', chart data included' : ', no chart data yet'}.`);
  } catch (error) {
    console.error(`Not published: ${error.message}`);
    process.exit(1);
  }
}
