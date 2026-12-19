import type { NextFunction, Request, Response } from "express";
import { randomUUID } from "node:crypto";

const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,100}$/;

/** Attach a traceable request ID without trusting arbitrary header contents. */
export function requestId(req: Request, res: Response, next: NextFunction): void {
  const supplied = req.get("x-request-id")?.trim();
  const id = supplied && SAFE_REQUEST_ID.test(supplied) ? supplied : randomUUID();
  (req as Request & { requestId?: string }).requestId = id;
  res.setHeader("x-request-id", id);
  next();
}

/**
 * Structured access logs contain the route path, never query parameters,
 * because query strings can contain identifiers or other personal data.
 */
export function requestLog(req: Request, res: Response, next: NextFunction): void {
  const start = Date.now();
  const path = req.path || req.url.split("?", 1)[0];

  // Socket.IO long-polling floods the console; skip it.
  if (path.startsWith("/socket.io")) {
    next();
    return;
  }

  res.on("finish", () => {
    const ms = Date.now() - start;
    const status = res.statusCode;
    const record = {
      level: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
      event: "http.request",
      requestId: (req as Request & { requestId?: string }).requestId,
      method: req.method,
      path,
      status,
      durationMs: ms,
    };
    const line = JSON.stringify(record);
    if (status >= 500) console.error(line);
    else if (status >= 400) console.warn(line);
    else console.log(line);
  });

  next();
}
