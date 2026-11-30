/**
 * Error type for the doveadm transport. Kept in its own module so the
 * command-building/runner module stays within the repo's one-class-per-file
 * lint rule.
 */

import type { ErrorKind } from './error-kinds.js';
import { MoveError } from './error-kinds.js';

/**
 * A transport failure. The COPY call site treats any such failure (except a
 * sudo refusal, which means the command never ran) as an unknown delivery
 * outcome, because ssh may have sent the command before it died.
 */
export default class DoveadmTransportError extends MoveError {
  constructor(kind: ErrorKind, message: string) {
    super(kind, message);
    this.name = 'DoveadmTransportError';
  }
}
