/**
 * @file Checkpoint conformance across fresh Node processes.
 *
 * Each phase of a scenario runs in its own process with its own HeapZone
 * (`_checkpoint-worker.js`). Processes share only a state file holding the
 * marshalled checkpoint and, separately, the host's external records. See
 * `docs/checkpoints.md`.
 *
 * Reproduce one run by hand:
 *
 *     node test/_checkpoint-worker.js --init /tmp/state.json
 *     node test/_checkpoint-worker.js publish /tmp/state.json  # repeat
 *     cat /tmp/state.json  # until "done": true
 */
import test from 'ava';
import { runScenario } from './_checkpoint-driver.js';

const phaseOptions = (phase, opts) => ({ phaseOptions: { [phase]: opts } });

/** @param {any} state */
const flowStates = state => state.processes.map(p => p.flowState);

/** @param {any} state */
const pids = state => new Set(state.processes.map(p => p.pid));

// ////////////////////////////// supported ///////////////////////////////////

test('publish: resumes across three processes; each host call made once', async t => {
  const state = await runScenario('publish');
  t.deepEqual(state.outcome, { status: 'fulfilled', value: 42 });
  t.deepEqual(state.records.invocations, {
    createDraft: 1,
    requestApproval: 1,
    publish: 1,
  });
  t.is(pids(state).size, 3, 'three distinct processes');
  t.deepEqual(flowStates(state), ['Running', 'Running', 'Done']);
  t.true(state.processes.every(p => p.panics.length === 0));
});

test('rejection delivered after restore rejects the outcome', async t => {
  const state = await runScenario('publish', { approval: 'reject' });
  t.deepEqual(state.outcome, { status: 'rejected', message: 'denied' });
  t.deepEqual(state.records.invocations, {
    createDraft: 1,
    requestApproval: 1,
  });
});

test('guest branch on a fulfillment delivered after restore', async t => {
  const state = await runScenario('publish', { approval: false });
  t.deepEqual(state.outcome, { status: 'rejected', message: 'not approved' });
  t.is(state.records.invocations.publish, undefined);
});

test('many consecutive checkpoints and restarts', async t => {
  const state = await runScenario('chain');
  t.deepEqual(state.outcome, { status: 'fulfilled', value: 11110 });
  t.is(pids(state).size, 5);
  t.deepEqual(state.records.invocations, {
    next0: 1,
    next1: 1,
    next2: 1,
    next3: 1,
  });
});

test('settlement already recorded in the checkpoint log', async t => {
  const state = await runScenario('boundary', { mode: 'logged' });
  t.true(state.checkpoint.includes('doFulfill'));
  t.deepEqual(state.outcome, { status: 'fulfilled', value: 42 });
  t.deepEqual(state.records.invocations, {
    createDraft: 1,
    requestApproval: 1,
    publish: 1,
  });
});

test('settlement known only to the host is redelivered after restore', async t => {
  // The checkpoint is taken in the same turn as the settlement, before the
  // membrane logs it. Only the external records know of it.
  const state = await runScenario('boundary', { mode: 'unlogged' });
  const exported = state.processes[1];
  t.true(exported.exported);
  t.deepEqual(state.outcome, { status: 'fulfilled', value: 42 });
  t.deepEqual(state.records.invocations, {
    createDraft: 1,
    requestApproval: 1,
    publish: 1,
  });
});

test('host obligation: without redelivery, the guest is stranded', async t => {
  const state = await runScenario('boundary', {
    mode: 'unlogged',
    ...phaseOptions(2, { redeliver: false }),
  });
  t.deepEqual(state.outcome, { status: 'unsettled' });
  t.is(state.processes[2].flowState, 'Running');
  t.is(state.records.invocations.publish, undefined);
});

/**
 * Expected guest observations for a settlement interleaving.
 *
 * @param {string} first winner of `Promise.race([a, b])`
 * @param {string[]} order in which the guest saw settlements
 */
const combinatorsOutcome = (first, order) => ({
  status: 'fulfilled',
  value: { first, order, all: ['A', 'B', 'x:c failed'] },
});

/** @type {Array<[string, string[][], string, string[]]>} */
const combinatorCases = [
  ['all in one process', [['a', 'b', 'c']], 'A', ['a', 'b', 'c']],
  ['reverse, one process', [['c', 'b', 'a']], 'B', ['c', 'b', 'a']],
  ['split across processes', [['b'], ['c', 'a']], 'B', ['b', 'c', 'a']],
  ['one per process', [['a'], ['c'], ['b']], 'A', ['a', 'c', 'b']],
];
for (const [title, steps, first, order] of combinatorCases) {
  test(`Promise.race and allSettled: ${title}`, async t => {
    const state = await runScenario('combinators', { steps });
    t.deepEqual(state.outcome, combinatorsOutcome(first, order));
    t.deepEqual(state.records.invocations, {
      'start:a': 1,
      'start:b': 1,
      'start:c': 1,
    });
  });
}

test('identity of repeated capabilities and vows; error properties', async t => {
  const state = await runScenario('identity');
  const describedRangeError = {
    name: 'RangeError',
    message: 'too big',
    isRangeError: true,
    // The host error's `cause` does not reach the guest, live or replayed.
    hasCause: false,
    ownKeys: ['message'],
  };
  const seen = {
    sameArg: true,
    selfIsArg: true,
    sameVow: true,
    thrown: describedRangeError,
  };
  // Recorded live in process 1, then re-derived by replay in process 2.
  t.deepEqual(state.records.effects.before, seen);
  t.deepEqual(state.outcome, {
    status: 'fulfilled',
    value: {
      seen,
      rejected: {
        name: 'Error',
        message: 'denied',
        isRangeError: false,
        hasCause: false,
        ownKeys: ['message'],
      },
      afterSame: true,
    },
  });
  // `self` is called once live before the checkpoint and once after restore.
  t.deepEqual(state.records.invocations, {
    shared: 2,
    explode: 1,
    self: 2,
    note: 1,
  });
});

// ////////////////////////// replay divergence ///////////////////////////////

const divergent = {
  'method name': `(async (editor, approvals) => {
    const draft = editor.self() && 'draft:hello';
    return approvals.requestApproval(draft);
  })`,
  arguments: `(async (editor, approvals) => {
    const draft = editor.createDraft('goodbye');
    return approvals.requestApproval(draft);
  })`,
  'call order': `(async (editor, approvals) => {
    const p = approvals.requestApproval('draft:hello');
    editor.createDraft('hello');
    return p;
  })`,
};

for (const [title, guestSource] of Object.entries(divergent)) {
  test(`divergent replay (${title}) fails without calling the host`, async t => {
    const state = await runScenario(
      'publish',
      phaseOptions(1, { guestSource }),
    );
    const restored = state.processes[1];
    t.is(restored.flowState, 'Failed');
    t.regex(restored.fatalProblem, /^replay 0:/);
    t.regex(restored.exportError, /Cannot export a checkpoint of a "Failed"/);
    t.deepEqual(state.records.invocations, {
      createDraft: 1,
      requestApproval: 1,
    });
    t.is(state.outcome, undefined);
  });
}

// ///////////////////////// capability reconstruction ////////////////////////

test('unknown capability slot is rejected before restore', async t => {
  const state = await runScenario(
    'publish',
    phaseOptions(1, { tamper: { slots: [['cap:editor', 'cap:nobody']] } }),
  );
  t.is(state.processes[1].restoreError, 'cannot reconstruct slot "cap:nobody"');
  t.is(state.processes[1].flowState, undefined);
});

test('vow slot for an unknown external operation is rejected', async t => {
  const state = await runScenario(
    'publish',
    phaseOptions(1, { tamper: { slots: [['vow:op1', 'vow:op99']] } }),
  );
  t.is(state.processes[1].restoreError, 'unknown external operation "op99"');
});

test('reconstruction with the wrong interface is rejected by the host', async t => {
  const state = await runScenario(
    'publish',
    phaseOptions(1, { slotOverrides: { 'cap:editor': 'cap:publisher' } }),
  );
  t.is(
    state.processes[1].restoreError,
    'slot "cap:editor" reconstructed as "Alleged: Publisher", expected "Alleged: Editor"',
  );
});

test('wrong interface, unchecked by the host: replay fails', async t => {
  const state = await runScenario(
    'publish',
    phaseOptions(1, {
      slotOverrides: { 'cap:editor': 'cap:publisher' },
      checkIface: false,
    }),
  );
  const restored = state.processes[1];
  t.is(restored.flowState, 'Failed');
  t.regex(restored.fatalProblem, /before finishing replay/);
  t.deepEqual(state.records.invocations, {
    createDraft: 1,
    requestApproval: 1,
  });
});

test('limitation: swapped same-interface capabilities replay silently', async t => {
  const normal = await runScenario('twins');
  t.deepEqual(normal.outcome, { status: 'fulfilled', value: 'right' });
  t.is(normal.records.invocations['left:after'], 1);

  const swapped = await runScenario(
    'twins',
    phaseOptions(1, {
      slotOverrides: { 'cap:left': 'cap:right', 'cap:right': 'cap:left' },
    }),
  );
  // Replay cannot tell: it compares only with what the same restore made.
  // Live calls after restore then reach the wrong objects.
  t.is(swapped.processes[1].flowState, 'Done');
  t.deepEqual(swapped.outcome, { status: 'fulfilled', value: 'left' });
  t.is(swapped.records.invocations['left:after'], 1, 'right:after misrouted');
  t.is(swapped.records.invocations['right:after'], 1, 'left:after misrouted');
});

// ////////////////////////// malformed checkpoints ///////////////////////////

test('checkpoint of another format version is rejected', async t => {
  const state = await runScenario(
    'publish',
    phaseOptions(1, {
      tamper: {
        body: [['async-flow-checkpoint@1', 'async-flow-checkpoint@2']],
      },
    }),
  );
  t.is(
    state.processes[1].restoreError,
    'Unsupported checkpoint format "async-flow-checkpoint@2"; expected "async-flow-checkpoint@1"',
  );
});

test('checkpoint of another guest tag is rejected', async t => {
  const state = await runScenario(
    'publish',
    phaseOptions(1, {
      tamper: { body: [['"tag":"Publish"', '"tag":"Other"']] },
    }),
  );
  t.is(
    state.processes[1].restoreError,
    'Checkpoint of "Other" cannot restore "Publish"',
  );
});

test('checkpoint truncated inside a call is rejected', async t => {
  // Drop the final `doReturn` of the requestApproval call.
  const state = await runScenario(
    'publish',
    phaseOptions(1, {
      tamper: {
        body: [[/,\["doReturn",2,\{[^\]]*\}\}\]\]/.source, ']']],
      },
    }),
  );
  t.regex(state.processes[1].restoreError ?? '', /log ends inside call 2/);
});

// //////////////////////////// external effects //////////////////////////////

test('crash after an effect and before a checkpoint repeats the call', async t => {
  const state = await runScenario('effects');
  t.deepEqual(state.outcome, { status: 'fulfilled', value: 'charged' });
  // The restored activation replays from the older checkpoint and calls
  // both charge methods again. Replay only avoids calls the log records.
  t.is(state.records.invocations.naiveCharge, 2);
  t.is(state.records.invocations.idempotentCharge, 2);
  // A naive host applied the effect twice. A host that keys effects by an
  // identity the guest supplies applied it once.
  t.is(state.records.effects.naiveTotal, 20);
  t.deepEqual(state.records.effects.charged, { 'pay-1': 10 });
});

// /////////////////////// several activations, one host //////////////////////

test('activations sharing a vow and an outcome, restored together', async t => {
  const state = await runScenario('pipeline');
  // B awaited A's outcome. A's restored activation has a new outcome vow;
  // the host stood in for the old one with a vow it resolved to the new.
  t.deepEqual(state.outcome, { status: 'fulfilled', value: 'S|SR|T|true' });
  t.deepEqual(state.records.outcomes, {
    A: { status: 'fulfilled', value: 'SR' },
    B: { status: 'fulfilled', value: 'S|SR|T|true' },
  });
  // One settlement of the shared op woke both; nothing was called twice.
  t.deepEqual(state.records.invocations, {
    shared: 2,
    'own:A': 1,
    'own:B': 1,
  });
  t.is(pids(state).size, 3);
});

test('an outcome known only to the host records reaches a restored waiter', async t => {
  // A completes before the second checkpoint, so only B is exported, and
  // A's outcome reaches B in the next process only through the records.
  const state = await runScenario('pipeline', { finishFirstEarly: true });
  const exported = JSON.parse(JSON.parse(state.checkpoint).body.slice(1));
  t.deepEqual(Object.keys(exported), ['B']);
  t.deepEqual(state.outcome, { status: 'fulfilled', value: 'S|SR|T|true' });
  t.deepEqual(state.records.invocations, {
    shared: 2,
    'own:A': 1,
    'own:B': 1,
  });
});
