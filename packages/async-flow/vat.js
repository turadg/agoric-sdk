/**
 * @file async-flow with SwingSet's defaults: vows retried across vat
 * upgrades, and promise endowments that outlive an upgrade disconnection.
 * `@agoric/async-flow` re-exports this. A host that is not SwingSet can use
 * `@agoric/async-flow/basic.js` instead, which loads no SwingSet code.
 */
import { prepareVowTools } from '@agoric/vow/vat.js';
import { isUpgradeDisconnection as isSwingsetUpgradeDisconnection } from '@agoric/internal/src/upgrade-api.js';
import { prepareBasicAsyncFlowTools } from './src/async-flow.js';

/**
 * @import {Zone} from '@agoric/base-zone';
 * @import {PreparationOptions} from './src/types.js';
 */

export * from './src/async-flow.js';

/**
 * Prepare async-flow tools with SwingSet's defaults for `vowTools` and
 * `isUpgradeDisconnection`.
 *
 * @param {Zone} outerZone
 * @param {PreparationOptions} [outerOptions]
 */
export const prepareSwingsetAsyncFlowTools = (outerZone, outerOptions = {}) => {
  const {
    vowTools = prepareVowTools(outerZone),
    isUpgradeDisconnection = isSwingsetUpgradeDisconnection,
  } = outerOptions;
  return prepareBasicAsyncFlowTools(outerZone, {
    ...outerOptions,
    vowTools,
    isUpgradeDisconnection,
  });
};
harden(prepareSwingsetAsyncFlowTools);

export { prepareSwingsetAsyncFlowTools as prepareAsyncFlowTools };
