import { Fail, q } from '@endo/errors';

/**
 * @import {LogEntry} from './types.js';
 */

/**
 * Check that `log` could have been recorded by the replay membrane at a
 * point where no host call was in progress, so that replaying it cannot
 * leave the guest waiting on a call whose outcome is unknown.
 *
 * This is structural only. It cannot detect a log that is a well-formed
 * prefix of the real one, nor host capabilities that were reconstructed
 * incorrectly. Those are host obligations.
 *
 * @param {LogEntry[]} log
 */
export const assertCompleteLog = log => {
  /** Index of the next visible (non-`startGeneration`) entry */
  let index = 0;
  /** @type {number | undefined} callIndex awaiting doReturn or doThrow */
  let pending;
  for (const [i, entry] of log.entries()) {
    const [op] = entry;
    if (pending !== undefined) {
      op === 'doReturn' ||
        op === 'doThrow' ||
        Fail`log entry ${q(i)}: expected outcome of call ${q(pending)}, got ${q(op)}`;
      entry[1] === pending ||
        Fail`log entry ${q(i)}: outcome for call ${q(entry[1])}, expected ${q(pending)}`;
      pending = undefined;
      index += 1;
      continue;
    }
    switch (op) {
      case 'startGeneration': {
        break;
      }
      case 'doFulfill':
      case 'doReject': {
        index += 1;
        break;
      }
      case 'checkCall':
      case 'checkSend':
      case 'checkSendOnly': {
        const callIndex = entry[4];
        callIndex === index ||
          Fail`log entry ${q(i)}: ${q(op)} has callIndex ${q(callIndex)}, expected ${q(index)}`;
        if (op !== 'checkSendOnly') {
          pending = callIndex;
        }
        index += 1;
        break;
      }
      default: {
        Fail`log entry ${q(i)}: unexpected ${q(op)}`;
      }
    }
  }
  pending === undefined ||
    Fail`log ends inside call ${q(pending)}: a checkpoint cannot be taken or restored mid-call`;
};
harden(assertCompleteLog);
