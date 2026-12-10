import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { tooltipFor } from "../src/tray";

// Updates (README "Updates") of the JavaScript, against a registry of our own on 127.0.0.1 that knows a
// newer winrpc, 9.9.9. A global install is laid out in a temporary directory as bun lays one out;
// nothing is installed. The binary's side is rs/tests/updates.rs.

const repo = join(import.meta.dir, "..");
const version: string = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).version;

const registry = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const m = /^\/winrpc\/([^/]+)$/.exec(new URL(req.url).pathname);
    if (!m) return new Response("{}", { status: 404 });
    return Response.json({ version: m[1] === "latest" ? "9.9.9" : decodeURIComponent(m[1]) });
  },
});
const registryUrl = `http://127.0.0.1:${registry.port}/`;

const made: string[] = [];
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}
afterAll(() => {
  registry.stop(true);
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** The package as it ships, in bun's global layout, with this checkout's node_modules. */
const installed = (() => {
  const root = join(tmp("winrpc-global-"), "install", "global", "node_modules", "winrpc");
  mkdirSync(root, { recursive: true });
  for (const file of ["package.json", "updates.mjs"]) cpSync(join(repo, file), join(root, file));
  cpSync(join(repo, "src"), join(root, "src"), { recursive: true });
  symlinkSync(join(repo, "node_modules"), join(root, "node_modules"), "junction");
  return root;
})();

/** A user's shell: updates on, the cache in `cache`, and our registry. */
function userEnv(cache: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    npm_config_registry: registryUrl,
    NPM_CONFIG_REGISTRY: registryUrl,
    XDG_CACHE_HOME: cache,
    LOCALAPPDATA: cache,
  };
  for (const name of [
    "CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "TF_BUILD", "JENKINS_URL", "NODE_ENV",
    "NO_UPDATE_NOTIFIER", "WINRPC_UPDATES", "WINRPC_NO_UPDATE_NOTIFIER", "WINRPC_URL", "WINRPC_TOKEN",
  ]) {
    delete env[name];
  }
  return { ...(env as Record<string, string>), ...extra };
}

async function run(args: string[], env: Record<string, string>) {
  const proc = Bun.spawn(["bun", ...args], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

const state = (cache: string) => {
  try {
    return readFileSync(join(cache, "winrpc", "update-check.txt"), "utf8");
  } catch {
    return "";
  }
};

async function waitFor(what: string, ok: () => boolean) {
  const end = Date.now() + 15_000;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(100);
  }
}

describe("winrpc upgrade", () => {
  test("--check from a checkout reports the newer version and leaves the checkout alone", async () => {
    const r = await run(["src/index.ts", "upgrade", "--check"], userEnv(tmp("winrpc-cache-")));
    expect(r.stdout).toBe(
      `winrpc 9.9.9 is available (this is ${version}).\nUpdate it where it was installed (a checkout).\n`,
    );
    expect(r.code).toBe(0);
  });

  test("--check from a global install names the command that updates it", async () => {
    const r = await run([join(installed, "src", "index.ts"), "upgrade", "--check"], userEnv(tmp("winrpc-cache-")));
    expect(r.stdout).toBe(`winrpc 9.9.9 is available (this is ${version}).\nUpdate: bun add -g winrpc@latest\n`);
    expect(r.code).toBe(0);
  });

  test("an option it does not have is turned down, and nothing is installed", async () => {
    const r = await run(["src/index.ts", "upgrade", "--chek"], userEnv(tmp("winrpc-cache-")));
    expect(r.stderr).toContain("Unknown argument: chek");
    expect(r.code).toBe(1);
  });
});

describe("the check a command starts", () => {
  test("asks the registry in the background", async () => {
    const cache = tmp("winrpc-cache-");
    const r = await run([join(installed, "src", "index.ts"), "--help"], userEnv(cache));
    expect(r.code).toBe(0);
    await waitFor("the background check", () => state(cache).includes("latest=9.9.9"));
    expect(state(cache)).toContain("command=bun add -g winrpc@latest");
  });

  test("is off in CI: no state file, nothing printed", async () => {
    const cache = tmp("winrpc-cache-");
    const r = await run([join(installed, "src", "index.ts"), "--help"], userEnv(cache, { CI: "true" }));
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    await Bun.sleep(1000);
    expect(existsSync(join(cache, "winrpc"))).toBe(false);
  });
});

describe("the tray's tooltip", () => {
  const port = process.env.PORT ?? "12371";
  test("is the server's state, then the first line of an update notice", () => {
    expect(tooltipFor(true, null)).toBe(`winrpc :${port} — up`);
    expect(
      tooltipFor(false, "winrpc 9.9.9 is available (this is 0.1.0). Update: bun add -g winrpc@latest\n(WINRPC_UPDATES=off turns these notices off.)"),
    ).toBe(`winrpc :${port} — down\nwinrpc 9.9.9 is available (this is 0.1.0). Update: bun add -g winrpc@latest`);
  });

  test("stays within what Windows shows", () => {
    expect(tooltipFor(true, `winrpc 0.1.0 is deprecated: ${"x".repeat(200)}`).length).toBeLessThanOrEqual(120);
  });
});
