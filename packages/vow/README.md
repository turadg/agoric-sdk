# Vows

A vow is an eventual result whose lifetime is determined by its host.

The *host* of a vow is whoever holds its state and its resolver: the zone in which `makeVowKit` was called, and the process, vat, or system that keeps that zone. A vow is passable (a tagged record holding a remotable), so it can be stored and sent wherever its host's zone allows, and its holders can wait for it with `when` or `watch`. It stays meaningful for exactly as long as its host keeps it:

| Host | A vow lives as long as |
| --- | --- |
| `makeHeapZone()` | the heap that holds it (e.g., one process, or one vat incarnation) |
| `makeVirtualZone()` | the vat incarnation |
| `makeDurableZone(baggage)` | the vat, across upgrades |
| a host that checkpoints and restores (e.g., [async-flow](../async-flow/docs/checkpoints.md)) | the host's own records of it, across processes |

So a heap vow is not a defective durable vow: it is a vow whose host has a short lifetime. Durability is a property of the host, not of vows.

Native promises are different: they cannot be stored, and on the Agoric platform they disconnect their clients when their creator vat is upgraded. Vows let a client tolerate that, because `when` and `watch` advance through a vow chain one step at a time and can retry a step that failed because a host's lifetime ended in a way the host marks as retryable (see "Internals"). `watch` subscribes to a vow in a way that survives upgrades of both the creator and subscribing client vats, when both use durable zones.

### When a host's lifetime ends

What a holder then sees is the host's decision, not the vow's:

- A durable host keeps the vow, so nothing ends.
- In SwingSet, the default `isRetryableReason` (in `vat.js`) treats an upgrade disconnection, or the first abandoned-object (`'vat terminated'`) rejection, as retryable, and surfaces later ones. So a holder in another vat sees a heap vow of an upgraded vat reject.
- Within one process, a heap vow and its holders end together. No holder outlives it.
- A host that restores from a checkpoint rebuilds each vow it can account for under the same stable identity, and must settle any vow it cannot account for, e.g., by rejecting it with its own "host ended" reason. Otherwise holders wait forever.

A vow guarantees one settlement while its host keeps it. It does not promise that the host keeps it.

## Vow Consumer

If your vat is a consumer of promises that are unexpectedly fulfilling to a Vow (something like):

```js
import { E } from '@endo/far';

const a = await w1;
const b = await E(w2).something(...args);
console.log('Here they are:', { a, b });
```

Produces output like:
```console
Here they are: {
  a: Object [Vow] {
    payload: { vowV0: Object [Alleged: VowInternalsKit vowV0] {} }
  },
  b: Object [Vow] {
    payload: { vowV0: Object [Alleged: VowInternalsKit vowV0] {} }
  }
}
```

You can use `heapVowE` exported from `@agoric/vow`, which converts a chain of
promises and vows to a promise for its final fulfillment, by unwrapping any
intermediate vows:

```js
import { heapVowE as E } from '@agoric/vow';
[...]
const a = await E.when(w1);
const b = await E(w2).something(...args);
// Produces the expected results.
```

## Vow Producer

Use the following to create and resolve a vow:

```js
// CAVEAT: `heapVowTools` makes heap vows, whose lifetime is that of this heap.
// In an upgradable vat, they end at upgrade. See "Durability" below:
import { heapVowE, heapVowTools } from '@agoric/vow';
const { makeVowKit } = heapVowTools;
[...]
const { resolver, vow } = makeVowKit();
// Send vow to a potentially different vat.
E(outsideReference).performSomeMethod(vow);
// some time later...
resolver.resolve('now you know the answer');
```

## Durability

Durability comes from the host's zone. By default, the `@agoric/vow` module
allows vows to integrate with Agoric's vat upgrade mechanism. To create vow
tools whose vows live as long as the vat:

```js
// NOTE: Cannot use `V` as it has non-durable internal state when unwrapping
// vows.  Instead, use the default vow-exposing `E` with the `watch`
// operator.
import { E } from '@endo/far';
import { prepareVowTools } from '@agoric/vow';
import { makeDurableZone } from '@agoric/zone';

// Only do the following once at the start of a new vat incarnation:
const zone = makeDurableZone(baggage);
const vowZone = zone.subZone('VowTools');
const { watch, makeVowKit } = prepareVowTools(vowZone);

// Now the functions have been bound to the durable baggage.
// Vows and resolvers you create can be saved in durable stores.
```

## VowTools

VowTools are a set of utility functions for working with Vows in Agoric smart contracts and vats. These tools help manage asynchronous operations in a way that's resilient to vat upgrades, ensuring your smart contract can handle long-running processes reliably.

### Usage

VowTools are typically prepared in the start function of a smart contract or vat and passed in as a power to exos.


```javascript
import { prepareVowTools } from '@agoric/vow/vat.js';
import { makeDurableZone } from '@agoric/zone/durable.js';

export const start = async (zcf, privateArgs, baggage) => {
  const zone = makeDurableZone(baggage);
  const vowTools = prepareVowTools(zone.subZone('vows'));  

  // Use vowTools here...
}
```

### Available Tools

#### `when(vowOrPromise)`
Returns a Promise for the fulfillment of the very end of the `vowOrPromise` chain.  It can retry disconnections due to upgrades of other vats, but cannot survive the upgrade of the calling vat.

#### `watch(promiseOrVow, [watcher], [context])`
Watch a Vow and optionally provide a `watcher` with `onFulfilled`/`onRejected` handlers and a `context` value for the handlers. When handlers are not provided the fulfillment or rejection will simply pass through.

It also registers pending Promises, so if the current vat is upgraded, the watcher is rejected because the Promise was lost when the heap was reset.

#### `all(arrayOfPassables, [watcher], [context])`
Vow-tolerant implementation of Promise.all that takes an iterable of vows and other Passables and returns a single Vow.  It resolves with an array of values when all of the input's promises or vows are fulfilled and rejects with the first rejection reason when any of the input's promises or vows are rejected.

#### `allSettled(arrayOfPassables, [watcher], [context])`
Vow-tolerant implementation of Promise.allSettled that takes an iterable of vows and other Passables and returns a single Vow.  It resolves when all of the input's promises or vows are settled with an array of settled outcome objects.

#### `asVow(fn)`
Takes a function that might return synchronously, throw an Error, or return a Promise or Vow and returns a Vow.

#### `asPromise(vow)`
Converts a Vow back into a Promise.

### Example

```javascript
const { when, watch, all, allSettled } = vowTools;

// Using watch to create a Vow
const myVow = watch(someAsyncOperation());

// Using when to resolve a Vow
const result = await when(myVow);

// Using all
const results = await when(all([vow, vowForVow, promise]));

// Using allSettled
const outcomes = await when(allSettled([vow, vowForVow, promise]));
```

## Internals

The current "version 0" vow internals expose a `shorten()` method, returning a
promise for the next resolution.  `watch` and `when` use `shorten()` to advance
through the vow chain step-by-step, tolerating disconnects by retrying a failed
step, rather than just making one giant leap to the end of a promise chain with
`.then(...)`.

Here is an (oversimplified) algorithm that `watch` and `when` use to obtain a
final result:

```js
// Directly await the non-retryable original specimen.
// This is non-retryable because we don't know how our caller obtained
// it in the first place, since it is an application-specific detail
// that may not be side-effect free.
let result = await specimenP;
let vowInternals = getVowInternals(result);
let disconnectionState = undefined;
// Loop until the result is no longer a vow.
while (vowInternals) {
  try {
    // WARNING: Do not use `shorten()` in your own code.  This is an example
    // for didactic purposes only.
    const shortened = await E(vowInternals.vowV0).shorten();
    const nextInternals = getVowInternals(shortened);
    // Atomically update the state.
    result = shortened;
    vowInternals = nextInternals;
  } catch (e) {
    const nextDisconnectionState = isDisconnectionReason(e, disconnectionState);
    if (!nextDisconnectionState) {
      // Not a disconnect, so abort.
      throw e;
    }
    // It was a disconnect, so try again with the updated state.
    disconnectionState = nextDisconnectionState;
  }
}
return result;
```
