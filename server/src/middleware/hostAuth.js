import { env } from '../config/env.js';

export function isValidHostSecret(candidate, expectedSecret = env.hostSecret) {
  return typeof candidate === 'string' && candidate.length > 0 && candidate === expectedSecret;
}

export function requireHostAuth(expectedSecret = env.hostSecret) {
  return (req, res, next) => {
    const headerSecret = req.headers['x-host-secret'];
    if (!isValidHostSecret(headerSecret, expectedSecret)) {
      return res.status(401).json({
        ok: false,
        code: 'UNAUTHORIZED_HOST',
        message: 'Invalid or missing host secret.'
      });
    }
    return next();
  };
}
