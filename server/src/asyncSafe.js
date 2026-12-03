// Express 4 does not catch rejected promises from async route handlers: one failed query would crash
// the whole API (and Render would answer 503 until it restarts). This makes them reach the error handler.
import Layer from 'express/lib/router/layer.js';

const original = Layer.prototype.handle_request;
Layer.prototype.handle_request = function handle(req, res, next) {
  const fn = this.handle;
  if (fn.length > 3) return next();
  try {
    const out = fn(req, res, next);
    if (out && typeof out.catch === 'function') out.catch(next);
  } catch (err) {
    next(err);
  }
};
export { original as _original };
