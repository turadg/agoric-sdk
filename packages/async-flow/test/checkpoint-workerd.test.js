/**
 * @file Checkpoint conformance in Cloudflare workerd, one workerd process
 * per phase. Opt-in: set WORKERD to a workerd binary, e.g.
 *
 *     npm install --prefix /tmp/wd workerd
 *     WORKERD=/tmp/wd/node_modules/.bin/workerd \
 *       yarn ava test/checkpoint-workerd.test.js
 */
/* eslint-disable import/no-extraneous-dependencies -- ava and @endo/init are devDependencies */
import '@endo/init/debug.js';

import test from 'ava';
import {
  probeWorkerdEvaluation,
  runScenarioInWorkerd,
} from './_checkpoint-workerd.js';

const { WORKERD } = process.env;
const workerdTest = WORKERD ? test.serial : test.skip;

workerdTest('publish resumes across three workerd processes', async t => {
  const state = await runScenarioInWorkerd(
    /** @type {string} */ (WORKERD),
    'publish',
  );
  t.deepEqual(state.outcome, { status: 'fulfilled', value: 42 });
  t.deepEqual(state.records.invocations, {
    createDraft: 1,
    requestApproval: 1,
    publish: 1,
  });
  const ids = state.processes.map(p => p.pid);
  t.is(new Set(ids).size, 3, 'three distinct isolates');
  t.true(ids.every(id => id.startsWith('workerd:')));
});

workerdTest('settlement known only to the host, in workerd', async t => {
  const state = await runScenarioInWorkerd(
    /** @type {string} */ (WORKERD),
    'boundary',
    { mode: 'unlogged' },
  );
  t.deepEqual(state.outcome, { status: 'fulfilled', value: 42 });
});

workerdTest('Promise.race ordering split across workerd processes', async t => {
  const state = await runScenarioInWorkerd(
    /** @type {string} */ (WORKERD),
    'combinators',
    { steps: [['b'], ['c', 'a']] },
  );
  t.deepEqual(state.outcome, {
    status: 'fulfilled',
    value: {
      first: 'B',
      order: ['b', 'c', 'a'],
      all: ['A', 'B', 'x:c failed'],
    },
  });
});

workerdTest('crash after an effect repeats the call, in workerd', async t => {
  const state = await runScenarioInWorkerd(
    /** @type {string} */ (WORKERD),
    'effects',
  );
  t.is(state.records.effects.naiveTotal, 20);
  t.deepEqual(state.records.effects.charged, { 'pay-1': 10 });
});

workerdTest('activations sharing vows and outcomes, in workerd', async t => {
  const state = await runScenarioInWorkerd(
    /** @type {string} */ (WORKERD),
    'pipeline',
  );
  t.deepEqual(state.outcome, { status: 'fulfilled', value: 'S|SR|T|true' });
});

workerdTest(
  'guests are confined: Compartments evaluate at startup only',
  async t => {
    const { atStartup, atRequest } = await probeWorkerdEvaluation(
      /** @type {string} */ (WORKERD),
    );
    t.deepEqual(atStartup, {
      guestSeesFetch: 'undefined',
      compartmentEvaluate: 2,
    });
    t.regex(
      atRequest.compartmentEvaluate,
      /^EvalError: Code generation from strings disallowed/,
    );
  },
);
