import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// Versions between server and clients (README "Versions", src/peer.ts): what the server says, what the
// clients send, and the notice, with old peers on either side. Old servers are stand-ins on 127.0.0.1 that
// answer as winrpc 0.1.0 does (no version headers); an old client is a request without them. The binary's
// side of `winrpc lock` is held to the same texts by the `peer: …` cases of rs/parity.json.

const dir = mkdtempSync(join(tmpdir(), "winrpc-peer-"));
process.env.IM_UI_LOCK_PATH = join(dir, "im-ui.lock");
// The same fake token as test/lease.test.ts, which may have loaded src/auth.ts first.
process.env.WINRPC_TOKEN = "test-token-0123456789abcdef";
delete process.env.WINRPC_URL;

const { clientHeaders, isOlder, ownVersion, peerOf, PROTOCOL, serverNotice } = await import("../src/peer");
const { makeApp } = await import("../src/server");
const { TOKEN } = await import("../src/auth");
const { statusLine } = await import("../src/tray");

const repo = join(import.meta.dir, "..");
const version: string = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).version;
/** This checkout's version, as it gives it to a peer. */
const own = `${version}+checkout`;

const servers: { stop(force?: boolean): void }[] = [];
afterAll(() => {
  for (const s of servers) s.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

const URL_ = "http://winbox:12371";
const UPGRADE_THERE = "Update the server: `winrpc upgrade` on that machine, then restart `winrpc serve`.";

describe("src/peer.ts", () => {
  test("this copy's version: package.json's, +checkout in a checkout, plain in an install", () => {
    expect(ownVersion()).toBe(own);
    const installed = join(dir, "global", "node_modules", "winrpc");
    mkdirSync(join(installed, "src"), { recursive: true });
    writeFileSync(join(installed, "package.json"), JSON.stringify({ name: "winrpc", version: "0.2.0" }));
    expect(ownVersion(join(installed, "src"))).toBe("0.2.0");
    writeFileSync(join(installed, "package.json"), JSON.stringify({ name: "winrpc", version: "0.2.0 beta" }));
    expect(ownVersion(join(installed, "src"))).toBeNull();
    expect(ownVersion(join(dir, "nowhere"))).toBeNull();
  });

  test("what an answer says of the server", () => {
    const of = (headers: Record<string, string>) => peerOf(new Headers(headers));
    expect(of({ "X-Winrpc-Version": "0.2.0", "X-Winrpc-Protocol": "1" })).toEqual({ version: "0.2.0", protocol: 1 });
    expect(of({})).toEqual({ version: null, protocol: null });
    expect(of({ "x-winrpc-protocol": "007" }).protocol).toBe(7);
    for (const p of ["", "1.0", "-1", "one", "1234567890", "1, 1"]) expect(of({ "x-winrpc-protocol": p }).protocol).toBeNull();
    for (const v of ["", "0.1.0 beta", "0.1.0, 0.2.0", "1".repeat(65)]) expect(of({ "x-winrpc-version": v }).version).toBeNull();
  });

  test("the headers a client sends", () => {
    expect(clientHeaders("0.2.0")).toEqual({ "x-winrpc-version": "0.2.0", "x-winrpc-protocol": "1" });
    expect(clientHeaders(null)).toEqual({ "x-winrpc-protocol": "1" });
  });

  test("older by version, never a checkout's", () => {
    expect(isOlder("0.1.0", "0.2.0")).toBe(true);
    expect(isOlder("0.1.9", "0.2.0+checkout")).toBe(true);
    expect(isOlder("0.2.0", "0.2.0")).toBe(false);
    expect(isOlder("0.3.0", "0.2.0")).toBe(false);
    expect(isOlder("0.1.0+checkout", "0.2.0")).toBe(false);
    expect(isOlder("abc", "0.2.0")).toBe(false);
    expect(isOlder(null, "0.2.0")).toBe(false);
  });

  // The same texts as rs/src/peer.rs's tests.
  test("the notices", () => {
    const notice = (version: string | null, protocol: number | null, mine: string | null) => serverNotice(URL_, { version, protocol }, mine);
    expect(notice(null, null, "0.2.0")).toBeNull();
    expect(notice("0.2.0", 1, "0.2.0")).toBeNull();
    expect(notice("0.3.0", 1, "0.2.0")).toBeNull();
    expect(notice("0.1.0+checkout", 1, "0.2.0")).toBeNull();
    expect(notice("0.1.0", 1, "0.2.0")).toBe(`The winrpc server at ${URL_} runs winrpc 0.1.0, older than this client (0.2.0). ${UPGRADE_THERE}`);
    expect(notice("0.1.0", null, "0.2.0")).toBe(`The winrpc server at ${URL_} runs winrpc 0.1.0, older than this client (0.2.0). ${UPGRADE_THERE}`);
    expect(notice("0.1.0", 0, "0.2.0")).toBe(
      `The winrpc server at ${URL_} speaks protocol 0 (winrpc 0.1.0); this client speaks protocol 1 (winrpc 0.2.0). ${UPGRADE_THERE}`,
    );
    expect(notice("0.1.0+checkout", 0, null)).toBe(
      `The winrpc server at ${URL_} speaks protocol 0 (winrpc 0.1.0+checkout); this client speaks protocol 1. Update the server: pull its checkout, then restart \`winrpc serve\`.`,
    );
    expect(notice(null, 2, "0.2.0")).toBe(
      `The winrpc server at ${URL_} speaks protocol 2; this client speaks protocol 1 (winrpc 0.2.0). Update this client: \`winrpc upgrade\` here.`,
    );
    expect(notice("0.9.0", 2, "0.2.0+checkout")).toBe(
      `The winrpc server at ${URL_} speaks protocol 2 (winrpc 0.9.0); this client speaks protocol 1 (winrpc 0.2.0+checkout). Update this client: pull this checkout.`,
    );
  });
});

describe("the server says its version", () => {
  const app = makeApp();
  const call = (path: string, headers: Record<string, string> = {}) => app.handle(new Request(`http://local${path}`, { headers }));
  const auth = { authorization: `Bearer ${TOKEN}` };
  const says = (res: Response) => ({ version: res.headers.get("x-winrpc-version"), protocol: res.headers.get("x-winrpc-protocol") });

  test("/health, without the token: the version and protocol in its headers and in the JSON", async () => {
    const res = await call("/health");
    expect(res.status).toBe(200);
    expect(says(res)).toEqual({ version: own, protocol: String(PROTOCOL) });
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, version: own, protocol: PROTOCOL });
    expect(typeof body.uptime).toBe("number");
    expect(body.pid).toBe(process.pid);
  });

  test("/version too", async () => {
    const res = await call("/version", auth);
    expect(says(res)).toEqual({ version: own, protocol: "1" });
    expect(await res.json()).toMatchObject({ platform: process.platform, version: own, protocol: PROTOCOL });
  });

  test("a 401 carries the headers, and nothing else changes", async () => {
    const res = await call("/lock");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe('Basic realm="winrpc"');
    expect(says(res)).toEqual({ version: own, protocol: "1" });
  });

  test("an old client (no version headers) and a new one get the same answer", async () => {
    const old = await call("/lock", auth);
    const fresh = await call("/lock", { ...auth, ...clientHeaders("0.9.0") });
    expect(old.status).toBe(200);
    expect(fresh.status).toBe(200);
    expect(await old.json()).toEqual(await fresh.json());
    expect(says(old)).toEqual(says(fresh));
  });

  test("an old client over HTTP: winrpc 0.1.0's fetch of /lock", async () => {
    const server = makeApp().listen({ hostname: "127.0.0.1", port: 0 });
    servers.push(server);
    const res = await fetch(`http://127.0.0.1:${server.server!.port}/lock`, { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ locked: false, lease: null });
    expect(res.headers.get("x-winrpc-version")).toBe(own);
  });
});

describe("the client compares", () => {
  /** A server that answers every request with `reply`, and keeps the headers it was sent. */
  function standIn(reply: () => Response) {
    const seen: Headers[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        seen.push(req.headers);
        return reply();
      },
    });
    servers.push(server);
    return { url: `http://127.0.0.1:${server.port}`, seen };
  }
  const answer = (body: unknown, headers: Record<string, string> = {}, status = 200) => () => Response.json(body, { status, headers });
  const UNLOCKED = { locked: false, lease: null };

  async function winrpc(args: string[], stdin?: string) {
    const env: Record<string, string | undefined> = { ...process.env, WINRPC_UPDATES: "off" };
    for (const name of ["WINRPC_URL", "WINRPC_TOKEN", "WINRPC_LEASE", "FORCE_COLOR"]) delete env[name];
    const cwd = mkdtempSync(join(dir, "cwd-"));
    const proc = Bun.spawn([process.execPath, join(repo, "src", "index.ts"), ...args], {
      cwd,
      env: env as Record<string, string>,
      stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, code };
  }

  test("against an old server (no version headers): as before, not a word more; it was sent ours", async () => {
    const s = standIn(answer(UNLOCKED));
    const r = await winrpc(["lock", "--url", s.url]);
    expect(r).toEqual({ stdout: `${JSON.stringify(UNLOCKED, null, 2)}\n`, stderr: "", code: 0 });
    expect(s.seen[0].get("x-winrpc-version")).toBe(own);
    expect(s.seen[0].get("x-winrpc-protocol")).toBe("1");
  });

  test("against this server: nothing to say", async () => {
    const server = makeApp().listen({ hostname: "127.0.0.1", port: 0 });
    servers.push(server);
    const r = await winrpc(["lock", "--url", `http://${TOKEN}@127.0.0.1:${server.server!.port}`]);
    expect(r).toEqual({ stdout: `${JSON.stringify(UNLOCKED, null, 2)}\n`, stderr: "", code: 0 });
  });

  test("against an older server: says so before the answer, and how to update it", async () => {
    const s = standIn(answer({ ok: false, error: "no such lease (expired or released)" }, { "X-Winrpc-Version": "0.0.1", "X-Winrpc-Protocol": "1" }, 410));
    const r = await winrpc(["lock", "--url", s.url]);
    expect(r.stderr).toBe(
      `The winrpc server at ${s.url} runs winrpc 0.0.1, older than this client (${own}). ${UPGRADE_THERE}\nHTTP 410 Gone on /lock\n{"ok":false,"error":"no such lease (expired or released)"}\n`,
    );
    expect(r.code).toBe(1);
  });

  test("against a server on a newer protocol: update this client", async () => {
    const s = standIn(answer(UNLOCKED, { "X-Winrpc-Version": "99.0.0", "X-Winrpc-Protocol": String(PROTOCOL + 1) }));
    const r = await winrpc(["lock", "--url", s.url]);
    expect(r.stderr).toBe(
      `The winrpc server at ${s.url} speaks protocol ${PROTOCOL + 1} (winrpc 99.0.0); this client speaks protocol ${PROTOCOL} (winrpc ${own}). Update this client: pull this checkout.\n`,
    );
    expect(r.code).toBe(0);
  });

  test("ahk-repl says it once, whatever the number of lines", async () => {
    const s = standIn(answer({ ok: true, stdout: "done", stderr: "", exitCode: 0 }, { "X-Winrpc-Version": "0.0.1", "X-Winrpc-Protocol": "1" }));
    const r = await winrpc(["ahk-repl", s.url], "MsgBox 1\nMsgBox 2\nMsgBox 3\n");
    expect(r.stdout).toBe("done\ndone\ndone\n");
    expect(r.stderr).toBe(`The winrpc server at ${s.url} runs winrpc 0.0.1, older than this client (${own}). ${UPGRADE_THERE}\n`);
    expect(s.seen.map((h) => h.get("x-winrpc-version"))).toEqual([own, own, own]);
  });
});

describe("the tray", () => {
  const port = process.env.PORT ?? "12371";
  test("shows the server's version, and marks one older than the tray", () => {
    expect(statusLine(null, "0.2.0")).toBe(`winrpc :${port} — DOWN`);
    expect(statusLine({ ok: true, uptime: 90, pid: 7 }, "0.2.0")).toBe(`winrpc :${port} — up 1m (pid 7)`);
    expect(statusLine({ ok: true, uptime: 90, pid: 7, version: "0.2.0" }, "0.2.0")).toBe(`winrpc 0.2.0 :${port} — up 1m (pid 7)`);
    expect(statusLine({ ok: true, uptime: 90, pid: 7, version: "0.1.0" }, "0.2.0")).toBe(`winrpc 0.1.0 :${port} — up 1m (pid 7), older than this tray (0.2.0)`);
    expect(statusLine({ ok: true, uptime: 90, pid: 7, version: "0.1.0+checkout" }, "0.2.0")).toBe(`winrpc 0.1.0+checkout :${port} — up 1m (pid 7)`);
    expect(statusLine({ ok: true, uptime: 90, pid: 7, version: { evil: 1 } }, "0.2.0")).toBe(`winrpc :${port} — up 1m (pid 7)`);
  });
});
