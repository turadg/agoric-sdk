import { annotateError, Fail, makeError, q, X } from '@endo/errors';
import { E } from '@endo/eventual-send';
import { M, mustMatch } from '@endo/patterns';
import { makeScalarWeakMapStore } from '@agoric/store';
import { PromiseWatcherI } from '@agoric/base-zone';
import { prepareBasicVowTools } from '@agoric/vow/src/tools.js';
import { toPassableCap, VowShape } from '@agoric/vow/src/vow-utils.js';
import { makeReplayMembrane } from './replay-membrane.js';
import { prepareLogStore } from './log-store.js';
import { prepareBijection } from './bijection.js';
import { prepareEndowmentTools } from './endowments.js';
import {
  LogEntryShape,
  FlowStateShape,
  FlowCheckpointShape,
  FLOW_CHECKPOINT_FORMAT,
} from './type-guards.js';
import { assertCompleteLog } from './checkpoint.js';

/**
 * @import {WeakMapStore, MapStore} from '@agoric/store'
 * @import {Zone} from '@agoric/base-zone'
 * @import {Vow} from '@agoric/vow'
 * @import {FlowCheckpoint, FlowState, GuestAsyncFunc, HostAsyncFuncWrapper, HostOf, LogEntry, PreparationOptions} from '../src/types.js'
 * @import {ReplayMembrane} from '../src/replay-membrane.js'
 */

const { defineProperties } = Object;

const AsyncFlowIKit = harden({
  flow: M.interface('Flow', {
    getFlowState: M.call().returns(FlowStateShape),
    restart: M.call().optional(M.boolean()).returns(),
    wake: M.call().returns(),
    getOutcome: M.call().returns(VowShape),
    dump: M.call().returns(M.arrayOf(LogEntryShape)),
    exportCheckpoint: M.call().returns(FlowCheckpointShape),
    getOptFatalProblem: M.call().returns(M.opt(M.error())),
  }),
  admin: M.interface('FlowAdmin', {
    reset: M.call().returns(),
    complete: M.call().returns(),
    panic: M.call(M.error()).returns(M.not(M.any())), // only throws
  }),
  wakeWatcher: PromiseWatcherI,
});

const AdminAsyncFlowI = M.interface('AsyncFlowAdmin', {
  getFailures: M.call().returns(M.mapOf(M.remotable('asyncFlow'), M.error())),
  wakeAll: M.call().returns(),
  getFlowForOutcomeVow: M.call(VowShape).returns(M.opt(M.remotable('flow'))),
});

/**
 * Prepare async-flow tools with no SwingSet dependencies. By default its vows
 * are never retried and a rejected promise endowment is a real rejection. For
 * the SwingSet defaults, use `prepareAsyncFlowTools` from `@agoric/async-flow`
 * (or `@agoric/async-flow/vat.js`).
 *
 * @param {Zone} outerZone
 * @param {PreparationOptions} [outerOptions]
 */
export const prepareBasicAsyncFlowTools = (outerZone, outerOptions = {}) => {
  const {
    vowTools = prepareBasicVowTools(outerZone),
    isUpgradeDisconnection,
    makeLogStore = prepareLogStore(outerZone),
    endowmentTools: { prepareEndowment, unwrap } = prepareEndowmentTools(
      outerZone,
      { vowTools, isUpgradeDisconnection },
    ),
    makeBijection = prepareBijection(outerZone, unwrap),
    panicHandler = err => {
      throw err;
    },
  } = outerOptions;
  const { watch, makeVowKit } = vowTools;

  const failures = outerZone.mapStore('asyncFuncFailures', {
    keyShape: M.remotable('flow'), // flowState === 'Failed'
    valueShape: M.error(),
  });

  const eagerWakers = outerZone.setStore(`asyncFuncEagerWakers`, {
    keyShape: M.remotable('flow'), // flowState !== 'Done'
  });

  /** @type {WeakMapStore<AsyncFlow, ReplayMembrane>} */
  const membraneMap = makeScalarWeakMapStore('membraneFor', {
    keyShape: M.remotable('flow'),
    valueShape: M.remotable('membrane'),
  });

  const hasMembrane = flow => membraneMap.has(flow);
  const getMembrane = flow => membraneMap.get(flow);
  const initMembrane = (flow, membrane) => membraneMap.init(flow, membrane);
  const deleteMembrane = flow => membraneMap.delete(flow);

  /**
   * From each `makeAsyncFlowKit` to the function that restores an activation
   * of the same guest function from a checkpoint. Ephemeral, like the
   * `makeAsyncFlowKit` functions themselves.
   *
   * @type {WeakMap<Function, (checkpoint: FlowCheckpoint) => any>}
   */
  const restorers = new WeakMap();

  /**
   * So we can give out wrapper functions easily and recover flow objects
   * for their activations later.
   */
  const flowForOutcomeVowKey = outerZone.mapStore('flowForOutcomeVow', {
    keyShape: M.remotable('toPassableCap'),
    valueShape: M.remotable('flow'), // flowState !== 'Done'
  });

  /**
   * @param {Zone} zone
   * @param {string} tag
   * @param {GuestAsyncFunc} guestAsyncFunc
   * @param {{ startEager?: boolean }} [options]
   */
  const prepareAsyncFlowKit = (zone, tag, guestAsyncFunc, options = {}) => {
    typeof guestAsyncFunc === 'function' ||
      Fail`guestAsyncFunc must be a callable function ${guestAsyncFunc}`;
    const {
      // May change default to false, once instances reliably wake up
      startEager = true,
    } = options;

    const internalMakeAsyncFlowKit = zone.exoClassKit(
      tag,
      AsyncFlowIKit,
      /**
       * @param {any[]} activationArgs
       * @param {LogEntry[]} [initialLog] only when restoring a checkpoint
       */
      (activationArgs, initialLog = undefined) => {
        harden(activationArgs);
        const log =
          initialLog === undefined ? makeLogStore() : makeLogStore(initialLog);
        initialLog === undefined ||
          log.getLength() === initialLog.length ||
          Fail`makeLogStore must store the checkpoint's log entries`;
        const bijection = makeBijection();

        return {
          activationArgs, // replay starts by reactivating with these
          log, // log to be accumulated or replayed
          bijection, // membrane's guest-host mapping
          outcomeKit: makeVowKit(), // outcome of activation as host vow
          isDone: false, // persistently done
        };
      },
      {
        flow: {
          /**
           * @returns {FlowState}
           */
          getFlowState() {
            const { state, facets } = this;
            const { log, outcomeKit, isDone } = state;
            const { flow } = facets;

            if (isDone) {
              !hasMembrane(flow) ||
                Fail`Done flow must drop membrane ${flow} ${getMembrane(flow)}`;
              !failures.has(flow) ||
                Fail`Done flow must not be in failures ${flow} ${failures.get(flow)}`;
              !eagerWakers.has(flow) ||
                Fail`Done flow must not be in eagerWakers ${flow}`;
              !flowForOutcomeVowKey.has(outcomeKit.vow) ||
                Fail`Done flow must drop flow lookup from vow ${outcomeKit.vow}`;
              (log.getIndex() === 0 && log.getLength() === 0) ||
                Fail`Done flow must empty log ${flow} ${log}`;
              return 'Done';
            }
            if (failures.has(flow)) {
              return 'Failed';
            }
            if (!hasMembrane(flow)) {
              log.getIndex() === 0 ||
                Fail`Sleeping flow must play from log start ${flow} ${log.getIndex()}`;
              return 'Sleeping';
            }
            if (log.isReplaying()) {
              return 'Replaying';
            }
            return 'Running';
          },

          /**
           * Calls the guest function, either for the initial run or at the
           * start of a replay.
           *
           * @param {boolean} [eager]
           */
          restart(eager = startEager) {
            const { state, facets } = this;
            const { activationArgs, log, bijection, outcomeKit } = state;
            const { flow, admin, wakeWatcher } = facets;

            const startFlowState = flow.getFlowState();

            startFlowState !== 'Done' ||
              // separate line so I can set a breakpoint
              Fail`Cannot restart a done flow ${flow}`;

            admin.reset();
            if (eager) {
              eagerWakers.add(flow);
            } else if (eagerWakers.has(flow)) {
              eagerWakers.delete(flow);
            }

            const watchWake = vowish => {
              // Extra paranoid because we're getting
              // "promise watcher must be a virtual object"
              // in the general vicinity.
              zone.isStorable(vowish) ||
                Fail`vowish must be storable in this zone (usually, must be durable): ${vowish}`;
              zone.isStorable(wakeWatcher) ||
                Fail`wakeWatcher must be storable in this zone (usually, must be durable): ${wakeWatcher}`;
              watch(vowish, wakeWatcher);
            };
            const panic = /** @type {(problem: Error) => never} */ (
              err => admin.panic(err)
            );
            const membrane = makeReplayMembrane({
              log,
              bijection,
              vowTools,
              watchWake,
              panic,
            });
            initMembrane(flow, membrane);
            const guestArgs = membrane.hostToGuest(activationArgs);

            const flowState = flow.getFlowState();
            flowState === 'Running' ||
              flowState === 'Replaying' ||
              Fail`Restarted flow must be Running or Replaying ${flow}`;

            // In case some host vows were settled before the guest makes
            // the first call to a host object.
            membrane.wake();

            // We do *not* call the guestAsyncFunc by having the membrane make
            // a host wrapper for the function. Rather, we special case this
            // host-to-guest call by "manually" sending the arguments through
            // and calling the guest function ourselves. Likewise, we
            // special case the handling of the guestResultP, rather than
            // ask the membrane to make a host vow for a guest promise.
            // To support this special casing, we store additional replay
            // data in this internal flow instance -- the host activationArgs
            // and the host outcome vow kit.
            const guestResultP = (async () =>
              // async IFFE ensures guestResultP is a fresh promise
              guestAsyncFunc(...guestArgs))();

            if (flow.getFlowState() !== 'Failed') {
              // If the flow fails, that resets the bijection. Without this
              // gating condition, the next line could grow the bijection
              // of a failed flow, subverting other gating checks on bijection
              // membership.
              const g = bijection.unwrapInit(guestResultP, outcomeKit.vow);
              g === guestResultP ||
                Fail`internal: promises should not be unwrapped ${g}`;
            }
            // log is driven at first by guestAyncFunc interaction through the
            // membrane with the host activationArgs. At the end of its first
            // turn, it returns a promise for its eventual guest result.
            // It then proceeds to interact with the host through the membrane
            // in further turns by `await`ing (or otherwise registering)
            // on host vows turned into guest promises, and by calling
            // the guest presence of other host objects.
            //
            // `bijection.hasGuest(guestResultP)` can be false in a delayed
            // guest - to - host settling from a previous run.
            // In that case, the bijection was reset and all guest caps
            // created in the previous run were unregistered,
            // including `guestResultP`.
            void E.when(
              guestResultP,
              gFulfillment => {
                if (bijection.hasGuest(guestResultP)) {
                  !log.isReplaying() ||
                    panic(
                      makeError(
                        X`guest fulfilled with ${gFulfillment} before finishing replay`,
                      ),
                    );
                  outcomeKit.resolver.resolve(
                    membrane.guestToHost(gFulfillment),
                  );
                  admin.complete();
                }
              },
              guestReason => {
                // The `guestResultP` might be a failure thrown by `panic`
                // indicating a failure to replay. In that case, we must not
                // settle the outcomeVow, since the outcome vow only represents
                // the settled result of the async function itself.
                // Fortunately, `panic` resets the bijection, again resulting
                // in the `guestResultP` being absent from the bijection,
                // so this leave the outcome vow unsettled, as it must.
                if (bijection.hasGuest(guestResultP)) {
                  !log.isReplaying() ||
                    panic(
                      makeError(
                        X`guest rejected with ${guestReason} before finishing replay`,
                      ),
                    );
                  outcomeKit.resolver.reject(membrane.guestToHost(guestReason));
                  admin.complete();
                }
              },
            )
              .then(
                () => {
                  if (flow.getFlowState() === 'Failed') {
                    // If the flow fails, we need to trigger the panic handler with
                    // the failure.
                    throw flow.getOptFatalProblem();
                  }
                },
                maybePanicReason => {
                  if (flow.getFlowState() === 'Failed') {
                    const err = flow.getOptFatalProblem();
                    // TODO: Annotate maybePanicReason robustly with err if it
                    // is indeed not the same as one we already threw from
                    // panic.
                    throw err;
                  }

                  // Definitely not a reason from an existing panic, so raise a new panic.
                  const err = makeError(
                    X`internal: unexpected error in guest completion handling ${maybePanicReason}`,
                  );
                  try {
                    panic(err);
                  } catch (_e) {
                    throw err;
                  }
                },
              )
              .catch(panicHandler);
          },
          wake() {
            const { facets } = this;
            const { flow } = facets;

            const flowState = flow.getFlowState();
            switch (flowState) {
              case 'Done':
              case 'Failed': {
                return;
              }
              case 'Running':
              case 'Replaying': {
                // Safe to call membrane wake for a replaying or running flow
                // because it is idempotent. membrane.wake already has reentrancy
                // protection. Aside from harmless reentrancy, calling
                // membrane.wake won't cause it to do anything that it would
                // not have done on its own.
                //
                // An interesting edge case is that when the guest proceeds
                // from a top-level doReturn or doThrow, while we're still in
                // the guest turn, if somehow flow.wake were to be called then,
                // and if the next thing in the replay log was a `doCall`
                // (a future feature), then the `doCall` would call the guest
                // while it was still in the middle of a "past" turn. However,
                // this cannot happen because `flow` is host-side. For it to
                // be called while the guest is active, the membrane's
                // `callStack` would not be empty. membrane.wake checks and
                // already throws an error in that case.
                //
                // More important, during a replay, no guest action can actually
                // call host functions at all. Rather, the host is fully
                // emulated from the log. So this case cannot arise.
                //
                // This analysis *assumes* that the guest function has no access
                // to the flow outside the membrane, i.e., the "closed guest"
                // assumption.
                getMembrane(flow).wake();
                return;
              }
              case 'Sleeping': {
                flow.restart();
                return;
              }
              default: {
                // Should be a at-ts-expect-error that this case is unreachable
                // which TS clearly knows anyway because it thinks the following
                // `flowState` variable in this context has type `never`.
                throw Fail`unexpected flowState ${q(flowState)}`;
              }
            }
          },
          getOutcome() {
            const { state } = this;
            const { outcomeKit } = state;
            return outcomeKit.vow;
          },
          dump() {
            const { state } = this;
            const { log } = state;

            return log.dump();
          },
          /**
           * Return a passable snapshot of this activation, from which
           * `restoreAsyncFlowKit` can make an equivalent activation, e.g.,
           * in another process with a fresh zone.
           *
           * This does not stop this activation. Unless the host prevents it
           * from running further (e.g., by terminating the process in the
           * same turn), it and the restored activation can both act.
           *
           * @returns {FlowCheckpoint}
           */
          exportCheckpoint() {
            const { state, facets } = this;
            const { activationArgs, log } = state;
            const flowState = facets.flow.getFlowState();
            flowState === 'Running' ||
              flowState === 'Replaying' ||
              flowState === 'Sleeping' ||
              Fail`Cannot export a checkpoint of a ${q(flowState)} flow`;
            const entries = /** @type {LogEntry[]} */ (log.dumpUnfiltered());
            assertCompleteLog(entries);
            return harden({
              format: FLOW_CHECKPOINT_FORMAT,
              tag,
              activationArgs,
              log: entries,
            });
          },
          getOptFatalProblem() {
            const { facets } = this;
            const { flow } = facets;

            return failures.has(flow) ? failures.get(flow) : undefined;
          },
        },
        admin: {
          reset() {
            const { state, facets } = this;
            const { bijection, log } = state;
            const { flow } = facets;
            !state.isDone || Fail`Cannot reset a done flow`;

            if (failures.has(flow)) {
              failures.delete(flow);
            }
            if (hasMembrane(flow)) {
              getMembrane(flow).stop();
              deleteMembrane(flow);
            }
            log.reset();
            bijection.reset();
          },
          complete() {
            const { state, facets } = this;
            const { log } = state;
            const { flow, admin } = facets;

            admin.reset();
            if (eagerWakers.has(flow)) {
              eagerWakers.delete(flow);
            }
            flowForOutcomeVowKey.delete(
              toPassableCap(/** @type {Vow} */ (flow.getOutcome())),
            );
            state.isDone = true;
            log.dispose();
            flow.getFlowState() === 'Done' ||
              Fail`Complete flow must be Done ${flow}`;
          },
          panic(fatalProblem) {
            const { state, facets } = this;
            const { bijection, log } = state;
            const { flow } = facets;

            if (failures.has(flow)) {
              const prevErr = failures.get(flow);
              annotateError(
                prevErr,
                X`doubly failed somehow with ${fatalProblem}`,
              );
              // prevErr likely to be the more relevant diagnostic to report
              fatalProblem = prevErr;
            } else {
              failures.init(flow, fatalProblem);
            }

            if (hasMembrane(flow)) {
              getMembrane(flow).stop();
              deleteMembrane(flow);
            }
            log.reset();
            bijection.reset();

            flow.getFlowState() === 'Failed' ||
              Fail`Panicked flow must be Failed ${flow}`;

            // This is not an expected throw, so in theory arbitrary chaos
            // may ensue from throwing it. But at this point
            // we should have successfully isolated this activation from
            // having any observable effects on the host, aside from
            // console logging and
            // resource exhaustion, including infinite loops
            const err = makeError(
              X`In a Failed state: see getFailures() or getOptFatalProblem() for more information`,
            );
            annotateError(err, X`due to ${fatalProblem}`);
            throw err;
          },
        },
        wakeWatcher: {
          onFulfilled(_fulfillment) {
            const { facets } = this;
            facets.flow.wake();
          },
          onRejected(_fulfillment) {
            const { facets } = this;
            facets.flow.wake();
          },
        },
      },
    );
    /**
     * @param {any[]} activationArgs
     * @param {LogEntry[]} [initialLog]
     */
    const initAsyncFlowKit = (activationArgs, initialLog = undefined) => {
      const asyncFlowKit = internalMakeAsyncFlowKit(activationArgs, initialLog);
      const { flow } = asyncFlowKit;

      const vow = /** @type {Vow} */ (flow.getOutcome());
      flowForOutcomeVowKey.init(toPassableCap(vow), flow);
      flow.restart();
      return asyncFlowKit;
    };
    /** @param {any[]} activationArgs */
    const makeAsyncFlowKit = activationArgs => initAsyncFlowKit(activationArgs);
    harden(makeAsyncFlowKit);

    restorers.set(
      makeAsyncFlowKit,
      /** @param {FlowCheckpoint} checkpoint */
      checkpoint => {
        mustMatch(checkpoint, FlowCheckpointShape, 'checkpoint');
        const { format, tag: checkpointTag, activationArgs, log } = checkpoint;
        format === FLOW_CHECKPOINT_FORMAT ||
          Fail`Unsupported checkpoint format ${q(format)}; expected ${q(FLOW_CHECKPOINT_FORMAT)}`;
        checkpointTag === tag ||
          Fail`Checkpoint of ${q(checkpointTag)} cannot restore ${q(tag)}`;
        assertCompleteLog(log);
        return initAsyncFlowKit(activationArgs, log);
      },
    );
    return makeAsyncFlowKit;
  };

  /**
   * @template {GuestAsyncFunc} F
   * @param {Zone} zone
   * @param {string} tag
   * @param {F} guestFunc
   * @param {{ startEager?: boolean }} [options]
   * @returns {HostOf<F>}
   */
  const asyncFlow = (zone, tag, guestFunc, options = undefined) => {
    const makeAsyncFlowKit = prepareAsyncFlowKit(zone, tag, guestFunc, options);
    const hostFuncName = `${tag}_hostFlow`;

    const wrapperFunc = /** @type {HostOf<F>} */ (
      {
        [hostFuncName](...args) {
          const { flow } = makeAsyncFlowKit(args);
          return flow.getOutcome();
        },
      }[hostFuncName]
    );
    defineProperties(wrapperFunc, {
      length: { value: guestFunc.length },
    });
    return harden(wrapperFunc);
  };

  /**
   * Make a new activation that resumes from `checkpoint` by replaying its
   * log, without calling the host for any call that the log records.
   *
   * The new activation has a fresh outcome vow, flow, and membrane. The host
   * must already have reconstructed every capability and vow in the
   * checkpoint, and must afterwards deliver every settlement it knows of for
   * those vows, including any that the log already records.
   *
   * @template {(activationArgs: any[]) => any} K
   * @param {K} makeAsyncFlowKit from `prepareAsyncFlowKit` for the same tag
   *   and a replay-compatible guest function
   * @param {FlowCheckpoint} checkpoint from `flow.exportCheckpoint()`
   * @returns {ReturnType<K>}
   */
  const restoreAsyncFlowKit = (makeAsyncFlowKit, checkpoint) => {
    const restore =
      restorers.get(makeAsyncFlowKit) ||
      Fail`Not from prepareAsyncFlowKit of these tools: ${makeAsyncFlowKit}`;
    return restore(checkpoint);
  };

  const adminAsyncFlow =
    // @ts-expect-error AdminAsyncFlow guard uses M.raw() defaults
    outerZone.exo('AdminAsyncFlow', AdminAsyncFlowI, {
      getFailures() {
        return failures.snapshot();
      },
      wakeAll() {
        // [...stuff.keys()] in order to snapshot before iterating
        const failuresToRestart = [...failures.keys()];
        const flowsToWake = [...eagerWakers.keys()];
        for (const flow of failuresToRestart) {
          flow.restart();
        }
        for (const flow of flowsToWake) {
          flow.wake();
        }
      },
      /** @param {Vow} outcomeVow */
      getFlowForOutcomeVow(outcomeVow) {
        return flowForOutcomeVowKey.get(toPassableCap(outcomeVow));
      },
    });

  // Cannot call this until everything is prepared, so postpone to a later
  // turn. (Ideally, we'd postpone to a later crank because prepares are
  // allowed anytime in the first crank. But there's currently no pleasant
  // way to postpone to a later crank.)
  // See https://github.com/Agoric/agoric-sdk/issues/9377
  const allWokenP = E.when(null, () => adminAsyncFlow.wakeAll());

  return harden({
    prepareAsyncFlowKit,
    restoreAsyncFlowKit,
    asyncFlow,
    adminAsyncFlow,
    allWokenP,
    prepareEndowment,
  });
};
harden(prepareBasicAsyncFlowTools);

/**
 * @typedef {ReturnType<typeof prepareBasicAsyncFlowTools>} AsyncFlowTools
 */

/**
 * @typedef {AsyncFlowTools['adminAsyncFlow']} AdminAsyncFlow
 */

/**
 * @typedef {ReturnType<AsyncFlowTools['prepareAsyncFlowKit']>} MakeAsyncFlowKit
 */

/**
 * @typedef {ReturnType<MakeAsyncFlowKit>} AsyncFlowKit
 */

/**
 * @typedef {AsyncFlowKit['flow']} AsyncFlow
 */
