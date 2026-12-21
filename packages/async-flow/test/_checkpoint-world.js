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
import { prepareVowTools, toPassableCap } from '@agoric/vow';
import { prepareAsyncFlowTools } from '../src/async-flow.js';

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
 */

/** @returns {ExternalRecords} */
export const makeExternalRecords = () => ({
  invocations: {},
  ops: {},
  nextOp: 1,
  nextSettledSeq: 1,
  effects: {},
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
 * @property {(caps: Record<string, any>) => any[]} activationArgs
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
 */
export const makeCheckpointWorld = ({
  scenario,
  records,
  guestSource = scenario.guestSource,
  slotOverrides = {},
  checkIface = true,
}) => {
  const zone = makeHeapZone('checkpointWorld');
  const vowTools = prepareVowTools(zone);
  /** @type {Error[]} */
  const panics = [];
  const tools = prepareAsyncFlowTools(zone, {
    vowTools,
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

  // Not hardened: `records` must stay mutable.
  /** @type {HostKit} */
  const hostKit = {
    records,
    count: method => {
      records.invocations[method] = (records.invocations[method] || 0) + 1;
    },
    startOp: (method, args) => {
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
    if (val === undefined && wanted.startsWith('vow:')) {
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

  // ////////////////////////////// the guest /////////////////////////////////

  // A closed guest: only the intrinsics of a fresh Compartment, plus what
  // the host passes in as activation arguments.
  const guestFunc = new Compartment().evaluate(guestSource);
  const makeKit = tools.prepareAsyncFlowKit(zone, scenario.tag, guestFunc);

  /** @type {any} */
  let flow;

  const start = () => {
    ({ flow } = makeKit(scenario.activationArgs(caps)));
    return flow;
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
   * @param {string} text from `exportText`
   * @param {{ redeliver?: boolean }} [opts]
   */
  const restore = (text, { redeliver: doRedeliver = true } = {}) => {
    const checkpoint = fromCapData(JSON.parse(text));
    ({ flow } = tools.restoreAsyncFlowKit(makeKit, checkpoint));
    if (doRedeliver) {
      redeliver();
    }
    return flow;
  };

  /** Serialize the live activation. */
  const exportText = () => JSON.stringify(toCapData(flow.exportCheckpoint()));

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

  const getOutcome = () => vowTools.when(flow.getOutcome());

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
    getFlow: () => flow,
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
  for (let i = 0; i < turns; i += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
};
