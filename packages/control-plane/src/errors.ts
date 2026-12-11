// What the site's API answers with. The statuses are the contract's STATUS. Only the Access check answers 403, so there is no class for it here.
import { STATUS, type ErrorCode } from '@dulystaff/contract';

export class HttpError extends Error {
  status: number;
  code: ErrorCode;
  constructor(status: number, code: ErrorCode, message: string) {
    super(message);
    this.name = new.target.name;
    this.status = status;
    this.code = code;
  }
}
export class BadRequestError extends HttpError { constructor(message: string) { super(STATUS.badRequest, 'bad_request', message); } }
export class OriginError extends HttpError { constructor(message: string) { super(STATUS.badRequest, 'origin', message); } }
export class NotFoundError extends HttpError { constructor(message: string) { super(STATUS.notFound, 'not_found', message); } }
export class StaleError extends HttpError { constructor(message: string) { super(STATUS.stale, 'stale', message); } }
// Refused for a reason other than a stale card, and nothing happened: Resume while the record is broken, an Undo in a repo Otto lost,
// a start before Otto has settled after a restart.
export class RefusedError extends HttpError { constructor(message: string) { super(STATUS.refused, 'refused', message); } }
export class ProofError extends HttpError { constructor(message: string) { super(STATUS.proof, 'proof', message); } }
export class LockedError extends HttpError { constructor(message: string) { super(STATUS.lockedDown, 'locked_down', message); } }
