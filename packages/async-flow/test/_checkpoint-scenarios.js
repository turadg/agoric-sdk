/**
 * @file Guests, host capabilities, and per-process phases for the
 * checkpoint conformance tests. Every phase runs in its own process (see
 * `_checkpoint-worker.js`). Phase 0 starts the activation; later phases
 * first restore it from the previous phase's checkpoint.
 *
 * A phase returns what the process does at its end:
 * - `'checkpoint'`: export, persist, and exit in the same turn.
 * - `'outcome'`: wait for the activation's outcome and record it.
 * - `'crash'`: exit, keeping the external records but not checkpointing.
 * A phase may also call `ctx.checkpointNow()` itself, which never returns.
 */
import { Far } from '@endo/pass-style';
import { quiesce } from './_checkpoint-world.js';

/**
 * @import {HostKit, Scenario} from './_checkpoint-world.js'
 */

/**
 * @typedef {object} PhaseContext
 * @property {any} opts JSON options from the test
 * @property {() => never} checkpointNow
 */

/**
 * @typedef {Scenario & {
 *   phases: Array<(w: any, ctx: PhaseContext) => Promise<string>>,
 * }} PhasedScenario
 */

/** @param {HostKit} host */
const makeEditorCaps = host => {
  const editor = Far('Editor', {
    createDraft(text) {
      host.count('createDraft');
      return `draft:${text}`;
    },
    self() {
      host.count('self');
      return editor;
    },
  });
  return { editor };
};

/**
 * The publication workflow from the preliminary experiment: create a draft
 * (synchronous host return), await approval, publish, await publication.
 *
 * @type {PhasedScenario}
 */
const publish = {
  tag: 'Publish',
  guestSource: `(async (editor, approvals, publisher) => {
    const draft = editor.createDraft('hello');
    const approved = await approvals.requestApproval(draft);
    if (!approved) {
      throw Error('not approved');
    }
    const published = await publisher.publish(draft);
    return published.views;
  })`,
  makeCaps: host => ({
    ...makeEditorCaps(host),
    approvals: Far('Approvals', {
      requestApproval(draft) {
        host.count('requestApproval');
        return host.startOp('requestApproval', [draft]);
      },
    }),
    publisher: Far('Publisher', {
      publish(draft) {
        host.count('publish');
        return host.startOp('publish', [draft]);
      },
    }),
  }),
  activationArgs: ({ editor, approvals, publisher }) => [
    editor,
    approvals,
    publisher,
  ],
  phases: [
    async w => {
      w.start();
      await quiesce();
      return 'checkpoint'; // suspended awaiting approval (op1)
    },
    async (w, { opts }) => {
      if (opts.approval === 'reject') {
        w.settle('op1', 'rejected', 'denied');
        return 'outcome';
      }
      w.settle('op1', 'fulfilled', opts.approval ?? true);
      await quiesce();
      if (w.getFlow().getFlowState() === 'Done') {
        return 'outcome'; // the guest declined to publish
      }
      return 'checkpoint'; // suspended awaiting publication (op2)
    },
    async w => {
      w.settle('op2', 'fulfilled', { views: 42 });
      return 'outcome';
    },
  ],
};

/**
 * Settlements around the checkpoint boundary. `opts.mode`:
 * - `'logged'`: the settlement is in the checkpoint's log.
 * - `'unlogged'`: checkpoint in the same turn as the settlement, so only the
 *   external records know of it.
 * `opts.redeliver` (default true): whether the restoring host redelivers.
 *
 * @type {PhasedScenario}
 */
const boundary = {
  ...publish,
  phases: [
    publish.phases[0],
    async (w, ctx) => {
      w.settle('op1', 'fulfilled', true);
      if (ctx.opts.mode === 'unlogged') {
        ctx.checkpointNow();
      }
      await quiesce();
      return 'checkpoint';
    },
    async w => {
      await quiesce();
      if (w.records.ops.op2) {
        w.settle('op2', 'fulfilled', { views: 42 });
      }
      return 'outcome';
    },
  ],
};

/** @type {PhasedScenario} */
const chain = {
  tag: 'Chain',
  guestSource: `(async (counter, n) => {
    let total = 0;
    for (let i = 0; i < n; i += 1) {
      total += await counter.next(i);
    }
    return total;
  })`,
  makeCaps: host => ({
    counter: Far('Counter', {
      next(i) {
        host.count(`next${i}`);
        return host.startOp('next', [i]);
      },
    }),
  }),
  activationArgs: ({ counter }) => [counter, 4],
  phases: [
    async w => {
      w.start();
      await quiesce();
      return 'checkpoint';
    },
    ...[1, 2, 3, 4].map(k => async w => {
      w.settle(`op${k}`, 'fulfilled', 10 ** k);
      await quiesce();
      return k < 4 ? 'checkpoint' : 'outcome';
    }),
  ],
};

/**
 * `opts.order` is a list of process steps; each step settles the listed ops
 * then checkpoints. The last step waits for the outcome.
 *
 * @type {PhasedScenario}
 */
const combinators = {
  tag: 'Combinators',
  guestSource: `(async svc => {
    const a = svc.start('a');
    const b = svc.start('b');
    const c = svc.start('c');
    const order = [];
    for (const [name, p] of [['a', a], ['b', b], ['c', c]]) {
      p.then(
        () => order.push(name),
        () => order.push(name),
      );
    }
    const first = await Promise.race([a, b]);
    const all = await Promise.allSettled([a, b, c]);
    return {
      first,
      order,
      all: all.map(r => r.status === 'fulfilled' ? r.value : 'x:' + r.reason.message),
    };
  })`,
  makeCaps: host => ({
    svc: Far('Svc', {
      start(name) {
        host.count(`start:${name}`);
        return host.startOp('start', [name]);
      },
    }),
  }),
  activationArgs: ({ svc }) => [svc],
  phases: [
    async w => {
      w.start();
      await quiesce();
      return 'checkpoint';
    },
    ...[0, 1, 2].map(step => async (w, { opts }) => {
      const ids = { a: 'op1', b: 'op2', c: 'op3' };
      for (const name of opts.steps[step] || []) {
        if (name === 'c') {
          w.settle(ids[name], 'rejected', 'c failed');
        } else {
          w.settle(ids[name], 'fulfilled', name.toUpperCase());
        }
        await quiesce();
      }
      return step + 1 < opts.steps.length ? 'checkpoint' : 'outcome';
    }),
  ],
};

/**
 * Identity of capabilities and vows across a restore, and the error
 * properties replay preserves. The guest reports what it sees to
 * `journal.note` while live; the same call is checked (not made) on replay,
 * so any difference would fail replay.
 *
 * @type {PhasedScenario}
 */
const identity = {
  tag: 'Identity',
  guestSource: `(async (editor, editorAgain, approvals, journal) => {
    const describe = e => ({
      name: e.name,
      message: e.message,
      isRangeError: e instanceof RangeError,
      hasCause: 'cause' in e,
      ownKeys: Reflect.ownKeys(e).filter(k => k !== 'stack').map(String).sort(),
    });
    const v1 = approvals.shared();
    const v2 = approvals.shared();
    let thrown;
    try {
      approvals.explode();
    } catch (e) {
      thrown = describe(e);
    }
    const seen = {
      sameArg: editor === editorAgain,
      selfIsArg: editor.self() === editor,
      sameVow: v1 === v2,
      thrown,
    };
    journal.note('before', seen);
    let rejected;
    try {
      await v1;
    } catch (e) {
      rejected = describe(e);
    }
    return { seen, rejected, afterSame: editor.self() === editorAgain };
  })`,
  makeCaps: host => {
    let sharedVow;
    return {
      ...makeEditorCaps(host),
      approvals: Far('Approvals', {
        shared() {
          host.count('shared');
          sharedVow ||= host.startOp('shared', []);
          return sharedVow;
        },
        explode() {
          host.count('explode');
          throw RangeError('too big', { cause: Error('inner') });
        },
      }),
      journal: Far('Journal', {
        note(label, value) {
          host.count('note');
          host.records.effects[label] = value;
        },
      }),
    };
  },
  activationArgs: ({ editor, approvals, journal }) => [
    editor,
    editor,
    approvals,
    journal,
  ],
  phases: [
    async w => {
      w.start();
      await quiesce();
      return 'checkpoint';
    },
    async w => {
      w.settle('op1', 'rejected', 'denied');
      return 'outcome';
    },
  ],
};

/**
 * An effect committed externally, then a crash before the next checkpoint.
 * The restored activation replays to the same point and calls again.
 *
 * @type {PhasedScenario}
 */
const effects = {
  tag: 'Effects',
  guestSource: `(async (gate, naivePay, idempotentPay) => {
    await gate.wait();
    naivePay.charge('pay-1', 10);
    idempotentPay.charge('pay-1', 10);
    await gate.wait();
    return 'charged';
  })`,
  makeCaps: host => {
    const { effects: fx } = host.records;
    return {
      gate: Far('Gate', {
        wait() {
          host.count('wait');
          return host.startOp('wait', []);
        },
      }),
      naivePay: Far('NaivePay', {
        charge(_key, amount) {
          host.count('naiveCharge');
          fx.naiveTotal = (fx.naiveTotal || 0) + amount;
        },
      }),
      idempotentPay: Far('IdempotentPay', {
        charge(key, amount) {
          host.count('idempotentCharge');
          fx.charged ||= {};
          if (!(key in fx.charged)) {
            fx.charged[key] = amount;
          }
        },
      }),
    };
  },
  activationArgs: ({ gate, naivePay, idempotentPay }) => [
    gate,
    naivePay,
    idempotentPay,
  ],
  phases: [
    async w => {
      w.start();
      await quiesce();
      return 'checkpoint'; // awaiting op1
    },
    async w => {
      w.settle('op1', 'fulfilled', undefined);
      await quiesce();
      return 'crash'; // both charges committed; no checkpoint
    },
    async w => {
      // Restored from phase 0's checkpoint. op1 is redelivered from records.
      await quiesce();
      const pending = Object.entries(w.records.ops).filter(
        ([_, op]) => op.status === 'pending',
      );
      for (const [opId] of pending) {
        w.settle(opId, 'fulfilled', undefined);
      }
      return 'outcome';
    },
  ],
};

/**
 * Two capabilities with the same interface, to show what replay cannot
 * check about reconstruction.
 *
 * @type {PhasedScenario}
 */
const twins = {
  tag: 'Twins',
  guestSource: `(async (left, right, gate) => {
    left.bump('before');
    await gate.wait();
    left.bump('after');
    return right.bump('after');
  })`,
  makeCaps: host => {
    const makeTwin = name =>
      Far('Twin', {
        bump(when) {
          host.count(`${name}:${when}`);
          return name;
        },
      });
    return {
      left: makeTwin('left'),
      right: makeTwin('right'),
      gate: Far('Gate', {
        wait() {
          host.count('wait');
          return host.startOp('wait', []);
        },
      }),
    };
  },
  activationArgs: ({ left, right, gate }) => [left, right, gate],
  phases: [
    async w => {
      w.start();
      await quiesce();
      return 'checkpoint';
    },
    async w => {
      w.settle('op1', 'fulfilled', undefined);
      return 'outcome';
    },
  ],
};

/**
 * Two activations that share a vow, where the second awaits the first's
 * outcome. Both are checkpointed together, with one slot table.
 *
 * `opts.finishFirstEarly`: complete A before the second checkpoint, so only
 * the external records hold its outcome.
 *
 * @type {PhasedScenario}
 */
const pipeline = {
  tag: 'Pipeline',
  guestSource: '',
  activations: [
    {
      name: 'A',
      tag: 'PipelineA',
      guestSource: `(async svc => {
        const shared = await svc.shared();
        const own = await svc.own('A');
        return shared + own;
      })`,
      args: ({ svc }) => [svc],
    },
    {
      name: 'B',
      tag: 'PipelineB',
      guestSource: `(async (svc, aOutcome, aOutcomeAgain) => {
        const shared = await svc.shared();
        const a = await aOutcome;
        const own = await svc.own('B');
        return [shared, a, own, aOutcome === aOutcomeAgain].join('|');
      })`,
      args: ({ svc }, { A }) => [svc, A, A],
    },
  ],
  makeCaps: host => {
    let sharedVow;
    return {
      svc: Far('Svc', {
        shared() {
          host.count('shared');
          // One external operation, whichever activation asks first. A host
          // would find it in its records; within a process it is cached.
          sharedVow ||= host.startOp('shared', []);
          return sharedVow;
        },
        own(name) {
          host.count(`own:${name}`);
          return host.startOp('own', [name]);
        },
      }),
    };
  },
  phases: [
    async w => {
      w.start();
      await quiesce();
      return 'checkpoint'; // A and B both await the shared op1
    },
    async (w, { opts }) => {
      w.settle('op1', 'fulfilled', 'S');
      await quiesce();
      if (opts.finishFirstEarly) {
        w.settle('op2', 'fulfilled', 'R');
        await quiesce();
      }
      return 'checkpoint';
    },
    async w => {
      await quiesce();
      // Settling A's op lets B start its own, so look again each time.
      for (let more = true; more; ) {
        const pending = Object.entries(w.records.ops).find(
          ([_, op]) => op.status === 'pending',
        );
        more = pending !== undefined;
        if (pending) {
          const [opId, op] = pending;
          w.settle(opId, 'fulfilled', op.args[0] === 'A' ? 'R' : 'T');
          await quiesce();
        }
      }
      return 'outcome';
    },
  ],
};

/** @type {Record<string, PhasedScenario>} */
export const scenarios = harden({
  publish,
  boundary,
  chain,
  combinators,
  identity,
  effects,
  twins,
  pipeline,
});
