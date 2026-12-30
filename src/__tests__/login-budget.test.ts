import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "events";

/**
 * What this file protects: a process spends ONE login, not two.
 *
 * TrueNAS counts the methods it accepts before a session is authenticated —
 * the login among them — against a rate limit keyed per method and per source
 * address. Every process starting against one server therefore draws on one
 * shared budget, so halving the logins per start doubles how many starts fit.
 *
 * The start-up check has to connect and log in to do its job. The saving is in
 * handing that connection on instead of closing it and opening a second.
 */

/** A mock socket that answers the DDP handshake, the login and a trivial read. */
class AutoWebSocket extends EventEmitter {
  static OPEN = 1;
  static instances: AutoWebSocket[] = [];
  /** Every method name this socket was asked to call, in order. */
  static methodsCalled: string[] = [];
  /** When set, every method call is answered with this DDP error payload. */
  static failWith: Record<string, unknown> | null = null;

  readyState = 1;

  constructor(_url: string, _opts?: unknown) {
    super();
    AutoWebSocket.instances.push(this);
    setTimeout(() => this.emit("open"), 0);
  }

  send(data: string, cb?: (err?: Error) => void): void {
    cb?.();
    const msg = JSON.parse(data) as { msg?: string; id?: string; method?: string };
    if (msg.msg === "connect") {
      setTimeout(() => this.emit("message", JSON.stringify({ msg: "connected", session: "s1" })), 0);
      return;
    }
    if (msg.msg === "method" && msg.method) {
      AutoWebSocket.methodsCalled.push(msg.method);
      if (AutoWebSocket.failWith && msg.method !== "auth.login_with_api_key") {
        setTimeout(
          () => this.emit("message", JSON.stringify({ id: msg.id, msg: "failed", error: AutoWebSocket.failWith })),
          0,
        );
        return;
      }
      const result = msg.method === "auth.login_with_api_key" ? true : { version: "27.0.0-RC.1" };
      setTimeout(() => this.emit("message", JSON.stringify({ id: msg.id, msg: "result", result })), 0);
    }
  }

  close(): void {
    this.readyState = 3;
  }
  terminate(): void {
    this.readyState = 3;
  }
  removeAllListeners(): this {
    super.removeAllListeners();
    return this;
  }

  static reset(): void {
    AutoWebSocket.instances = [];
    AutoWebSocket.methodsCalled = [];
    AutoWebSocket.failWith = null;
  }
}

vi.mock("ws", () => ({ default: AutoWebSocket, WebSocket: AutoWebSocket }));

const { TrueNASClient, TrueNASApiError, isRateLimitRefusal } = await import("../client.js");
const { preflight } = await import("../preflight.js");
const { resolveClient } = await import("../index.js");

const logins = (): number =>
  AutoWebSocket.methodsCalled.filter((m) => m === "auth.login_with_api_key").length;

const newClient = () =>
  new TrueNASClient({ baseUrl: "https://truenas.invalid:444", apiKey: "k", verifySsl: false });

describe("login budget: one login per process", () => {
  beforeEach(() => AutoWebSocket.reset());

  it("the start-up check spends exactly one login", async () => {
    const client = newClient();
    const result = await preflight(client, 5_000);

    expect(result.ok).toBe(true);
    expect(logins()).toBe(1);
  });

  it("a client that already logged in does not log in again on its next call", async () => {
    // This is the mechanism the saving rests on: reuse costs nothing further.
    const client = newClient();
    await preflight(client, 5_000);
    expect(logins()).toBe(1);

    await client.call("system.info", []);

    expect(logins()).toBe(1);
    expect(AutoWebSocket.instances).toHaveLength(1);
  });

  it("the server serves from the client it was handed, spending no second login", () => {
    // The assertion that fails if the connection is discarded: `resolveClient`
    // is the decision `createServer` makes, so this is not a restatement of it.
    const client = newClient();

    expect(resolveClient({ baseUrl: "https://truenas.invalid:444", apiKey: "k", client })).toBe(client);
  });

  it("builds its own client when none is handed in, so the check stays optional", () => {
    // The control. Skipping the start-up check must still yield a working
    // server, or the saving above would have been bought with a crash.
    const resolved = resolveClient({ baseUrl: "https://truenas.invalid:444", apiKey: "k" });

    expect(resolved).toBeInstanceOf(TrueNASClient);
  });
});

/**
 * The error the client hands upwards must carry the server's own fields.
 *
 * Added because reverting the typed error at the one place the client builds it
 * left the rest of the suite green: every other test constructed the typed
 * error by hand, so nothing asserted that the real client ever produces one.
 * These drive a refusal through the socket instead.
 */
describe("a refusal arrives from the wire with the server's fields intact", () => {
  beforeEach(() => AutoWebSocket.reset());

  it("rejects with the typed error, carrying errname, errno and reason", async () => {
    AutoWebSocket.failWith = { error: 16, errname: "EBUSY", reason: "Rate Limit Exceeded" };
    const client = newClient();

    const err = await client.call("system.info", []).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(TrueNASApiError);
    expect((err as InstanceType<typeof TrueNASApiError>).errname).toBe("EBUSY");
    expect((err as InstanceType<typeof TrueNASApiError>).errno).toBe(16);
    expect((err as InstanceType<typeof TrueNASApiError>).reason).toBe("Rate Limit Exceeded");
  });

  it("is recognised as a rate-limit refusal end to end", async () => {
    AutoWebSocket.failWith = { error: 16, errname: "EBUSY", reason: "Rate Limit Exceeded" };
    const client = newClient();

    const err = await client.call("system.info", []).catch((e: unknown) => e);

    expect(isRateLimitRefusal(err)).toBe(true);
  });

  it("keeps the message a reader sees", async () => {
    AutoWebSocket.failWith = { error: 16, errname: "EBUSY", reason: "Rate Limit Exceeded" };
    const client = newClient();

    const err = await client.call("system.info", []).catch((e: unknown) => e);

    expect((err as Error).message).toBe("TrueNAS API error: [EBUSY] Rate Limit Exceeded (code 16)");
  });

  it("does not call an ordinary failure a rate-limit refusal", async () => {
    AutoWebSocket.failWith = { error: 2, errname: "ENOENT", reason: "Path not found" };
    const client = newClient();

    const err = await client.call("system.info", []).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(TrueNASApiError);
    expect(isRateLimitRefusal(err)).toBe(false);
  });
});
