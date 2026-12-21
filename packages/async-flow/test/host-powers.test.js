// eslint-disable-next-line import/order
import { test } from './prepare-test-env-ava.js';

import { E } from '@endo/eventual-send';
import { makePromiseKit } from '@endo/promise-kit';
import { Far, makeTagged } from '@endo/pass-style';
import { prepareVowTools } from '@agoric/vow';
import { prepareBasicVowTools } from '@agoric/vow/src/tools.js';
import { makeHeapZone } from '@agoric/zone/heap.js';
import {
  isUpgradeDisconnection,
  makeUpgradeDisconnection,
} from '@agoric/internal/src/upgrade-api.js';

import { prepareLogStore } from '../src/log-store.js';
import { prepareBijection } from '../src/bijection.js';
import { makeReplayMembraneForTesting } from '../src/replay-membrane.js';
import { prepareEndowmentTools } from '../src/endowments.js';
import { prepareBasicAsyncFlowTools } from '../basic.js';
import {
  prepareAsyncFlowTools,
  prepareSwingsetAsyncFlowTools,
} from '../index.js';

/**
 * A host restart that only a non-SwingSet host knows to retry.
 *
 * @param {any} reason
 */
const isHostRestart = reason => reason?.message === 'host restarted';
const hostRestart = () => harden(Error('host restarted'));

const prepareRestartingVowTools = zone =>
  prepareBasicVowTools(zone, {
    isRetryableReason: (reason, prior) =>
      isHostRestart(reason) && !prior ? reason : undefined,
  });

/** A vow whose first shortening fails as if its host had restarted. */
const makeFlakyVow = () => {
  let attempts = 0;
  const vowV0 = Far('VowInternals', {
    shorten: () => {
      attempts += 1;
      return attempts === 1 ? Promise.reject(hostRestart()) : 'pong';
    },
  });
  return makeTagged('Vow', harden({ vowV0 }));
};

const quiesce = async () => {
  for (let i = 0; i < 10; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise(resolve => setImmediate(resolve));
  }
};

/**
 * @param {ReturnType<typeof prepareVowTools>} vowTools
 */
const sendThroughMembrane = vowTools => {
  const zone = makeHeapZone();
  const membrane = makeReplayMembraneForTesting({
    log: prepareLogStore(zone)(),
    bijection: prepareBijection(zone)(),
    vowTools,
    watchWake: () => {},
    panic: problem => {
      throw problem;
    },
    __eventualSendForTesting: true,
  });
  const pingee = Far('Pingee', { ping: () => makeFlakyVow() });
  const guestPingee = membrane.hostToGuest(pingee);
  membrane.wake();
  return E(guestPingee).ping();
};

test('eventual sends shorten with the host vowTools', async t => {
  const vowTools = prepareRestartingVowTools(makeHeapZone());
  t.is(await sendThroughMembrane(vowTools), 'pong');
});

test('SwingSet vowTools do not retry a non-SwingSet restart', async t => {
  const vowTools = prepareVowTools(makeHeapZone());
  await t.throwsAsync(sendThroughMembrane(vowTools), {
    message: 'host restarted',
  });
});

/**
 * @param {Error} reason
 * @param {object} [options]
 */
const rejectEndowment = async (reason, options = {}) => {
  const zone = makeHeapZone();
  // Retries nothing, so the observer sees exactly what the endowment did.
  const vowTools = prepareBasicVowTools(zone);
  const { prepareEndowment } = prepareEndowmentTools(zone, {
    vowTools,
    ...options,
  });
  const { promise, reject } = makePromiseKit();
  const vow = prepareEndowment(zone, 'p', promise);
  reject(reason);
  let settled = 'pending';
  void vowTools.when(vow).then(
    () => (settled = 'fulfilled'),
    err => (settled = `rejected: ${err.message ?? err.upgradeMessage}`),
  );
  await quiesce();
  return settled;
};

test('promise endowment: injected disconnection leaves the vow pending', async t => {
  t.is(
    await rejectEndowment(hostRestart(), {
      isUpgradeDisconnection: isHostRestart,
    }),
    'pending',
  );
  t.is(
    await rejectEndowment(
      /** @type {any} */ (makeUpgradeDisconnection('upgraded', 1)),
      { isUpgradeDisconnection: isHostRestart },
    ),
    'rejected: upgraded',
    'the injected predicate replaces the SwingSet one',
  );
});

test('promise endowment: no disconnection by default', async t => {
  t.is(await rejectEndowment(hostRestart()), 'rejected: host restarted');
  t.is(
    await rejectEndowment(
      /** @type {any} */ (makeUpgradeDisconnection('upgraded', 1)),
    ),
    'rejected: upgraded',
  );
});

test('promise endowment: SwingSet disconnection when injected', async t => {
  const options = { isUpgradeDisconnection };
  t.is(
    await rejectEndowment(hostRestart(), options),
    'rejected: host restarted',
  );
  t.is(
    await rejectEndowment(
      /** @type {any} */ (makeUpgradeDisconnection('upgraded', 1)),
      options,
    ),
    'pending',
  );
});

test('vat.js supplies the SwingSet defaults; basic.js has none', async t => {
  const zone = makeHeapZone();
  const vatTools = prepareSwingsetAsyncFlowTools(zone);
  const basicTools = prepareBasicAsyncFlowTools(makeHeapZone());
  t.is(typeof vatTools.asyncFlow, 'function');
  t.is(typeof basicTools.asyncFlow, 'function');
  t.is(prepareAsyncFlowTools, prepareSwingsetAsyncFlowTools);
});
