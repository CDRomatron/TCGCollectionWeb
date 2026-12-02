export class HttpError extends Error {
  /** `problems` is an optional list of { lineNo?, text?, message } shown alongside the error. */
  constructor(status, message, problems = undefined) {
    super(message);
    this.status = status;
    this.problems = problems;
  }
}

/** Wrap an async route handler so rejections reach the error middleware. */
export const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};
