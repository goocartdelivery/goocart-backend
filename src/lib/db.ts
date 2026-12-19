import mongoose from "mongoose";

let connecting: Promise<typeof mongoose> | null = null;
let listenersAttached = false;

export function mongoUri(): string {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI is not set. Copy server/.env.example to server/.env and fill it in.");
  return uri;
}

export function dbName(): string {
  return process.env.MONGODB_DB || "goocart";
}

/** True when mongoose reports an open pooled connection. */
export function isDbReady(): boolean {
  return mongoose.connection.readyState === 1;
}

function attachConnectionListeners(): void {
  if (listenersAttached) return;
  listenersAttached = true;

  mongoose.connection.on("connected", () => {
    console.log(`MongoDB connected (database: ${dbName()}).`);
  });

  mongoose.connection.on("disconnected", () => {
    // Drop the in-flight promise so the next request / watchdog can reconnect.
    connecting = null;
    console.warn("MongoDB disconnected — will reconnect on next use.");
  });

  mongoose.connection.on("error", (err) => {
    connecting = null;
    console.error(JSON.stringify({ level: "error", event: "database.connection_error", name: err instanceof Error ? err.name : "UnknownError" }));
  });

  mongoose.connection.on("reconnected", () => {
    console.log("MongoDB reconnected.");
  });
}

/**
 * Single shared connection. Mongoose pools internally, so calling this on
 * every request is safe and avoids the connection-per-request exhaustion that
 * makes Atlas unhappy.
 *
 * Important: if a connect attempt fails, or the socket later drops, `connecting`
 * is cleared so the next call actually retries instead of returning a stale
 * rejected / disconnected promise forever.
 */
export function connectDb(): Promise<typeof mongoose> {
  attachConnectionListeners();

  if (mongoose.connection.readyState === 1) return Promise.resolve(mongoose);

  // readyState 2 = connecting — reuse the in-flight promise.
  if (connecting) return connecting;

  const uri = mongoUri();
  connecting = mongoose
    .connect(uri, {
      dbName: dbName(),
      // Prefer IPv4 — flaky dual-stack DNS often surfaces as ENOTFOUND /
      // intermittent PoolClearedError against Atlas shard hostnames.
      family: 4,
      serverSelectionTimeoutMS: 20_000,
      socketTimeoutMS: 45_000,
      connectTimeoutMS: 20_000,
      heartbeatFrequencyMS: 10_000,
      maxPoolSize: 10,
      minPoolSize: 0,
      maxIdleTimeMS: 60_000,
      retryWrites: true,
      // This option only applies to Atlas SRV URIs; omit it for local MongoDB
      // and mongodb-memory-server connections used during local verification.
      ...(uri.startsWith("mongodb+srv://") ? { srvMaxHosts: 0 } : {}),
    })
    .then((m) => m)
    .catch((err) => {
      connecting = null;
      throw err;
    });

  return connecting;
}

export async function disconnectDb(): Promise<void> {
  connecting = null;
  await mongoose.disconnect();
}

/** True when the cluster is a replica set / Atlas, i.e. transactions work. */
export function supportsTransactions(): boolean {
  return Boolean(mongoose.connection.db) && mongoose.connection.readyState === 1;
}

/** Rate-limited one-line log for background jobs when Atlas is unreachable. */
let lastDbSkipLogAt = 0;
export function logDbSkip(job: string, err?: unknown): void {
  const now = Date.now();
  if (now - lastDbSkipLogAt < 60_000) return;
  lastDbSkipLogAt = now;
  const name = err instanceof Error ? err.name : err ? "UnknownError" : "DatabaseUnavailable";
  console.warn(JSON.stringify({ level: "warn", event: "worker.skipped", job, errorName: name }));
}
