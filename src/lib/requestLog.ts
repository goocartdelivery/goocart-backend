import type { NextFunction, Request, Response } from "express";

/**
 * Lightweight access log: METHOD path → status (duration).
 * Skips noisy Socket.IO polling and optional health spam via QUERY.
 */
export function requestLog(req: Request, res: Response, next: NextFunction): void {
  const start = Date.now();
  const path = req.originalUrl || req.url;

  // Socket.IO long-polling floods the console; skip it.
  if (path.startsWith("/socket.io")) {
    next();
    return;
  }

  res.on("finish", () => {
    const ms = Date.now() - start;
    const status = res.statusCode;
    const line = `${req.method} ${path} → ${status} (${ms}ms)`;
    if (status >= 500) console.error(line);
    else if (status >= 400) console.warn(line);
    else console.log(line);
  });

  next();
}
