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
import {
  makeCheckpointWorld,
  makeExternalRecords,
  quiesce,
} from './_checkpoint-world.js';
import { scenarios } from './_checkpoint-scenarios.js';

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
const scenario = scenarios[scenarioName];
if (!scenario) {
  throw Error(`unknown scenario ${scenarioName}`);
}
const opts = JSON.parse(optionsJSON);
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const phase = state.phase;
const phaseOpts = { ...opts, ...(opts.phaseOptions?.[phase] || {}) };

/** What this process observed, appended to `state.processes`. */
const report = { phase, pid: process.pid };
state.processes.push(report);

const save = () => {
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
};

const w = makeCheckpointWorld({
  scenario,
  records: state.records,
  guestSource: phaseOpts.guestSource,
  slotOverrides: phaseOpts.slotOverrides,
  checkIface: phaseOpts.checkIface,
});

const noteFlow = () => {
  const flow = w.getFlow();
  report.flowState = flow && flow.getFlowState();
  report.panics = w.panics.map(e => e.message);
  const problem = flow && flow.getOptFatalProblem();
  if (problem) {
    report.fatalProblem = problem.message;
  }
};

const checkpointNow = () => {
  noteFlow();
  try {
    state.checkpoint = w.exportText();
    report.exported = true;
    state.phase += 1;
  } catch (err) {
    // E.g., the restored activation failed to replay. Nothing to resume.
    report.exportError = err.message;
    state.done = true;
  }
  save();
  process.exit(0);
};

const main = async () => {
  if (phase > 0) {
    let checkpointText = state.checkpoint;
    if (phaseOpts.tamper) {
      // Edit the serialized checkpoint, e.g., to model a corrupt store.
      const capData = JSON.parse(checkpointText);
      for (const [from, to] of phaseOpts.tamper.slots || []) {
        capData.slots = capData.slots.map(s => (s === from ? to : s));
      }
      for (const [pattern, replacement] of phaseOpts.tamper.body || []) {
        capData.body = capData.body.replace(RegExp(pattern), replacement);
      }
      checkpointText = JSON.stringify(capData);
    }
    try {
      w.restore(checkpointText, { redeliver: phaseOpts.redeliver !== false });
    } catch (err) {
      report.restoreError = err.message;
      state.done = true;
      save();
      return;
    }
  }
  const action = await scenario.phases[phase](w, {
    opts: phaseOpts,
    checkpointNow,
  });
  switch (action) {
    case 'checkpoint': {
      checkpointNow();
      break;
    }
    case 'crash': {
      noteFlow();
      state.phase += 1;
      save();
      process.exit(0);
      break;
    }
    case 'outcome': {
      const outcome = await Promise.race([
        w.getOutcome().then(
          value => ({ status: 'fulfilled', value }),
          reason => ({ status: 'rejected', message: reason.message }),
        ),
        quiesce(20).then(() => ({ status: 'unsettled' })),
      ]);
      noteFlow();
      state.outcome = outcome;
      state.done = true;
      save();
      process.exit(0);
      break;
    }
    default:
      throw Error(`unknown phase action ${action}`);
  }
};

main().catch(err => {
  report.workerError = err.stack;
  state.done = true;
  save();
  process.exit(1);
});
