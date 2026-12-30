/**
 * TrueNAS WebSocket JSON-RPC 2.0 Client (DDP protocol)
 *
 * Replaces the REST API v2.0 client. Uses the same DDP (Distributed Data Protocol)
 * format as the upstream Go reference implementation.
 *
 * Protocol: wss://{host}/websocket
 * Handshake: {"msg":"connect","version":"1","support":["1"]} → {"msg":"connected","session":"..."}
 * Auth: auth.login_with_api_key
 * Calls: {"id":"N","msg":"method","method":"...","params":[...]} → {"id":"N","msg":"result","result":...}
 */

import WebSocket from "ws";
import { randomUUID } from "node:crypto";
import { type Logger, noopLogger } from "./logger.js";
import { downloadFromPipe, uploadToPipe } from "./file-transfer.js";

export interface TrueNASClientConfig {
  baseUrl: string;
  apiKey: string;
  verifySsl?: boolean;
  /** Optional structured logger — defaults to a no-op. */
  logger?: Logger;
  /**
   * Periodic `system.info` ping interval, in milliseconds. Default `0`
   * (disabled). Useful only for persistent-mode deploys where the same
   * WebSocket is held open across long idle gaps (e.g. a supervised
   * gateway-supervised backend); a per-request gateway spawn tears
   * the session down anyway, so this is dead weight there.
   * Can be set via `TRUENAS_KEEPALIVE_INTERVAL_MS`.
   */
  keepaliveIntervalMs?: number;
}

export interface JobResult {
  id: number;
  method: string;
  state: string;
  progress: { percent: number; description: string };
  result: unknown;
  error: string | null;
  time_started: { $date: number } | null;
  time_finished: { $date: number } | null;
}

interface DDPRequest {
  id: string;
  msg: "method";
  method: string;
  params: unknown[];
}

/**
 * Error payload on a DDP response. Two shapes arrive in practice:
 * - generic DDP: `{ code, message }`
 * - middlewared (TrueNAS SCALE 25.x/26.x): `{ error: <errno>, errname,
 *   type, reason, trace, extra }` — no `message` field at all.
 */
interface DDPError {
  code?: number;
  message?: string;
  error?: number;
  errname?: string;
  type?: string | null;
  reason?: string | null;
  trace?: unknown;
  extra?: unknown;
}

interface DDPResponse {
  id: string;
  msg: "result" | "failed";
  result?: unknown;
  error?: DDPError;
}

/**
 * Build the error message surfaced to callers from a DDP error payload.
 * Prefers middlewared's `errname` + first line of `reason` (e.g.
 * "[EZFS_EXISTS] cannot create 'tank/x': dataset already exists") over the
 * generic `message`; "API call failed" only when the payload has neither.
 * Exported for tests.
 */
export function formatDDPError(error?: DDPError): string {
  const reason = typeof error?.reason === "string" ? error.reason.trim().split("\n")[0] : "";
  let detail = reason || error?.message || "API call failed";
  if (error?.errname && !detail.includes(error.errname)) {
    detail = `[${error.errname}] ${detail}`;
  }
  const code = error?.code ?? error?.error;
  const codeSuffix = typeof code === "number" ? ` (code ${code})` : "";
  return `TrueNAS API error: ${detail}${codeSuffix}`;
}

/**
 * An error the server returned, carrying middlewared's own structured fields
 * alongside the formatted message.
 *
 * Callers that need to branch on *which* error this is must read `errname` /
 * `errno` / `reason`. Matching on the formatted message is not equivalent: the
 * message is assembled for a reader and its wording is free to change, so a
 * substring test silently stops matching the day it does.
 */
export class TrueNASApiError extends Error {
  readonly errname?: string;
  readonly errno?: number;
  readonly reason?: string;

  constructor(error?: DDPError) {
    super(formatDDPError(error));
    this.name = "TrueNASApiError";
    this.errname = error?.errname;
    this.errno = error?.code ?? error?.error;
    this.reason = typeof error?.reason === "string" ? error.reason.trim().split("\n")[0] : undefined;
  }
}

/**
 * Whether an error is the server refusing a call for exceeding its rate limit.
 *
 * TrueNAS applies that limit to the methods it accepts before a session is
 * authenticated — the login among them — counted per method and per source
 * address. Several callers from one address therefore share one budget.
 *
 * Keyed on the structured fields, never on the formatted message.
 */
export function isRateLimitRefusal(err: unknown): boolean {
  if (!(err instanceof TrueNASApiError)) return false;
  return err.errname === "EBUSY" && /rate limit/i.test(err.reason ?? "");
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  settled: boolean;
  method: string;
  idempotent: boolean;
}

/**
 * Thrown when a request fails to be written to the WebSocket — either
 * because `ws.send` invoked its callback with an error, or threw
 * synchronously. Distinct from API-level errors so callers can
 * distinguish "never reached the server" from "server rejected".
 */
export class WebSocketSendError extends Error {
  constructor(message: string) {
    super(`Failed to send request: ${message}`);
    this.name = "WebSocketSendError";
  }
}

/**
 * Thrown when a non-idempotent request was in flight (or about to retry)
 * across a connection drop. The server may or may not have processed
 * the original send, so retrying could double-create / double-mutate.
 * Callers must decide whether to manually retry.
 */
export class ReconnectAborted extends Error {
  constructor(method: string) {
    super(`Connection lost during non-idempotent call '${method}'; not retrying to avoid duplicate side effects`);
    this.name = "ReconnectAborted";
  }
}

/**
 * Method names that are safe to retry across a transparent reconnect.
 * Read-only queries and the job-poll endpoint. Anything else is treated
 * as potentially-side-effectful and surfaces ReconnectAborted instead.
 */
const IDEMPOTENT_METHOD_RE = /(\.query|\.get_instance|\.config)$|^core\.get_jobs$/;

function inferIdempotent(method: string): boolean {
  return IDEMPOTENT_METHOD_RE.test(method);
}

/** Initial delay between job-poll attempts. Exported for tests. */
export const INITIAL_POLL_DELAY_MS = 1_000;

/** Cap on the job-poll delay after backoff. Exported for tests. */
export const MAX_POLL_DELAY_MS = 15_000;

/**
 * Compute the next poll delay from the current one — exponential growth
 * (×1.5) capped at MAX_POLL_DELAY_MS. Pure helper so the backoff curve
 * can be asserted directly without driving a full waitForJob loop.
 */
export function nextPollDelay(currentMs: number): number {
  return Math.min(Math.floor(currentMs * 1.5), MAX_POLL_DELAY_MS);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class TrueNASClient {
  private wsUrl: string;
  private baseUrl: string;
  private apiKey: string;
  private verifySsl: boolean;
  private logger: Logger;
  private keepaliveIntervalMs: number;

  private ws: WebSocket | null = null;
  private pending = new Map<string, PendingRequest>();
  private authenticated = false;
  private connectPromise: Promise<void> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;

  constructor(config: TrueNASClientConfig) {
    const base = config.baseUrl.replace(/\/+$/, "");
    this.baseUrl = base;
    this.apiKey = config.apiKey;
    this.verifySsl = config.verifySsl ?? true;
    this.logger = config.logger ?? noopLogger;
    this.keepaliveIntervalMs = config.keepaliveIntervalMs ?? 0;

    // Build WebSocket URL
    this.wsUrl = toWsUrl(base);
  }

  /**
   * Connect to TrueNAS WebSocket and authenticate.
   * Safe to call multiple times — returns existing connection if already connected.
   */
  async connect(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN && this.authenticated) return;
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = this.doConnect();
    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  private async doConnect(): Promise<void> {
    this.cleanup();

    const ws = new WebSocket(this.wsUrl, {
      rejectUnauthorized: this.verifySsl,
      handshakeTimeout: 10_000,
      maxPayload: 10 * 1024 * 1024, // 10MB

      // ws 8.21 introduced a client-side `maxFragments` default of 16,384.
      // `maxPayload` bounds total SIZE; this bounds the number of FRAMES one
      // message may arrive in, and it is a new limit we never opted into.
      //
      // Measured across both versions during review: 16,384 fragments pass on
      // 8.20.0 and 8.21.3; 16,385 passes on 8.20.0 and throws
      // WS_ERR_TOO_MANY_BUFFERED_PARTS on 8.21.3. A 9.4 MB *unfragmented*
      // message is unaffected either way.
      //
      // TrueNAS would have to split one response into >16,384 frames
      // (averaging <640 B/frame at our 10 MB cap) to hit it, which we could
      // not observe happening — but the failure mode if it ever did is the
      // worst kind to diagnose: a socket-level error trips failAllPending,
      // tears the connection, and surfaces as intermittent failures spread
      // across every action category, looking like a network or TrueNAS fault
      // rather than a dependency default. `0` restores the pre-8.21 behaviour;
      // maxPayload still bounds the memory.
      // @types/ws (8.5.x) predates this option, so the literal is widened
      // rather than the whole options object being cast away — a blanket cast
      // here would also silence a genuine typo in any sibling field.
      ...({ maxFragments: 0 } as { maxFragments?: number }),
    });

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        ws.terminate();
        reject(new Error("WebSocket connection timed out"));
      }, 10_000);

      ws.once("open", () => {
        clearTimeout(timeout);
        resolve();
      });
      ws.once("error", (err) => {
        clearTimeout(timeout);
        reject(new Error(`WebSocket connection failed: ${err.message}`));
      });
    });

    this.ws = ws;

    // DDP handshake (before read loop — handshake uses its own temporary handler)
    await this.handshake();

    // Start the generic read loop only after handshake completes
    this.startReadLoop();

    // Authenticate
    const authResult = await this.callRaw("auth.login_with_api_key", [this.apiKey]);
    if (authResult !== true) {
      this.close();
      this.logger.error("ws auth failed", { url: this.wsUrl });
      throw new Error("TrueNAS authentication failed — check API key");
    }
    this.authenticated = true;
    this.logger.info("ws connected", { url: this.wsUrl });
    this.startKeepalive();
  }

  private startKeepalive(): void {
    if (this.keepaliveIntervalMs <= 0) return;
    this.stopKeepalive();
    this.keepaliveTimer = setInterval(() => {
      this.callRaw("system.info", [], 5_000, true)
        .then(() => this.logger.debug("keepalive ok"))
        .catch((err) => {
          this.logger.warn("keepalive failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }, this.keepaliveIntervalMs);
    // Don't keep the event loop alive on this timer alone.
    if (typeof this.keepaliveTimer.unref === "function") {
      this.keepaliveTimer.unref();
    }
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  private async handshake(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        settled = true;
        clearTimeout(timeout);
        this.ws?.off("message", handler);
      };

      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error("DDP handshake timed out"));
      }, 10_000);

      const handler = (data: WebSocket.Data) => {
        if (settled) return;
        try {
          const msg = JSON.parse(data.toString());
          if (msg.msg === "connected") {
            cleanup();
            resolve();
          } else if (msg.msg === "failed") {
            cleanup();
            reject(new Error(`DDP handshake failed: ${JSON.stringify(msg)}`));
          }
        } catch {
          // ignore parse errors during handshake
        }
      };

      this.ws?.on("message", handler);
      this.ws?.send(JSON.stringify({
        msg: "connect",
        version: "1",
        support: ["1"],
      }));
    });
  }

  private startReadLoop(): void {
    if (!this.ws) return;

    this.ws.on("message", (data: WebSocket.Data) => {
      try {
        const msg = JSON.parse(data.toString()) as DDPResponse;
        if (!msg.id) return; // Ignore messages without IDs (ping, sub events)

        if (msg.msg === "failed" || msg.error) {
          this.settlePending(msg.id, "reject", new TrueNASApiError(msg.error));
        } else {
          this.settlePending(msg.id, "resolve", msg.result);
        }
      } catch {
        // Ignore unparseable messages
      }
    });

    this.ws.on("close", () => {
      this.failAllPending(new Error("WebSocket connection closed"));
      this.authenticated = false;
      this.logger.warn("ws closed", { pending: this.pending.size });
    });

    this.ws.on("error", (err) => {
      this.failAllPending(new Error(`WebSocket error: ${err.message}`));
      this.logger.error("ws error", { error: err.message });
    });
  }

  /**
   * Call a TrueNAS WebSocket API method.
   * Automatically connects if not already connected.
   *
   * @param idempotent  Override the inferred idempotency hint. When the
   *                    underlying ws drops and reconnect succeeds, only
   *                    idempotent calls are auto-retried; non-idempotent
   *                    calls reject with `ReconnectAborted` so callers can
   *                    decide whether duplicate side effects are safe.
   *                    Default: inferred from method name (`*.query`,
   *                    `*.get_instance`, `*.config`, `core.get_jobs`).
   */
  async call(method: string, params: unknown[] = [], timeoutMs = 30_000, idempotent?: boolean): Promise<unknown> {
    await this.connect();

    const isIdempotent = idempotent ?? inferIdempotent(method);
    const start = Date.now();

    try {
      const result = await this.callRaw(method, params, timeoutMs, isIdempotent);
      this.logger.debug("rpc ok", { method, durMs: Date.now() - start });
      return result;
    } catch (err) {
      if (!isConnectionError(err)) {
        this.logger.warn("rpc err", {
          method,
          durMs: Date.now() - start,
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }

      // Connection dropped. Idempotent calls retry transparently; everything
      // else surfaces ReconnectAborted so the caller can make the safety
      // call about replaying.
      if (!isIdempotent) {
        this.cleanup();
        this.logger.warn("rpc abort (non-idempotent reconnect)", {
          method,
          durMs: Date.now() - start,
        });
        throw new ReconnectAborted(method);
      }

      this.cleanup();
      this.logger.info("rpc retry on reconnect", { method });
      await this.connect();
      const result = await this.callRaw(method, params, timeoutMs, isIdempotent);
      this.logger.debug("rpc ok (after retry)", { method, durMs: Date.now() - start });
      return result;
    }
  }

  private callRaw(method: string, params: unknown[], timeoutMs = 30_000, idempotent = false): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error("WebSocket not connected"));
        return;
      }

      const id = randomUUID();

      const timer = setTimeout(() => {
        this.settlePending(id, "reject", new Error(`Request timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer, settled: false, method, idempotent });

      const request: DDPRequest = { id, msg: "method", method, params };
      const payload = JSON.stringify(request);

      try {
        this.ws.send(payload, (err) => {
          if (err) this.settlePending(id, "reject", new WebSocketSendError(err.message));
        });
      } catch (e) {
        this.settlePending(id, "reject", new WebSocketSendError(e instanceof Error ? e.message : String(e)));
      }
    });
  }

  /**
   * Single state-transition point for settling a pending request.
   * Idempotent: subsequent calls for the same id are no-ops. This eliminates
   * the late-response-after-timeout race and any double-settle attempts from
   * timer / message-handler / send-error / close / error paths.
   */
  private settlePending(id: string, mode: "resolve" | "reject", payload: unknown): void {
    const req = this.pending.get(id);
    if (!req || req.settled) return;
    req.settled = true;
    this.pending.delete(id);
    clearTimeout(req.timer);
    if (mode === "resolve") {
      req.resolve(payload);
    } else {
      req.reject(payload as Error);
    }
  }

  /**
   * Wait for a long-running job to complete.
   * Polls core.get_jobs with exponential backoff (start 1s, ×1.5, cap 15s)
   * and skips poll attempts while the WebSocket is disconnected so we
   * don't burn timeout budget hammering reconnects.
   */
  async waitForJob(jobId: number, timeoutMs = 300_000): Promise<JobResult> {
    const start = Date.now();
    let delay = INITIAL_POLL_DELAY_MS;

    while (Date.now() - start < timeoutMs) {
      const remaining = timeoutMs - (Date.now() - start);

      // If the ws isn't connected, sleep BEFORE reconnecting so a down
      // TrueNAS cannot produce back-to-back reconnect storms — the backoff
      // does the throttling.
      //
      // This used to skip the reconnect entirely and "let the next call()
      // reconnect through its normal path". That assumed some other caller
      // would eventually issue a call, which is false on the upload path:
      // `putFileContent` reaches middlewared over HTTP (`/_upload`) and may
      // never have opened the WebSocket at all, so the loop spun for the full
      // timeout and reported a write that had in fact already succeeded.
      if (!this.isConnected()) {
        await sleep(Math.min(delay, remaining));
        delay = nextPollDelay(delay);
        try {
          await this.connect();
        } catch {
          // Stay in the loop; the next iteration backs off further.
        }
        continue;
      }

      const jobs = await this.call(
        "core.get_jobs",
        [[["id", "=", jobId]]],
        30_000,
      ) as JobResult[];

      const target = Array.isArray(jobs)
        ? jobs.find((j) => j.id === jobId)
        : undefined;

      if (target) {
        if (target.state === "SUCCESS") return target;
        if (target.state === "FAILED") {
          throw new Error(`Job ${jobId} failed: ${target.error}`);
        }
        if (target.state === "ABORTED") {
          throw new Error(`Job ${jobId} was aborted`);
        }
      }

      await sleep(Math.min(delay, timeoutMs - (Date.now() - start)));
      delay = nextPollDelay(delay);
    }
    throw new Error(`Job ${jobId} timed out after ${timeoutMs}ms`);
  }

  /**
   * Read a file's content.
   *
   * `filesystem.get` writes to a pipe, so its bytes never traverse the
   * WebSocket: `core.download` starts the job and mints a single-use,
   * origin-matched `/_download` URL with a 300-second TTL, and the bytes come
   * back over HTTPS. `buffered: true` makes the job complete before the fetch
   * rather than blocking the download on a live writer, which matters because
   * a failure then surfaces as a job error instead of a truncated read.
   */
  async getFileContent(path: string, limitBytes: number): Promise<Buffer> {
    const handle = await this.call("core.download", [
      "filesystem.get",
      [path],
      path.split("/").pop() || "download",
      true,
    ]) as [number, string];

    if (!Array.isArray(handle) || typeof handle[1] !== "string") {
      throw new Error(`core.download returned an unexpected shape: ${JSON.stringify(handle)}`);
    }
    const [jobId, url] = handle;

    // Wait for the buffered job first so a read failure (missing file,
    // permission denied) is reported as such, rather than as an empty body.
    await this.waitForJob(jobId);

    return downloadFromPipe(
      { baseUrl: this.baseUrl, apiKey: this.apiKey, verifySsl: this.verifySsl },
      url,
      limitBytes,
    );
  }

  /**
   * Write a file's content.
   *
   * The `/_upload` 200 only means the job was enqueued, so the job is awaited
   * here — otherwise a write that failed inside middlewared would be reported
   * to the caller as a completed write.
   */
  async putFileContent(
    path: string,
    content: Buffer,
    options: { append?: boolean; mode?: number | null } = {},
  ): Promise<JobResult> {
    // Open the WebSocket before sending any bytes. The upload itself is pure
    // HTTP, but the job it enqueues can only be awaited over the WebSocket —
    // and connecting first also fails fast on bad credentials instead of
    // after pushing a payload the server will drop.
    await this.connect();

    const jobId = await uploadToPipe(
      { baseUrl: this.baseUrl, apiKey: this.apiKey, verifySsl: this.verifySsl },
      "filesystem.put",
      [path, { append: options.append ?? false, mode: options.mode ?? null }],
      content,
    );
    return this.waitForJob(jobId);
  }

  private isConnected(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN && this.authenticated;
  }

  /** Test connectivity via WebSocket ping. */
  async ping(): Promise<boolean> {
    try {
      await this.call("system.info", [], 10_000);
      return true;
    } catch {
      return false;
    }
  }

  /** Close the WebSocket connection. */
  close(): void {
    this.cleanup();
  }

  private cleanup(): void {
    this.stopKeepalive();
    this.failAllPending(new Error("Connection closing"));
    this.authenticated = false;
    if (this.ws) {
      this.ws.removeAllListeners();
      if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
        this.ws.close();
      }
      this.ws = null;
    }
  }

  private failAllPending(error: Error): void {
    // Snapshot ids so iteration is unaffected by settlePending's map mutations.
    const ids = [...this.pending.keys()];
    for (const id of ids) {
      this.settlePending(id, "reject", error);
    }
  }

}

// ═══════════════════════════════════════════════════════════════════════
// URL helpers
// ═══════════════════════════════════════════════════════════════════════

function toWsUrl(base: string): string {
  if (base.startsWith("wss://") || base.startsWith("ws://")) {
    return base.replace(/\/+$/, "") + "/websocket";
  }
  const scheme = base.startsWith("http://") ? "ws" : "wss";
  const host = base.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  return `${scheme}://${host}/websocket`;
}

function isConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return (
    msg.includes("broken pipe") ||
    msg.includes("connection reset") ||
    msg.includes("eof") ||
    msg.includes("closed") ||
    msg.includes("connection refused") ||
    msg.includes("timeout") ||
    msg.includes("not connected")
  );
}
