# Portable checkpoints

An async-flow activation can be exported as a passable *checkpoint* and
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
processes; `test/_checkpoint-world.js` is a reference host.

## Contents

`flow.exportCheckpoint()` returns a hardened copy record:

| Field | Meaning |
| --- | --- |
| `format` | `'async-flow-checkpoint@1'`. Restore refuses any other value. |
| `tag` | The `prepareAsyncFlowKit` tag. Restore refuses a different tag. |
| `activationArgs` | The host arguments of the activation. Not reconstructible from the log. |
| `log` | The whole log, `startGeneration` entries included (see below). |

What is **not** in the checkpoint, and why:

- **Bijection, membrane, guest promises and presences.** Replay rebuilds them
  in the new process. A fresh bijection is correct because every guest
  object is re-derived from `activationArgs` and the log in the same order.
- **Outcome vow.** Restore makes a new one. The guest never sees its own
  outcome, so replay does not depend on it. A host that gave the old outcome
  vow to others can give each of them a vow it resolves to the new one.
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
- A checkpoint of one activation only. Restoring flows that share vows needs
  the host to share one slot table across them, which these tests do not
  cover.
- Guest eventual-send (`E(...)`) is not supported by the membrane, so
  `checkSend` and `checkSendOnly` were validated structurally but not
  exercised.
- Restore needs `prepareAsyncFlowKit`. The `asyncFlow` wrapper does not expose
  the maker.
