/**
 * @file One process of a checkpoint conformance run.
 *
 *     node test/_checkpoint-worker.js <scenario> <stateFile> [optionsJSON]
 *
 *     node test/_checkpoint-worker.js --init <stateFile>
 *
 * Reads the state file (external records, and the checkpoint from the
 * previous process, if any), runs the next phase of the scenario in a fresh
 * world, and writes the state file back. A checkpoint is exported, written
 * and followed by `process.exit` in one turn, so the exporting activation
 * cannot act afterwards.
 */
import '@endo/init/debug.js';

import fs from 'node:fs';
import { makeExternalRecords } from './_checkpoint-world.js';
import { runPhase } from './_checkpoint-phase.js';

if (process.argv[2] === '--init') {
  fs.writeFileSync(
    process.argv[3],
    JSON.stringify({
      phase: 0,
      checkpoint: null,
      records: makeExternalRecords(),
      processes: [],
      done: false,
    }),
  );
  process.exit(0);
}

const [scenarioName, stateFile, optionsJSON = '{}'] = process.argv.slice(2);

await runPhase({
  scenarioName,
  state: JSON.parse(fs.readFileSync(stateFile, 'utf8')),
  opts: JSON.parse(optionsJSON),
  processId: process.pid,
  endProcess: (state, code) => {
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
    process.exit(code);
  },
});
