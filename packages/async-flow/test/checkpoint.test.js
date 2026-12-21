// eslint-disable-next-line import/order
import { test, getBaggage, annihilate } from './prepare-test-env-ava.js';

import { Fail } from '@endo/errors';
import { E } from '@endo/eventual-send';
import { makeMarshal } from '@endo/marshal';
import { Far } from '@endo/pass-style';
import { makeHeapZone } from '@agoric/zone/heap.js';
import { makeDurableZone } from '@agoric/zone/durable.js';
import { prepareVowTools, toPassableCap } from '@agoric/vow';
import { prepareAsyncFlowTools } from '../src/async-flow.js';
import { prepareLogStore } from '../src/log-store.js';
import { prepareBijection } from '../src/bijection.js';
import { makeReplayMembraneForTesting } from '../src/replay-membrane.js';
import { assertCompleteLog } from '../src/checkpoint.js';
import { FLOW_CHECKPOINT_FORMAT } from '../src/type-guards.js';
import {
  makeCheckpointWorld,
  makeExternalRecords,
  quiesce,
} from './_checkpoint-world.js';
import { scenarios } from './_checkpoint-scenarios.js';

/**
 * @import {Zone} from '@agoric/base-zone'
 * @import {LogEntry} from '../src/types.js'
 */

/**
 * A guest and host small enough to inspect logs by hand. The guest makes
 * one synchronous call, awaits a vow, then makes another call.
 *
 * @param {Zone} zone
 * @param {object} [opts]
 * @param {(entries?: LogEntry[]) => any} [opts.makeLogStore]
 */
const makeSimple = (zone, { makeLogStore } = {}) => {
  const vowTools = prepareVowTools(zone);
  /** @type {Error[]} */
  const panics = [];
  const tools = prepareAsyncFlowTools(zone, {
    vowTools,
    makeLogStore,
    panicHandler: e => {
      panics.push(e);
    },
  });
  const kit = vowTools.makeVowKit();
  const calls = [];
  const svc = zone.exo('Svc', undefined, {
    op(x) {
      calls.push(x);
      return x * 2;
    },
    wait() {
      calls.push('wait');
      return kit.vow;
    },
  });
  const guest = async s => {
    const a = s.op(1);
    const b = await s.wait();
    return a + b + s.op(2);
  };
  const makeKit = tools.prepareAsyncFlowKit(zone, 'Simple', guest);
  return { vowTools, tools, panics, kit, calls, svc, makeKit };
};

/**
 * Stop an exported activation from acting again in this process. A Failed
 * flow ignores settlements, but `adminAsyncFlow.wakeAll()` would restart it.
 *
 * @param {{ admin: { panic: (err: Error) => never } }} kit
 */
const fence = kit => {
  try {
    kit.admin.panic(Error('exported'));
  } catch {
    // panic always throws
  }
};

test('exportCheckpoint is a passable record with the unfiltered log', async t => {
  const { makeKit, svc } = makeSimple(makeHeapZone());
  const { flow } = makeKit([svc]);
  await quiesce();
  const cp = flow.exportCheckpoint();
  t.is(cp.format, FLOW_CHECKPOINT_FORMAT);
  t.is(cp.tag, 'Simple');
  t.deepEqual(cp.activationArgs, [svc]);
  t.deepEqual(
    cp.log.map(([op]) => op),
    ['startGeneration', 'checkCall', 'doReturn', 'checkCall', 'doReturn'],
  );
  t.deepEqual(cp.log.slice(1), flow.dump(), 'dump() omits only generations');
});

test('restore keeps old generation entries and marks new ones', async t => {
  const scenario = scenarios.publish;
  const records = makeExternalRecords();
  const w1 = makeCheckpointWorld({ scenario, records });
  w1.start();
  await quiesce();
  const text = w1.exportText();
  const opsOf = flow => flow.exportCheckpoint().log.map(([op]) => op);
  const before = opsOf(w1.getFlow());
  t.deepEqual(before, [
    'startGeneration',
    'checkCall',
    'doReturn',
    'checkCall',
    'doReturn',
  ]);

  const w2 = makeCheckpointWorld({ scenario, records });
  w2.restore(text);
  await quiesce();
  t.deepEqual(opsOf(w2.getFlow()), before, 'replay appends nothing');

  w2.settle('op1', 'fulfilled', true);
  await quiesce();
  t.deepEqual(opsOf(w2.getFlow()), [
    ...before,
    // Appended by the restored activation. Its zone's generation count
    // starts again at 0: generations are not unique across zones.
    'startGeneration',
    'doFulfill',
    'checkCall',
    'doReturn',
  ]);
  t.deepEqual(
    w2
      .getFlow()
      .exportCheckpoint()
      .log.filter(([op]) => op === 'startGeneration'),
    [
      ['startGeneration', 0],
      ['startGeneration', 0],
    ],
  );
});

test('generation entries do not affect replay', async t => {
  for (const keepGenerations of [true, false]) {
    const first = makeSimple(makeHeapZone());
    const firstKit = first.makeKit([first.svc]);
    await quiesce();
    const cp = firstKit.flow.exportCheckpoint();
    fence(firstKit);
    const log = keepGenerations
      ? cp.log
      : cp.log.filter(([op]) => op !== 'startGeneration');
    const second = makeSimple(makeHeapZone());
    const { flow: flow2 } = second.tools.restoreAsyncFlowKit(
      second.makeKit,
      harden({ ...cp, log }),
    );
    first.kit.resolver.resolve(10);
    await quiesce();
    t.is(await second.vowTools.when(flow2.getOutcome()), 16);
    t.deepEqual(first.calls, [1, 'wait', 2], 'replay made no calls');
    t.deepEqual(second.panics, []);
  }
});

test('export is refused for Done and Failed flows', async t => {
  const { makeKit, svc, kit, vowTools } = makeSimple(makeHeapZone());
  const { flow } = makeKit([svc]);
  kit.resolver.resolve(10);
  await vowTools.when(flow.getOutcome());
  t.is(flow.getFlowState(), 'Done');
  t.throws(() => flow.exportCheckpoint(), {
    message: 'Cannot export a checkpoint of a "Done" flow',
  });

  const s2 = makeSimple(makeHeapZone());
  const { flow: flow2, admin } = s2.makeKit([s2.svc]);
  t.throws(() => admin.panic(Error('boom')));
  t.is(flow2.getFlowState(), 'Failed');
  t.throws(() => flow2.exportCheckpoint(), {
    message: 'Cannot export a checkpoint of a "Failed" flow',
  });
});

test('export is refused while a host call is in progress', async t => {
  const zone = makeHeapZone();
  const vowTools = prepareVowTools(zone);
  const tools = prepareAsyncFlowTools(zone, { vowTools });
  let flow;
  let exportError;
  const svc = Far('Svc', {
    snapshot() {
      try {
        flow.exportCheckpoint();
      } catch (e) {
        exportError = e;
      }
      return 'ok';
    },
  });
  const makeKit = tools.prepareAsyncFlowKit(zone, 'MidCall', async s => {
    // Defer the call so that `flow` is assigned first.
    await null;
    return s.snapshot();
  });
  ({ flow } = makeKit([svc]));
  t.is(await vowTools.when(flow.getOutcome()), 'ok');
  t.regex(exportError.message, /log ends inside call 0/);
});

/**
 * Valid entries for `assertCompleteLog`. Host values are irrelevant to it.
 *
 * @type {any[]}
 */
const completeLog = [
  ['startGeneration', 0],
  ['checkCall', 'h', 'op', [1], 0],
  ['doReturn', 0, 2],
  ['doFulfill', 'v', 10],
  ['startGeneration', 1],
  ['checkSendOnly', 'h', 'op', [], 3],
  ['checkCall', 'h', 'op', [2], 4],
  ['doThrow', 4, 'err'],
];

test('assertCompleteLog accepts complete logs', t => {
  t.notThrows(() => assertCompleteLog(completeLog));
  t.notThrows(() => assertCompleteLog([]));
});

for (const [title, log, message] of [
  ['ends inside a call', completeLog.slice(0, -1), /log ends inside call 4/],
  [
    'is missing an entry',
    [...completeLog.slice(0, 3), ...completeLog.slice(4)],
    /has callIndex 3, expected 2/,
  ],
  [
    'has a generation inside a call',
    [completeLog[1], ['startGeneration', 0], completeLog[2]],
    /expected outcome of call 0, got "startGeneration"/,
  ],
  [
    'has an outcome for another call',
    [completeLog[1], ['doReturn', 7, 2]],
    /outcome for call 7, expected 0/,
  ],
  ['has an outcome without a call', [['doReturn', 0, 2]], /unexpected/],
]) {
  test(`assertCompleteLog rejects a log that ${title}`, t => {
    t.throws(() => assertCompleteLog(/** @type {any} */ (log)), { message });
  });
}

test('restoreAsyncFlowKit rejects malformed checkpoints', async t => {
  const first = makeSimple(makeHeapZone());
  const { flow } = first.makeKit([first.svc]);
  await quiesce();
  const cp = flow.exportCheckpoint();
  const second = makeSimple(makeHeapZone());
  const restore = c =>
    second.tools.restoreAsyncFlowKit(second.makeKit, harden(c));

  t.throws(() => restore({ ...cp, log: cp.log.slice(0, -1) }), {
    message: /log ends inside call 2/,
  });
  t.throws(() => restore({ ...cp, format: 'async-flow-checkpoint@0' }), {
    message: /Unsupported checkpoint format/,
  });
  t.throws(() => restore({ ...cp, tag: 'Other' }), {
    message: 'Checkpoint of "Other" cannot restore "Simple"',
  });
  const { log: _, ...noLog } = cp;
  t.throws(() => restore(noLog), { message: /^checkpoint: / });
  t.throws(() => restore({ ...cp, log: [['doLater', 1]] }), {
    message: /^checkpoint: /,
  });
  t.throws(() => second.tools.restoreAsyncFlowKit(first.makeKit, harden(cp)), {
    message: /Not from prepareAsyncFlowKit of these tools/,
  });
  t.deepEqual(second.calls, []);
  t.deepEqual(second.panics, []);
});

test('replay of a log that ends inside a call fails the flow', async t => {
  // Bypass checkpoint validation by injecting a pre-filled log store, as a
  // host with a custom `makeLogStore` could.
  const first = makeSimple(makeHeapZone());
  const { flow } = first.makeKit([first.svc]);
  await quiesce();
  const truncated = flow.exportCheckpoint().log.slice(0, -1);

  const zone2 = makeHeapZone();
  const baseMakeLogStore = prepareLogStore(zone2);
  let staged = truncated;
  const second = makeSimple(zone2, {
    makeLogStore: () => {
      const log = baseMakeLogStore(staged);
      staged = [];
      return log;
    },
  });
  const { flow: flow2 } = second.makeKit([first.svc]);
  await quiesce();
  t.is(flow2.getFlowState(), 'Failed');
  t.regex(
    flow2.getOptFatalProblem()?.message ?? '',
    /replay log ended inside call 2/,
  );
  // Before the fix, the guest saw a TypeError as if the host threw, and the
  // flow completed.
  t.deepEqual(first.calls, [1, 'wait']);
});

test('documents: export does not stop the exporting activation', async t => {
  // Two activations of one checkpoint in one process both act, because
  // nothing fences the original. The fresh-process harness fences by
  // exiting in the same turn as the export.
  const first = makeSimple(makeHeapZone());
  const { flow } = first.makeKit([first.svc]);
  await quiesce();
  const cp = flow.exportCheckpoint();
  const { flow: flow2 } = first.tools.restoreAsyncFlowKit(first.makeKit, cp);
  first.kit.resolver.resolve(10);
  await quiesce();
  t.is(await first.vowTools.when(flow.getOutcome()), 16);
  t.is(await first.vowTools.when(flow2.getOutcome()), 16);
  t.deepEqual(first.calls, [1, 'wait', 2, 2], 'op(2) performed twice');
});

test('limitation: a conflicting redelivered settlement is ignored', async t => {
  const scenario = scenarios.publish;
  const records = makeExternalRecords();
  const w1 = makeCheckpointWorld({ scenario, records });
  w1.start();
  await quiesce();
  w1.settle('op1', 'fulfilled', true);
  await quiesce();
  const text = w1.exportText();

  // The external record now disagrees with the log.
  records.ops.op1.value = false;
  const w2 = makeCheckpointWorld({ scenario, records });
  w2.restore(text);
  await quiesce();
  t.is(w2.getFlow().getFlowState(), 'Running', 'log wins; no divergence');
  w2.settle('op2', 'fulfilled', { views: 7 });
  t.is(await w2.getOutcome(), 7);
});

test('a durable-zone flow exports a checkpoint a heap zone restores', async t => {
  annihilate();
  const durableZone = makeDurableZone(getBaggage(), 'durableRoot');
  const first = makeSimple(durableZone);
  const firstKit = first.makeKit([first.svc]);
  await quiesce();
  const cp = firstKit.flow.exportCheckpoint();
  t.is(firstKit.flow.getFlowState(), 'Running', 'unaffected by export');
  fence(firstKit);

  const second = makeSimple(makeHeapZone());
  const { flow: flow2 } = second.tools.restoreAsyncFlowKit(second.makeKit, cp);
  first.kit.resolver.resolve(10);
  await quiesce();
  t.is(await second.vowTools.when(flow2.getOutcome()), 16);
  t.deepEqual(first.calls, [1, 'wait', 2]);
});

test('restoring one checkpoint into two independent heaps forks it', async t => {
  const scenario = scenarios.publish;
  const records = makeExternalRecords();
  const w1 = makeCheckpointWorld({ scenario, records });
  w1.start();
  await quiesce();
  const text = w1.exportText();
  w1.fence();
  // Approval arrives while no process runs; only the records know.
  Object.assign(records.ops.op1, {
    status: 'fulfilled',
    value: true,
    settledSeq: records.nextSettledSeq,
  });
  records.nextSettledSeq += 1;

  // Two hosts restore the same checkpoint against the same records.
  const w2 = makeCheckpointWorld({ scenario, records });
  const w3 = makeCheckpointWorld({ scenario, records });
  w2.restore(text);
  w3.restore(text);
  await quiesce();
  // Replay is identical and calls nothing again...
  t.is(records.invocations.createDraft, 1);
  t.is(records.invocations.requestApproval, 1);
  // ...but each fork then acts on its own. Nothing in the checkpoint can
  // prevent this; a host must ensure one restoration (e.g., a lease).
  t.is(records.invocations.publish, 2);
  t.deepEqual(
    Object.keys(records.ops).filter(id => records.ops[id].method === 'publish'),
    ['op2', 'op3'],
  );
  w2.settle('op2', 'fulfilled', { views: 2 });
  w3.settle('op3', 'fulfilled', { views: 3 });
  t.is(await w2.getOutcome(), 2);
  t.is(await w3.getOutcome(), 3);
});

/**
 * A guest's `E(...)` through the membrane, which async-flow itself does not
 * yet allow. The membrane makes the vow for the send's result, so no host
 * created it.
 *
 * @param {Zone} zone
 * @param {any} pingee
 * @param {LogEntry[]} [initialLog]
 * @param {ReturnType<typeof prepareVowTools>} [vowTools]
 */
const makeSendingMembrane = (
  zone,
  pingee,
  initialLog = undefined,
  vowTools = prepareVowTools(zone),
) => {
  const log = prepareLogStore(zone)(initialLog);
  const bijection = prepareBijection(zone)();
  const membrane = makeReplayMembraneForTesting({
    log,
    bijection,
    vowTools,
    watchWake: () => {},
    panic: problem => Fail`panic over ${problem}`,
    __eventualSendForTesting: true,
  });
  const guestPingee = membrane.hostToGuest(pingee);
  membrane.wake();
  const sent = E(guestPingee).ping('send');
  void E.sendOnly(guestPingee).ping('sendOnly');
  guestPingee.ping('call');
  return { log, sent };
};

/**
 * Marshal a log whose vows the host did not all create, minting IDs for
 * them. A host that only names what it created would refuse (tested).
 *
 * @param {Map<any, string>} known
 */
const makeMintingMarshal = known => {
  let next = 0;
  return makeMarshal(
    val => {
      if (!known.has(val)) {
        known.set(val, `vow:unaccounted:${(next += 1)}`);
      }
      return known.get(val);
    },
    undefined,
    { serializeBodyFormat: 'smallcaps', errorTagging: 'off' },
  );
};

test('eventual-send entries are complete logs and replay without resending', async t => {
  let pings = 0;
  const pingee = Far('Pingee', {
    ping() {
      pings += 1;
    },
  });
  const first = makeSendingMembrane(makeHeapZone(), pingee);
  t.is(await first.sent, undefined);
  await quiesce();
  t.is(pings, 3);
  const entries = first.log.dumpUnfiltered();
  t.deepEqual(
    entries.map(([op]) => op),
    // Eventual sends are queued, so the synchronous call is logged first.
    [
      'startGeneration',
      'checkCall',
      'doReturn',
      'checkSend',
      'doReturn',
      'checkSendOnly',
      'doFulfill',
    ],
  );
  t.notThrows(() => assertCompleteLog(/** @type {any} */ (entries)));

  const strict = makeMarshal(
    val => (val === pingee ? 'cap:pingee' : Fail`no stable ID for ${val}`),
    undefined,
    { serializeBodyFormat: 'smallcaps', errorTagging: 'off' },
  );
  t.throws(() => strict.toCapData(harden(entries)), {
    message: /no stable ID for .*VowInternalsKit vowV0/,
  });

  const capData = makeMintingMarshal(
    new Map([[pingee, 'cap:pingee']]),
  ).toCapData(harden(entries));
  const zone2 = makeHeapZone();
  const vowTools2 = prepareVowTools(zone2);
  let pings2 = 0;
  const pingee2 = Far('Pingee', {
    ping() {
      pings2 += 1;
    },
  });
  const { fromCapData } = makeMarshal(undefined, slot =>
    slot === 'cap:pingee' ? pingee2 : toPassableCap(vowTools2.makeVowKit().vow),
  );
  const second = makeSendingMembrane(
    zone2,
    pingee2,
    /** @type {any} */ (fromCapData(capData)),
    vowTools2,
  );
  t.is(await second.sent, undefined, 'logged fulfillment replayed');
  t.false(second.log.isReplaying());
  t.is(pings2, 0, 'nothing resent or recalled');
});

test('a send result pending at checkpoint outlives its host', async t => {
  // The send's result vow lived in the exporting process. After restore,
  // nothing can settle it, so the restoring host must decide its fate.
  const pingee = Far('Pingee', {
    // A result that never arrives, for the eventual send only. (A
    // synchronous host call cannot return a promise.)
    ping: kind => (kind === 'send' ? new Promise(() => {}) : undefined),
  });
  const first = makeSendingMembrane(makeHeapZone(), pingee);
  await quiesce();
  const entries = first.log.dumpUnfiltered();
  t.false(entries.some(([op]) => op === 'doFulfill'));
  const known = new Map([[pingee, 'cap:pingee']]);
  const capData = makeMintingMarshal(known).toCapData(harden(entries));

  const zone2 = makeHeapZone();
  const vowTools2 = prepareVowTools(zone2);
  const pingee2 = Far('Pingee', {
    ping: () => Fail`must not be called`,
  });
  const { fromCapData } = makeMarshal(undefined, slot => {
    if (slot === 'cap:pingee') return pingee2;
    // Unaccounted for: its host is gone. Settle it as ended.
    const { vow, resolver } = vowTools2.makeVowKit();
    resolver.reject(harden(Error(`vow host ended: ${slot}`)));
    return toPassableCap(vow);
  });
  const second = makeSendingMembrane(
    zone2,
    pingee2,
    /** @type {any} */ (fromCapData(capData)),
    vowTools2,
  );
  await t.throwsAsync(second.sent, {
    message: 'vow host ended: vow:unaccounted:1',
  });
});
