import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

/**
 * The hand-on, tested where it is actually delivered.
 *
 * `resolveClient` decides which client the server serves from, but the saving
 * only happens if `cli.ts` passes the connected client to `startStdio`. That is
 * one argument on one line, and deleting it restores the second login while
 * every other test in this suite stays green — measured, not assumed. Nothing
 * below mocks the socket: a real server counts the logins a real CLI performs.
 */

let serverDir: string;
let bundlePath: string;

beforeAll(async () => {
  // Built here rather than read from `dist/`, so the test cannot pass by
  // silently measuring a stale artefact or skipping when none exists.
  // Inside node_modules deliberately, not the system temp directory: the
  // bundle keeps its dependencies external, so it has to sit somewhere Node
  // resolves them from. node_modules is already ignored by git.
  serverDir = mkdtempSync(join(process.cwd(), "node_modules", ".cli-login-budget-"));
  bundlePath = join(serverDir, "cli.cjs");
  await build({
    entryPoints: ["src/cli.ts"],
    bundle: true,
    platform: "node",
    format: "cjs",
    packages: "external",
    outfile: bundlePath,
    logLevel: "silent",
  });
}, 60_000);

afterAll(() => rmSync(serverDir, { recursive: true, force: true }));

interface Standin {
  url: string;
  logins: () => number;
  methods: () => string[];
  close: () => Promise<void>;
}

/** A WebSocket server that speaks just enough DDP, and counts logins. */
async function standin(): Promise<Standin> {
  const methods: string[] = [];
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/websocket" });

  wss.on("connection", (ws: WsSocket) => {
    ws.on("message", (raw) => {
      let msg: { msg?: string; id?: string; method?: string };
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.msg === "connect") {
        ws.send(JSON.stringify({ msg: "connected", session: "s1" }));
        return;
      }
      if (msg.msg === "method" && msg.method) {
        methods.push(msg.method);
        const result =
          msg.method === "auth.login_with_api_key" ? true : { version: "27.0.0-RC.1", hostname: "h" };
        ws.send(JSON.stringify({ id: msg.id, msg: "result", result }));
      }
    });
  });

  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  const { port } = wss.address() as { port: number };

  return {
    url: `ws://127.0.0.1:${port}`,
    logins: () => methods.filter((m) => m === "auth.login_with_api_key").length,
    methods: () => [...methods],
    close: () => new Promise<void>((resolve) => wss.close(() => resolve())),
  };
}

/** Drive the CLI over stdio: initialize, then one tier-3 read. */
async function oneToolCall(
  child: ChildProcessWithoutNullStreams,
): Promise<Record<string, unknown>> {
  const replies = new Map<number, Record<string, unknown>>();
  let buf = "";
  child.stdout.on("data", (d: Buffer) => {
    buf += d.toString();
    for (const line of buf.split("\n").slice(0, -1)) {
      if (!line.trim()) continue;
      try {
        const m = JSON.parse(line) as { id?: number };
        if (typeof m.id === "number") replies.set(m.id, m as Record<string, unknown>);
      } catch {
        /* not a JSON-RPC line */
      }
    }
    buf = buf.slice(buf.lastIndexOf("\n") + 1);
  });

  const send = (o: unknown) => child.stdin.write(JSON.stringify(o) + "\n");
  const waitFor = async (id: number) => {
    for (let i = 0; i < 300; i++) {
      if (replies.has(id)) return replies.get(id)!;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`no reply to id ${id} within 15s`);
  };

  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } },
  });
  await waitFor(1);
  send({ jsonrpc: "2.0", method: "notifications/initialized" });

  send({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "truenas", arguments: { category: "system", action: "system_info" } },
  });
  return waitFor(2);
}

function startCli(url: string, extraEnv: Record<string, string> = {}): ChildProcessWithoutNullStreams {
  return spawn(process.execPath, [bundlePath], {
    env: {
      ...process.env,
      TRUENAS_URL: url,
      TRUENAS_API_KEY: "placeholder-not-a-real-key",
      TRUENAS_VERIFY_SSL: "false",
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "pipe"],
  }) as ChildProcessWithoutNullStreams;
}

describe("the CLI spends one login from start to first tool call", () => {
  it("logs in exactly once with the start-up check on", async () => {
    const server = await standin();
    const child = startCli(server.url);
    try {
      const reply = await oneToolCall(child);

      // The call really was served — otherwise a login count of 1 would mean
      // nothing, since a server that answers nothing logs in once too.
      expect(JSON.stringify(reply)).toContain("27.0.0-RC.1");
      expect(server.methods()).toContain("system.info");

      expect(server.logins()).toBe(1);
    } finally {
      child.kill("SIGKILL");
      await server.close();
    }
  }, 40_000);

  it("logs in exactly once with the start-up check skipped", async () => {
    const server = await standin();
    const child = startCli(server.url, { TRUENAS_SKIP_PREFLIGHT: "1" });
    try {
      const reply = await oneToolCall(child);

      expect(JSON.stringify(reply)).toContain("27.0.0-RC.1");
      expect(server.logins()).toBe(1);
    } finally {
      child.kill("SIGKILL");
      await server.close();
    }
  }, 40_000);
});
