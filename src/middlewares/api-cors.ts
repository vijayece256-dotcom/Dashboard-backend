import { NextFunction, Request, Response } from 'express';

const origins = new Set(
  (process.env.CORS_ALLOWED_ORIGINS ?? '').split(',').map((origin) => origin.trim()).filter(Boolean),
);
const localOrigin = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):5173$/i;

export function allowApiCors(req: Request, res: Response, next: NextFunction): void {
  res.vary('Origin');
  const origin = req.get('Origin');
  const allowLocal = origins.size === 0 && process.env.NODE_ENV !== 'production';
  if (!origin) {
    next();
    return;
  }
  if (!origin.endsWith(':5173') || !(origins.has(origin) || (allowLocal && localOrigin.test(origin)))) {
    res.status(403).json({ message: 'Browser origin is not allowed. Use an approved frontend origin on port 5173.' });
    return;
  }

  res.set('Access-Control-Allow-Origin', origin);
  if (req.method === 'OPTIONS' && req.get('Access-Control-Request-Method')) {
    res.set({
      'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, Last-Event-ID',
    });
    res.status(204).end();
    return;
  }
  next();
}
