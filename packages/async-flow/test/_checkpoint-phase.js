/**
 * @file Run one phase of a checkpoint scenario in a fresh world. Shared by
 * the Node worker (`_checkpoint-worker.js`) and the workerd worker
 * (`_checkpoint-workerd.js`), which differ only in how a process ends.
 */
import { makeCheckpointWorld, quiesce } from './_checkpoint-world.js';
import { scenarios } from './_checkpoint-scenarios.js';

const ENDED = harden(Error('process ended'));

/**
 * @param {object} args
 * @param {string} args.scenarioName
 * @param {any} args.state mutated, then passed to `endProcess`
 * @param {any} args.opts
 * @param {string | number} args.processId
 * @param {(state: any, code: number) => void} args.endProcess called once,
 *   in the turn the process ends. Node exits there; workerd responds.
 * @param {Record<string, Function>} [args.guestFuncs] guests by tag, already evaluated
 */
export const runPhase = async ({
  scenarioName,
  state,
  opts,
  processId,
  endProcess,
  guestFuncs = {},
}) => {
  const scenario = scenarios[scenarioName];
  if (!scenario) {
    throw Error(`unknown scenario ${scenarioName}`);
  }
  const phase = state.phase;
  const phaseOpts = { ...opts, ...(opts.phaseOptions?.[phase] || {}) };

  /** What this process observed, appended to `state.processes`. */
  const report = { phase, pid: processId };
  state.processes.push(report);

  /** @type {ReturnType<typeof makeCheckpointWorld> | undefined} */
  let world;

  /** @param {number} [code] */
  const end = (code = 0) => {
    // Whatever still runs in this realm (e.g. workerd keeps the isolate
    // until the driver kills it) can no longer reach the host.
    world?.fence();
    endProcess(state, code);
    throw ENDED;
  };

  const makeWorld = () =>
    makeCheckpointWorld({
      scenario,
      records: state.records,
      guestSource: phaseOpts.guestSource,
      // A guest given as source (e.g., to test divergence) is evaluated.
      guestFuncs: phaseOpts.guestSource ? {} : guestFuncs,
      slotOverrides: phaseOpts.slotOverrides,
      checkIface: phaseOpts.checkIface,
    });

  const noteFlow = () => {
    const w = /** @type {NonNullable<typeof world>} */ (world);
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
      state.checkpoint = /** @type {NonNullable<typeof world>} */ (
        world
      ).exportText();
      report.exported = true;
      state.phase += 1;
    } catch (err) {
      // E.g., the restored activation failed to replay. Nothing to resume.
      report.exportError = err.message;
      state.done = true;
    }
    return end();
  };

  const main = async () => {
    world = makeWorld();
    const w = world;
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
        w.restore(checkpointText, {
          redeliver: phaseOpts.redeliver !== false,
        });
      } catch (err) {
        report.restoreError = err.message;
        state.done = true;
        return end();
      }
    }
    const action = await scenario.phases[phase](w, {
      opts: phaseOpts,
      checkpointNow,
    });
    switch (action) {
      case 'checkpoint': {
        return checkpointNow();
      }
      case 'crash': {
        noteFlow();
        state.phase += 1;
        return end();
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
        return end();
      }
      default:
        throw Error(`unknown phase action ${action}`);
    }
  };

  try {
    await main();
  } catch (err) {
    if (err === ENDED) return;
    report.workerError = err.stack || err.message;
    state.done = true;
    try {
      end(1);
    } catch {
      // ENDED
    }
  }
};
harden(runPhase);
