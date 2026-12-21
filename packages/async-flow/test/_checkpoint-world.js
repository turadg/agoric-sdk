/* global Compartment */
/**
 * @file A host for async-flow checkpoint conformance tests.
 *
 * One "world" is everything one process knows: a fresh HeapZone, vow tools,
 * async-flow tools, host capabilities, and a guest function evaluated in a
 * fresh SES Compartment. Nothing in a world survives the process. Two kinds
 * of data do, and they are kept apart on purpose:
 *
 * - The *checkpoint*: `flow.exportCheckpoint()`, serialized with Endo
 *   marshal. Its slots are stable IDs (`cap:<name>` or `vow:<opId>`), never
 *   object identities.
 * - The *external records*: what the host knows independently of async-flow,
 *   standing in for a database of external operations. They hold invocation
 *   counts (the observable effects these tests count), the external
 *   operations the host started, and the settlements it has received.
 *
 * A world built from a checkpoint reconstructs capabilities from stable IDs
 * and the records, restores the activation, and then delivers every
 * settlement the records hold for the vows it reconstructed.
 */
import { Fail, q } from '@endo/errors';
import { makeMarshal } from '@endo/marshal';
import { getInterfaceOf } from '@endo/pass-style';
import { makeHeapZone } from '@agoric/base-zone/heap.js';
import { prepareBasicVowTools } from '@agoric/vow/src/tools.js';
import { toPassableCap } from '@agoric/vow/src/vow-utils.js';
import { prepareBasicAsyncFlowTools as prepareAsyncFlowTools } from '../basic.js';

/**
 * @import {Passable} from '@endo/pass-style'
 * @import {VowKit} from '@agoric/vow'
 */

/**
 * @typedef {object} OpRecord
 * @property {string} method host method that started the operation
 * @property {any[]} args JSON arguments
 * @property {'pending' | 'fulfilled' | 'rejected'} status
 * @property {any} [value] JSON fulfillment, or rejection message
 * @property {number} [settledSeq] order in which settlements arrived
 */

/**
 * @typedef {object} ExternalRecords
 * @property {Record<string, number>} invocations host method -> count
 * @property {Record<string, OpRecord>} ops external operations by ID
 * @property {number} nextOp
 * @property {number} nextSettledSeq
 * @property {Record<string, any>} effects host-defined durable effect data
 * @property {Record<string, { status: string, value: any }>} [outcomes]
 *   settled activation outcomes, by activation name
 */

/** @returns {ExternalRecords} */
export const makeExternalRecords = () => ({
  invocations: {},
  ops: {},
  nextOp: 1,
  nextSettledSeq: 1,
  effects: {},
  outcomes: {},
});

/**
 * @typedef {object} HostKit
 * @property {ExternalRecords} records
 * @property {(method: string) => void} count record one invocation
 * @property {(method: string, args: any[]) => any} startOp
 *   record an external operation and return a vow for its settlement
 */

/**
 * @typedef {object} Scenario
 * @property {string} tag
 * @property {string} guestSource an async function expression
 * @property {(host: HostKit) => Record<string, any>} makeCaps
 *   make fresh host capabilities. The same names in every process.
 * @property {(caps: Record<string, any>) => any[]} [activationArgs]
 *   for a scenario with one activation
 * @property {ActivationSpec[]} [activations] for a scenario with several,
 *   started and restored in this order. The last one is the result.
 */

/**
 * @typedef {object} ActivationSpec
 * @property {string} name also names its outcome vow's slot,
 *   `vow:outcome:<name>`
 * @property {string} tag
 * @property {string} guestSource
 * @property {(caps: Record<string, any>, outcomes: Record<string, any>)
 *   => any[]} args `outcomes` holds earlier activations' outcome vows
 */

const marshalOptions = /** @type {const} */ ({
  serializeBodyFormat: 'smallcaps',
  errorTagging: 'off',
  marshalSaveError: () => {},
});

/**
 * @param {object} opts
 * @param {Scenario} opts.scenario
 * @param {ExternalRecords} opts.records mutated in place
 * @param {string} [opts.guestSource] defaults to `scenario.guestSource`
 * @param {Record<string, string>} [opts.slotOverrides] reconstruct the
 *   first slot as the second, to model a host that gets it wrong
 * @param {boolean} [opts.checkIface] reject reconstructions whose interface
 *   differs from the one recorded in the checkpoint (default true)
 * @param {Record<string, Function>} [opts.guestFuncs] guests by tag, used
 *   instead of evaluating `guestSource`, for hosts that must evaluate them earlier
 *   (workerd evaluates them in Compartments at startup)
 */
export const makeCheckpointWorld = ({
  scenario,
  records,
  guestSource = scenario.guestSource,
  slotOverrides = {},
  checkIface = true,
  guestFuncs = {},
}) => {
  const zone = makeHeapZone('checkpointWorld');
  // This host has no upgrades: nothing it hands out is retried, and a
  // rejected promise endowment is a real rejection. Its vows end with its heap.
  const vowTools = prepareBasicVowTools(zone);
  /** @type {Error[]} */
  const panics = [];
  const tools = prepareAsyncFlowTools(zone, {
    vowTools,
    isUpgradeDisconnection: () => false,
    panicHandler: err => {
      panics.push(err);
    },
  });

  // ////////////////////// stable slot identities ///////////////////////////

  /** @type {Map<Passable, string>} */
  const valToSlot = new Map();
  /** @type {Map<string, Passable>} */
  const slotToVal = new Map();
  /** @type {Map<string, VowKit['resolver']>} opId -> resolver */
  const resolvers = new Map();
  /** opIds whose vows exist in this world, in creation order */
  const liveOps = [];
  /**
   * Outcome vows of activations from a previous process, rebuilt as
   * forwarders: activation name -> resolver.
   *
   * @type {Map<string, VowKit['resolver']>}
   */
  const outcomeForwarders = new Map();

  const register = (slot, val) => {
    !slotToVal.has(slot) || Fail`slot ${q(slot)} registered twice`;
    // Injective: two stable IDs must not become one object, or guest
    // identity comparisons could silently change on replay.
    !valToSlot.has(val) || Fail`object already registered as another slot`;
    slotToVal.set(slot, val);
    valToSlot.set(val, slot);
  };

  const makeOpVow = opId => {
    const { vow, resolver } = vowTools.makeVowKit();
    register(`vow:${opId}`, toPassableCap(vow));
    resolvers.set(opId, resolver);
    liveOps.push(opId);
    return vow;
  };

  // Set when this world's process is considered ended. A host capability
  // used afterwards would be an effect the next process cannot know of.
  let fenced = false;
  const assertNotFenced = method => {
    !fenced || Fail`${q(method)} called after this world was fenced`;
  };

  // Not hardened: `records` must stay mutable.
  /** @type {HostKit} */
  const hostKit = {
    records,
    count: method => {
      assertNotFenced(method);
      records.invocations[method] = (records.invocations[method] || 0) + 1;
    },
    startOp: (method, args) => {
      assertNotFenced(method);
      const opId = `op${records.nextOp}`;
      records.nextOp += 1;
      records.ops[opId] = { method, args, status: 'pending' };
      return makeOpVow(opId);
    },
  };

  const caps = scenario.makeCaps(hostKit);
  for (const [name, cap] of Object.entries(caps)) {
    register(`cap:${name}`, cap);
  }

  const convertValToSlot = val =>
    valToSlot.get(val) ?? Fail`no stable ID for ${val}`;

  const convertSlotToVal = (slot, iface) => {
    const wanted = slotOverrides[slot] ?? slot;
    let val = slotToVal.get(wanted);
    if (val === undefined && wanted.startsWith('vow:outcome:')) {
      // Another activation's outcome. The restored activation will have a
      // new outcome vow, so stand in for the old one with a vow that this
      // host resolves to it (or to the recorded outcome).
      const name = wanted.slice('vow:outcome:'.length);
      activationSpecs.some(spec => spec.name === name) ||
        Fail`unknown activation ${q(name)}`;
      const { vow, resolver } = vowTools.makeVowKit();
      register(wanted, toPassableCap(vow));
      outcomeForwarders.set(name, resolver);
      val = slotToVal.get(wanted);
    } else if (val === undefined && wanted.startsWith('vow:')) {
      const opId = wanted.slice('vow:'.length);
      records.ops[opId] || Fail`unknown external operation ${q(opId)}`;
      makeOpVow(opId);
      val = slotToVal.get(wanted);
    }
    val !== undefined || Fail`cannot reconstruct slot ${q(slot)}`;
    if (checkIface && iface !== undefined) {
      const actual = getInterfaceOf(val);
      actual === iface ||
        Fail`slot ${q(slot)} reconstructed as ${q(actual)}, expected ${q(iface)}`;
    }
    return val;
  };

  const { toCapData, fromCapData } = makeMarshal(
    convertValToSlot,
    convertSlotToVal,
    marshalOptions,
  );

  // ////////////////////////////// the guests ////////////////////////////////

  /** @type {ActivationSpec[]} */
  const activationSpecs = scenario.activations ?? [
    {
      name: 'main',
      tag: scenario.tag,
      guestSource,
      args: c => /** @type {any} */ (scenario.activationArgs)(c),
    },
  ];
  const resultName = activationSpecs[activationSpecs.length - 1].name;

  // A closed guest: only the intrinsics of a fresh Compartment, plus what
  // the host passes in as activation arguments.
  const makeKits = new Map(
    activationSpecs.map(spec => [
      spec.name,
      tools.prepareAsyncFlowKit(
        zone,
        spec.tag,
        /** @type {any} */ (guestFuncs[spec.tag]) ??
          new Compartment().evaluate(spec.guestSource),
      ),
    ]),
  );

  /** @type {Map<string, any>} activation name -> flow */
  const flows = new Map();

  /**
   * Record an activation's outcome externally when it settles, as a host
   * that hands outcomes to others must.
   *
   * @param {string} name
   * @param {any} flow
   */
  const recordOutcome = (name, flow) => {
    records.outcomes ||= {};
    const outcomes = records.outcomes;
    void vowTools.when(flow.getOutcome()).then(
      value => {
        if (!fenced) outcomes[name] = { status: 'fulfilled', value };
      },
      reason => {
        if (!fenced) {
          outcomes[name] = { status: 'rejected', value: reason.message };
        }
      },
    );
  };

  const start = () => {
    /** @type {Record<string, any>} */
    const outcomes = {};
    for (const spec of activationSpecs) {
      const makeKit = /** @type {any} */ (makeKits.get(spec.name));
      const { flow } = makeKit(spec.args(caps, harden({ ...outcomes })));
      flows.set(spec.name, flow);
      outcomes[spec.name] = flow.getOutcome();
      register(`vow:outcome:${spec.name}`, toPassableCap(flow.getOutcome()));
      recordOutcome(spec.name, flow);
    }
    return flows.get(resultName);
  };

  /**
   * Deliver every recorded settlement, in arrival order, for the vows that
   * exist in this world. Redelivering a settlement the log already records
   * is harmless; omitting one the log lacks would strand the guest.
   *
   * @param {string[]} [opIds]
   */
  const redeliver = (opIds = liveOps) => {
    const settled = opIds
      .map(
        opId => /** @type {[string, OpRecord]} */ ([opId, records.ops[opId]]),
      )
      .filter(([_, op]) => op.status !== 'pending')
      .sort(([_a, a], [_b, b]) => Number(a.settledSeq) - Number(b.settledSeq));
    for (const [opId, op] of settled) {
      const resolver = /** @type {any} */ (resolvers.get(opId));
      if (op.status === 'fulfilled') {
        resolver.resolve(op.value);
      } else {
        resolver.reject(harden(Error(op.value)));
      }
    }
  };

  /**
   * Restore every activation the checkpoint holds, then bind the old
   * outcome vows: to a restored activation's new outcome, or to the outcome
   * recorded when it completed in an earlier process.
   *
   * @param {string} text from `exportText`
   * @param {{ redeliver?: boolean }} [opts]
   */
  const restore = (text, { redeliver: doRedeliver = true } = {}) => {
    /** @type {Record<string, any>} */
    const checkpoints = fromCapData(JSON.parse(text));
    for (const name of Object.keys(checkpoints)) {
      makeKits.has(name) || Fail`checkpoint of unknown activation ${q(name)}`;
    }
    for (const spec of activationSpecs) {
      const checkpoint = checkpoints[spec.name];
      if (checkpoint === undefined) continue;
      const makeKit = /** @type {any} */ (makeKits.get(spec.name));
      const { flow } = tools.restoreAsyncFlowKit(makeKit, checkpoint);
      flows.set(spec.name, flow);
      recordOutcome(spec.name, flow);
    }
    for (const [name, resolver] of outcomeForwarders) {
      if (flows.has(name)) {
        resolver.resolve(flows.get(name).getOutcome());
        continue;
      }
      const recorded =
        records.outcomes?.[name] ||
        Fail`activation ${q(name)} is neither restored nor recorded`;
      if (recorded.status === 'fulfilled') {
        resolver.resolve(recorded.value);
      } else {
        resolver.reject(harden(Error(recorded.value)));
      }
    }
    if (doRedeliver) {
      redeliver();
    }
    return flows.get(resultName);
  };

  /** Serialize every activation that has not completed. */
  const exportText = () => {
    /** @type {Record<string, any>} */
    const checkpoints = {};
    for (const [name, flow] of flows) {
      if (name === resultName || flow.getFlowState() !== 'Done') {
        // The result activation is always exported, so that exporting a
        // Done or Failed result is refused as before.
        checkpoints[name] = flow.exportCheckpoint();
      }
    }
    return JSON.stringify(toCapData(harden(checkpoints)));
  };

  /**
   * Record an external settlement and deliver it if its vow is live here.
   *
   * @param {string} opId
   * @param {'fulfilled' | 'rejected'} status
   * @param {any} value
   */
  const settle = (opId, status, value) => {
    const op = records.ops[opId] || Fail`unknown op ${q(opId)}`;
    op.status === 'pending' || Fail`op ${q(opId)} already settled`;
    Object.assign(op, { status, value, settledSeq: records.nextSettledSeq });
    records.nextSettledSeq += 1;
    if (resolvers.has(opId)) {
      redeliver([opId]);
    }
  };

  const getFlow = () => flows.get(resultName);
  const getOutcome = () => vowTools.when(getFlow().getOutcome());

  // Not hardened: `records` must stay mutable.
  return {
    zone,
    vowTools,
    tools,
    caps,
    records,
    panics,
    start,
    restore,
    exportText,
    settle,
    getOutcome,
    getFlow,
    getFlows: () => flows,
    fence: () => {
      fenced = true;
    },
    fromCapData,
    toCapData,
  };
};
harden(makeCheckpointWorld);

/**
 * Let pending promise reactions and host vow settlements run.
 *
 * @param {number} [turns] event-loop turns to wait
 */
export const quiesce = async (turns = 5) => {
  // setImmediate is Node's; other hosts, e.g. workerd, have setTimeout.
  const nextTurn =
    typeof setImmediate === 'function'
      ? resolve => setImmediate(resolve)
      : resolve => setTimeout(resolve, 0);
  for (let i = 0; i < turns; i += 1) {
    await new Promise(nextTurn);
  }
};
