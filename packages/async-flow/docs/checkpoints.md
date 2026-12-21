# Portable checkpoints

An async-flow activation can be exported as a passable _checkpoint_ and
restored by replay into a fresh zone, including a `HeapZone` in a new process.
This needs no SwingSet and no durable zone. It is the same replay mechanism
that survives vat upgrade, with the host doing persistence that liveslots does
in SwingSet.

```js
const { prepareAsyncFlowKit, restoreAsyncFlowKit } = prepareAsyncFlowTools(
  zone,
  { vowTools },
);
const makeKit = prepareAsyncFlowKit(zone, 'Publish', guestFunc);

// Process 1
const { flow } = makeKit([editor, approvals]);
// ... later, at a checkpoint boundary:
persist(marshaller.toCapData(flow.exportCheckpoint()));
process.exit(); // in the same turn: see "Fencing"

// Process 2, with a fresh zone and the same tag and guest
const { flow } = restoreAsyncFlowKit(makeKit, marshaller.fromCapData(saved));
redeliverKnownSettlements();
```

`test/checkpoint-fresh-process.test.js` runs these steps in separate Node
processes, and `test/checkpoint-workerd.test.js` runs them in separate workerd
processes. `test/_checkpoint-world.js` is a reference host.

A checkpoint relies on the [vow](../../vow/README.md) definition: a vow is an
eventual result whose lifetime is determined by its host. A restored heap vow
is not a copy of the old one. It is the same logical result, rebuilt by the
host under the same stable identity, and it lives as long as the host keeps
that identity in its records.

## Contents

`flow.exportCheckpoint()` returns a hardened copy record:

| Field            | Meaning                                                                 |
| ---------------- | ----------------------------------------------------------------------- |
| `format`         | `'async-flow-checkpoint@1'`. Restore refuses any other value.           |
| `tag`            | The `prepareAsyncFlowKit` tag. Restore refuses a different tag.         |
| `activationArgs` | The host arguments of the activation. Not reconstructible from the log. |
| `log`            | The whole log, `startGeneration` entries included (see below).          |

What is **not** in the checkpoint, and why:

- **Bijection, membrane, guest promises and presences.** Replay rebuilds them
  in the new process. A fresh bijection is correct because every guest
  object is re-derived from `activationArgs` and the log in the same order.
- **Outcome vow.** Restore makes a new one. The guest never sees its own
  outcome, so replay does not depend on it. A host that gave the old outcome
  vow to another activation names it with a stable ID. On restore, it rebuilds
  the vow as a new one that it resolves to the restored activation's outcome,
  or to the outcome its records hold if that activation already completed.
  Both are tested, and identity is preserved: the waiter sees one vow for
  both references.
- **Pending microtasks and settlement order.** The log records the order in
  which settlements reached the guest; replay delivers them in that order and
  re-runs the guest's reactions. Nothing runnable needs saving.
- **Host capabilities.** The checkpoint holds references, which the host
  serializes as stable identifiers (marshal slots) and reconstructs.
- **External operation records.** Which operations the host started, which
  settled, and which effects it applied are the host's own records, kept apart
  from the checkpoint.

### `startGeneration` entries

The log store adds `['startGeneration', n]` before the first entry each log
store instance appends after a reset, where `n` counts the incarnations of the
zone that prepared the log store. Replay validates and skips these entries.
`flow.dump()` filters them out. We found nothing that depends on them, so
they seem to record provenance only. The tests show that replay gives the same
result with and without them.

The checkpoint keeps them, so it loses nothing, and restore stores them as
they are. A restored activation adds its own marker before the first entry it
appends. In a fresh `HeapZone` the count starts again at 0, so generations
are not unique or increasing across processes. Nothing may rely on that.

## Lifecycle and boundaries

`exportCheckpoint` succeeds only for a `Running`, `Replaying` or `Sleeping`
flow, and only when the log is complete: every `checkCall`/`checkSend` is
followed by its `doReturn`/`doThrow`, and call indices are contiguous. So you
cannot export from inside a host method while the guest's call to it is in
progress. `restoreAsyncFlowKit` checks the same things.

A **consistent boundary** is any moment when no host call is in progress. The
log is consistent there, even if guest reactions are still queued. The
simplest boundary to reason about is quiescence (the event loop is idle), but
the tests also export in the same turn as a settlement.

A `Done` or `Failed` flow cannot be exported. Completion is reported through
the outcome vow. Cancellation is not supported. A host abandons an activation
by never restoring it. In one process, `admin.panic(err)` on the kit stops the
activation, but `adminAsyncFlow.wakeAll()` restarts failed flows.

### Several activations

One host can checkpoint several activations together by serializing all of
their checkpoints with one marshal call, so one slot table names everything
they share. A vow shared by two activations becomes one vow again after
restore, and one settlement wakes both (tested). A completed activation is
left out; its outcome lives in the host's records.

### Repeated restoration

Restoring one checkpoint twice, into two independent heaps, forks the
activation. Both replays are identical and make no calls. After that, each
fork acts on its own, e.g., both publish (tested). Nothing in the checkpoint
can prevent this. A host that wants one continuation must ensure that only
one restore happens, e.g., with a lease or by deleting the checkpoint
atomically.

### Fencing

Export does **not** stop the exporting activation. If it keeps running, it
and the restored one can both call the host (`checkpoint.test.js` shows
this). The host must fence the old activation. The tests do this by exiting
the process in the turn that exports.

## Host obligations

1. **Stable, injective identities.** Every remotable and vow in the
   checkpoint must get a stable ID that names the same logical capability
   in every process. Two IDs must never become the same object.
2. **Correct reconstruction.** A guest observes no host behavior during
   replay, so replay cannot tell whether a capability was rebuilt
   correctly. If the interface is wrong, the guest usually fails before
   replay finishes. If two capabilities with the same interface are swapped,
   replay succeeds and later calls go to the wrong objects. Check the
   interface (marshal passes it to `convertSlotToVal`) and rebuild from your
   own records. A capability with state must rebuild that state from the
   external records, never from the checkpoint.
3. **Refuse unknown slots.** Refuse a checkpoint that names a capability or
   operation the host cannot account for, before restoring it.
4. **Redeliver every known settlement.** After restore, settle each rebuilt
   vow that the host's records show as settled, in the order the
   settlements arrived. A settlement the log already holds is ignored. One
   the log lacks (it arrived too close to export) is then delivered. If you
   skip this step, the guest can wait forever (tested).
5. **Deliver consistent settlements.** If a redelivered value differs from
   the logged one, it is silently ignored and the log wins (tested). Treat a
   mismatch as corruption in the host's records.
6. **Restore with a replay-compatible guest.** Use the same tag and a guest
   that makes the same calls with the same arguments, in the same order,
   before reaching the end of the log. Divergence makes the flow `Failed`,
   with no host call made (tested for method name, arguments and order).

## External effects

Replay never invokes a host method whose call and outcome are in the log.
That is all it guarantees. It does **not** give exactly-once external
effects:

- If the process stops after a host method's effect is committed externally
  but before a checkpoint holds that call, the restored activation replays
  to the same point and calls the method again (tested).
- A host that needs at-most-once effects must key each effect by an
  identity that survives replay, and deduplicate. The guest can supply one
  as an argument (tested). The host should also record each outcome so a
  repeated call can return it. Neither `callIndex` nor anything else in the
  checkpoint names an effect across a lost checkpoint.
- An operation whose result is uncertain (sent, but no reply recorded)
  should be a vow the host settles only after reconciling with the external
  system, not a synchronous host return.

## Eventual sends

The membrane can log guest eventual sends (`E(x).m()`), though async-flow does
not yet let guests use them. Their log entries (`checkSend`, `checkSendOnly`)
pass the completeness check, and they replay in a fresh zone without being
sent again (tested at the membrane level). But the result of an eventual send
is a vow that the membrane makes, not the host, so the host has no stable
identity for it. A host that only names what it created cannot serialize such
a log (tested). One that mints identities for these vows can, but in the new
process nothing can settle a send result that was still pending: the message
and its reply belonged to the old process. The restoring host must settle such
a vow itself, e.g., reject it as ended, which the guest then observes (tested).
Supporting eventual sends in portable checkpoints needs host-assigned
identities for send results, and a reconciliation step for sends whose
delivery is uncertain.

## Hosts

The tests run each phase in a fresh Node process and in a fresh workerd
process (`WORKERD=/path/to/workerd yarn ava test/checkpoint-workerd.test.js`).
They pass on Node 26.15.1 and workerd 1.20261217.1 (V8 16.0). SES lockdown,
HeapZone, vow tools, async-flow and marshal all work in workerd without
changes. Two things differ:

- workerd lets code be evaluated from strings only while a worker starts
  (module top level), not while it handles a request. A function compiled at
  startup can be called during a request. So the workerd host evaluates each
  guest in a fresh SES Compartment at startup, and the guest is confined as
  it is on Node (tested: such a guest sees no `fetch`, and a Compartment
  created during a request cannot evaluate). Guest sources must therefore be
  part of the deployed worker. The `allow_insecure_inefficient_logged_eval`
  compatibility flag allows evaluation at any time, but it is named as unsafe
  and the tests do not use it.
- The host fences by responding and then having its process killed, rather
  than by exiting. Until then, the reference host makes its capabilities throw
  if called, so a late effect would be visible.

What was probed as an alternative to string evaluation, with `--experimental`,
the `experimental` compatibility flag and every `--js-*` and `--harmony*` V8
flag on workerd, and every such V8 flag plus `--experimental-vm-modules` and
`--experimental-shadow-realm` on Node 26:

|                                                   | workerd 1.20261217.1 (V8 16.0)                              | Node 26.15.1 (V8 14.6)                                              |
| ------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------- |
| `import source` of a JS module, static or dynamic | parses; fails to load ("Source phase import not available") | parses; fails to load ("Source phase import object is not defined") |
| `ModuleSource`, `AbstractModuleSource` globals    | absent                                                      | absent                                                              |
| `ShadowRealm` `importValue` and `evaluate`        | constructed; both throw "Not supported"                     | both work                                                           |

V8 implements source phase only for Wasm. Even with JavaScript sources, a
source does not confine by itself: importing it runs it with the host's
globals, and the SES shim runs native sources in a Compartment (`__native__`)
only on XS. A ShadowRealm passes only primitives and functions across its
boundary, so the guest could not share objects with the membrane.

### Host powers

A host that is not SwingSet imports `prepareBasicAsyncFlowTools` from
`@agoric/async-flow/basic.js`, which loads no SwingSet code
(`test/entry-points.test.js` checks the module graph). Its defaults retry
nothing, and treat every rejection as real. A host passes its own powers:

- `vowTools`, for example from `prepareBasicVowTools` with the host's own
  `isRetryableReason`. The membrane's eventual sends shorten vows with this
  `when`. They used to use `heapVowE` from `@agoric/vow/vat.js`, which
  applies SwingSet's retry policy whatever the host's is.
- `isUpgradeDisconnection`, which decides whether a rejected promise
  endowment means only that its host went away (the vow stays pending for
  the next incarnation's promise) or a real rejection.

`@agoric/async-flow` (and `@agoric/async-flow/vat.js`) export
`prepareAsyncFlowTools` with SwingSet's defaults for both, as before.
`test/host-powers.test.js` covers both powers. The reference checkpoint host
uses `basic.js` with `prepareBasicVowTools`.

## Errors

The guest gets an error from the host with the original `name` (so
`instanceof` the matching constructor holds) and `message`. It does not get
`cause`, `errors`, stack, extra properties or identity. That is true of the
live run and of replay, so a guest can depend on `name` and `message`
consistently. With `errorTagging: 'off'`, marshal round trips both fields
unchanged.

## Compatibility and versioning

The checkpoint format string covers the log entry vocabulary
(`LogEntryShape`), how `callIndex` is assigned, and the record fields. A
release that changes any of these must use a new format string, and may
choose to accept older ones. The host's marshal encoding (e.g. smallcaps) and
slot naming are separate host-side versions.

## Unresolved

- No supported way to fence or retire an exported activation in-process.
- No check that a restored capability matches more than its interface.
- Several activations are checkpointed by the host, not by async-flow. There
  is no atomic multi-activation export.
- Eventual-send results have no host identity (see "Eventual sends").
- In workerd, guests are confined only if their sources are deployed with
  the worker. Guests that arrive later would need JavaScript source-phase
  imports in V8 and native sources in the SES shim (see "Hosts").
- Restore needs `prepareAsyncFlowKit`. The `asyncFlow` wrapper does not expose
  the maker.
