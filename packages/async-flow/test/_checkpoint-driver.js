/**
 * @file Run a checkpoint scenario as a sequence of fresh Node processes.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

export const workerPath = fileURLToPath(
  new URL('./_checkpoint-worker.js', import.meta.url),
);

const MAX_PROCESSES = 10;

/**
 * @param {string} scenario
 * @param {object} [opts] JSON options for every phase; `phaseOptions[n]`
 *   adds options for phase `n` only
 * @returns {Promise<any>} the final state file contents
 */
export const runScenario = async (scenario, opts = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'async-flow-checkpoint-'));
  const stateFile = join(dir, 'state.json');
  try {
    await execFileP(process.execPath, [workerPath, '--init', stateFile]);
    /** @type {any} */
    let state;
    for (let i = 0; i < MAX_PROCESSES; i += 1) {
      const args = [workerPath, scenario, stateFile, JSON.stringify(opts)];
      await execFileP(process.execPath, args).catch(err => {
        // The worker records its own failure in the state file.
        if (err.code !== 1) throw err;
      });
      state = JSON.parse(await readFile(stateFile, 'utf8'));
      if (state.done) {
        return state;
      }
    }
    throw Error(`${scenario} did not finish in ${MAX_PROCESSES} processes`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};
