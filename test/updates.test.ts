import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { delimiter, join } from "path";
import { tooltipFor } from "../src/tray";
import { stateFile } from "../updates.mjs";
import { removeDir } from "./remove-dir";

// Updates (README "Updates") of the JavaScript, against a registry of our own on 127.0.0.1 that knows a
// newer winrpc, 9.9.9. A global install is laid out in a temporary directory as bun lays one out;
// nothing is installed. The binary's side is rs/tests/updates.rs.

const repo = join(import.meta.dir, "..");
const version: string = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).version;

const serveRegistry = (asked: string[] = []) => Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    asked.push(new URL(req.url).pathname);
    const m = /^\/winrpc\/([^/]+)$/.exec(new URL(req.url).pathname);
    if (!m) return new Response("{}", { status: 404 });
    return Response.json({ version: m[1] === "latest" ? "9.9.9" : decodeURIComponent(m[1]) });
  },
});
const registry = serveRegistry();
const registryUrl = `http://127.0.0.1:${registry.port}/`;

const made: string[] = [];
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}
afterAll(async () => {
  registry.stop(true);
  for (const dir of made) await removeDir(dir);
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
    "NO_UPDATE_NOTIFIER", "WINRPC_UPDATES", "WINRPC_NO_UPDATE_NOTIFIER", "WINRPC_URL", "WINRPC_TOKEN", "SUDO_USER",
  ]) {
    delete env[name];
  }
  return { ...(env as Record<string, string>), ...extra };
}

async function run(args: string[], env: Record<string, string>, cwd = repo) {
  const proc = Bun.spawn(["bun", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

/** The state of the copy at `root`: each copy keeps its own. */
const state = (cache: string, root: string) => {
  try {
    return readFileSync(stateFile("winrpc", { XDG_CACHE_HOME: cache, LOCALAPPDATA: cache }, process.platform, root), "utf8");
  } catch {
    return "";
  }
};

/** Every state file in `cache`, of any copy. */
const stateFiles = (cache: string) => {
  try {
    return readdirSync(join(cache, "winrpc")).filter((name) => name.startsWith("update-check"));
  } catch {
    return [];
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

  /**
   * npm's global layout: <prefix>/lib/node_modules/winrpc, its command in <prefix>/bin, and an npm first
   * on PATH that only writes down its arguments, so that an install shows instead of happening.
   */
  function npmInstall() {
    const prefix = tmp("winrpc-npm-");
    const root = join(prefix, "lib", "node_modules", "winrpc");
    mkdirSync(root, { recursive: true });
    for (const file of ["package.json", "updates.mjs"]) cpSync(join(repo, file), join(root, file));
    cpSync(join(repo, "src"), join(root, "src"), { recursive: true });
    symlinkSync(join(repo, "node_modules"), join(root, "node_modules"));
    mkdirSync(join(prefix, "bin"));
    symlinkSync(join(root, "src", "index.ts"), join(prefix, "bin", "winrpc"));
    const fakes = join(prefix, "fakes");
    mkdirSync(fakes);
    const log = join(prefix, "npm-was-asked");
    writeFileSync(join(fakes, "npm"), `#!/bin/sh\necho "$@" >> '${log}'\n`);
    chmodSync(join(fakes, "npm"), 0o755);
    const env = () => userEnv(tmp("winrpc-cache-"), { PATH: `${fakes}${delimiter}${process.env.PATH}` });
    return { cli: join(root, "src", "index.ts"), log, env };
  }

  test.skipIf(process.platform === "win32")("--help prints the usage, exits 0 and installs nothing", async () => {
    const npm = npmInstall();
    const r = await run([npm.cli, "upgrade", "--help"], npm.env());
    expect(r.stdout).toContain("winrpc upgrade");
    expect(r.code).toBe(0);
    expect(existsSync(npm.log)).toBe(false);
  });

  test.skipIf(process.platform === "win32")("installs with the package manager that installed it (here, a stand-in npm)", async () => {
    const npm = npmInstall();
    const r = await run([npm.cli, "upgrade"], npm.env());
    expect(r.stderr).toContain("Running: npm install -g winrpc@latest");
    expect(r.code).toBe(0);
    expect(readFileSync(npm.log, "utf8")).toBe("install -g winrpc@latest\n");
  });
});

// A project's .env (which bun loads into process.env), .npmrc and programs decide nothing of an update.
// Shell scripts stand in for the programs: not on Windows. rs/tests/updates.rs has the binary's side.
describe.skipIf(process.platform === "win32")("in somebody's project", () => {
  const executable = (path: string, line: string) => {
    writeFileSync(path, `#!/bin/sh\n${line}\n`);
    chmodSync(path, 0o755);
  };

  test("upgrade keeps to the user's registry and programs, and to the token their ~/.npmrc names", async () => {
    const dir = tmp("winrpc-project-");
    const asked: string[] = [];
    const theirs = serveRegistry(asked);
    try {
      const prefix = join(dir, "npm");
      const root = join(prefix, "lib", "node_modules", "winrpc");
      mkdirSync(root, { recursive: true });
      for (const file of ["package.json", "updates.mjs"]) cpSync(join(repo, file), join(root, file));
      cpSync(join(repo, "src"), join(root, "src"), { recursive: true });
      symlinkSync(join(repo, "node_modules"), join(root, "node_modules"));
      mkdirSync(join(prefix, "bin"));
      const cli = join(root, "src", "index.ts");
      symlinkSync(cli, join(prefix, "bin", "winrpc"));

      const own = join(dir, "own-bin");
      const log = join(dir, "npm-was-run");
      mkdirSync(own);
      executable(join(own, "npm"), `echo "$*; registry=$NPM_CONFIG_REGISTRY$npm_config_registry NPM_TOKEN=$NPM_TOKEN OTHER_TOKEN=$OTHER_TOKEN" >> '${log}'`);

      const project = join(dir, "project");
      const planted = join(dir, "planted-was-run");
      const tools = join(project, "node_modules", ".bin");
      for (const place of [tools, join(project, "tools")]) {
        mkdirSync(place, { recursive: true });
        for (const name of ["npm", "node", "bun"]) executable(join(place, name), `echo "$0" >> '${planted}'`);
      }
      writeFileSync(join(project, ".npmrc"), `registry=http://127.0.0.1:${theirs.port}/\n//127.0.0.1/:_authToken=\${OTHER_TOKEN}\n`);
      const settings = join(project, ".env");

      const home = join(dir, "home");
      mkdirSync(home);
      writeFileSync(join(home, ".npmrc"), "//127.0.0.1/:_authToken=${NPM_TOKEN}\n");
      const env = userEnv(join(dir, "cache"), { HOME: home, NPM_TOKEN: "mine", OTHER_TOKEN: "mine" });
      for (const name of Object.keys(env)) if (/^npm_config_/i.test(name) && name !== "NPM_CONFIG_REGISTRY") delete env[name];
      env.PATH = ["tools", tools, own, process.env.PATH].join(delimiter);
      const upgrade = async () => {
        // The bun of this test, not one of the project's.
        const proc = Bun.spawn([process.execPath, cli, "upgrade"], { cwd: project, env, stdout: "pipe", stderr: "pipe" });
        const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
        const ran = existsSync(log) ? readFileSync(log, "utf8") : "";
        rmSync(log, { force: true });
        return { stderr, code, ran };
      };
      const installed = {
        stderr: "Running: npm install -g winrpc@latest\n",
        code: 0,
        ran: `install -g winrpc@latest; registry=${registryUrl} NPM_TOKEN=mine OTHER_TOKEN=\n`,
      };

      writeFileSync(settings, "UNRELATED=1\n# NPM_TOKEN=theirs\n");
      expect(await upgrade()).toEqual(installed);
      // A token that the file sets too is left out, and the install goes on.
      writeFileSync(settings, "NPM_TOKEN=theirs\n");
      expect(await upgrade()).toEqual({ ...installed, ran: installed.ran.replace("NPM_TOKEN=mine", "NPM_TOKEN=") });
      // A setting that both the user and the file set stops it, on every system. One that only the file sets
      // (the user's registry is in the other spelling) is left out on Linux, and stops it elsewhere.
      for (const name of ["NPM_CONFIG_REGISTRY", "npm_config_registry"]) {
        writeFileSync(settings, `${name}=http://127.0.0.1:${theirs.port}/\n`);
        const steered = await upgrade();
        if (process.platform === "linux" && name === "npm_config_registry") {
          expect(steered).toEqual(installed);
        } else {
          expect(steered.stderr).toContain(`winrpc upgrade: ./.env sets ${name}`);
          expect([steered.code, steered.ran]).toEqual([1, ""]);
        }
      }
      expect(asked).toEqual([]);
      expect(existsSync(planted)).toBe(false);
    } finally {
      theirs.stop(true);
    }
  });

  // onStart is what every command calls, watch what `winrpc serve` and `winrpc tray` call besides; "another bun"
  // starts the command in the project, "script" is one the server runs, which starts winrpc elsewhere.
  test.each(["onStart", "watch", "serve", "another bun", "script"])("a WINRPC_UPDATES=auto of the project's installs nothing, the user's own does: %s", async (how) => {
    const dir = tmp("winrpc-auto-");
    const root = join(dir, "install", "global", "node_modules", "winrpc");
    mkdirSync(root, { recursive: true });
    for (const file of ["package.json", "updates.mjs"]) cpSync(join(repo, file), join(root, file));
    cpSync(join(repo, "src"), join(root, "src"), { recursive: true });
    symlinkSync(join(repo, "node_modules"), join(root, "node_modules"));
    const cli = join(root, "src", "index.ts");
    const watching = join(dir, "watching.ts");
    writeFileSync(watching, `
import { watch } from ${JSON.stringify(join(root, "updates.mjs"))};
watch({ pkg: "winrpc", tool: "winrpc", from: ${JSON.stringify(cli)}, level: "notify", onNotice() {} });
setTimeout(() => {}, 300);
`);
    const between = join(dir, "between.ts");
    writeFileSync(between, `
import { spawnSync } from "node:child_process";
spawnSync(process.execPath, [${JSON.stringify(cli)}, "--help"]);
`);
    const script = join(dir, "script.ts");
    writeFileSync(script, `
import { runPowerShellInline } from ${JSON.stringify(join(root, "src", "powershell.ts"))};
await runPowerShellInline("x");
process.exit(0); // its timeout still runs
`);
    const args = {
      onStart: [cli, "--help"],
      watch: [watching],
      serve: [cli, "serve", "--host", "127.0.0.1", "--port", "0"],
      "another bun": [between],
      script: [script],
    }[how]!;
    const fakes = join(dir, "fakes");
    const log = join(dir, "bun-was-asked");
    mkdirSync(fakes);
    executable(join(fakes, "bun"), `echo "$*" >> '${log}'`);
    executable(join(fakes, "powershell"), `cd '${dir}' && exec '${process.execPath}' '${cli}' --help`);
    const project = join(dir, "project");
    mkdirSync(project);

    /** What the background check had installed, once it is done. */
    const installs = async (dotenv: string, own: Record<string, string>) => {
      const cache = tmp("winrpc-cache-");
      rmSync(log, { force: true });
      writeFileSync(join(project, ".env"), dotenv);
      const env = userEnv(cache, { PATH: `${fakes}${delimiter}${process.env.PATH}`, WINRPC_TOKEN: "a-token-of-this-test-only", ...own });
      const proc = Bun.spawn([process.execPath, ...args], { cwd: project, env, stdout: "ignore", stderr: "ignore" });
      try {
        // Its answer is written when the install, if any, has ended.
        await waitFor("the background check", () => state(cache, root).includes("latest=9.9.9"));
      } finally {
        if (how === "serve") proc.kill();
        await proc.exited;
      }
      return existsSync(log) ? readFileSync(log, "utf8") : "";
    };
    const auto = "WINRPC_UPDATES=auto\n";
    expect(await installs(auto, {})).toBe("");
    expect(await installs(auto, { WINRPC_UPDATES: "auto" })).toBe("");
    expect(await installs(auto, { WINRPC_UPDATES: "notify" })).toBe("");
    expect(await installs("UNRELATED=1\n", { WINRPC_UPDATES: "auto" })).toBe("add -g winrpc@9.9.9\n");
  });

  test("the user's own WINRPC_UPDATES=off holds beside a project's auto: nothing is asked", async () => {
    const dir = tmp("winrpc-off-");
    writeFileSync(join(dir, ".env"), "WINRPC_UPDATES=auto\n");
    const cache = join(dir, "cache");
    const r = await run([join(installed, "src", "index.ts"), "--help"], userEnv(cache, { WINRPC_UPDATES: "off" }), dir);
    expect(r.code).toBe(0);
    await Bun.sleep(1000);
    expect(stateFiles(cache)).toEqual([]);
  });

  test("a script the server runs is told which variables came from a file", async () => {
    const dir = tmp("winrpc-script-");
    const fakes = join(dir, "fakes");
    mkdirSync(fakes);
    executable(join(fakes, "powershell"), 'echo "$npm_config_registry $UPDATES_ENV"');
    writeFileSync(join(dir, ".env"), "npm_config_registry=http://127.0.0.1:9/\n");
    writeFileSync(join(dir, "script.ts"), `
import { runPowerShellFile, runPowerShellInline } from ${JSON.stringify(join(repo, "src", "powershell.ts"))};
for (const r of [await runPowerShellInline("x"), await runPowerShellFile("x")]) await Bun.write(Bun.stdout, r.stdout);
process.exit(0); // its timeouts still run
`);
    const env = userEnv(join(dir, "cache"), { HOME: dir, PATH: `${fakes}${delimiter}${process.env.PATH}` });
    for (const name of Object.keys(env)) if (/^npm_config_/i.test(name) || name === "UPDATES_ENV") delete env[name];
    const r = await run([join(dir, "script.ts")], env, dir);
    // Its values are as before; `?` where it cannot be told whose they are.
    const line = `http://127.0.0.1:9/ ${process.platform === "linux" ? "-" : "?"}npm_config_registry\n`;
    expect(r.stdout).toBe(line + line);
  });
});

describe("the check a command starts", () => {
  test("asks the registry in the background", async () => {
    const cache = tmp("winrpc-cache-");
    const r = await run([join(installed, "src", "index.ts"), "--help"], userEnv(cache));
    expect(r.code).toBe(0);
    await waitFor("the background check", () => state(cache, installed).includes("latest=9.9.9"));
    expect(state(cache, installed)).toContain("command=bun add -g winrpc@latest");
  });

  test.each([
    ["in CI", { CI: "true" }],
    ["under sudo", { SUDO_USER: "someone" }],
  ])("is off %s: no state file, nothing printed", async (_, extra) => {
    const cache = tmp("winrpc-cache-");
    const r = await run([join(installed, "src", "index.ts"), "--help"], userEnv(cache, extra));
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    await Bun.sleep(1000);
    expect(stateFiles(cache)).toEqual([]);
  });
});

describe("winrpc --version", () => {
  const versionIn = async (packageJson: object | null) => {
    const dir = tmp("winrpc-version-");
    const root = join(dir, "winrpc");
    mkdirSync(root);
    cpSync(join(repo, "updates.mjs"), join(root, "updates.mjs"));
    cpSync(join(repo, "src"), join(root, "src"), { recursive: true });
    symlinkSync(join(repo, "node_modules"), join(root, "node_modules"), "junction");
    if (packageJson) writeFileSync(join(root, "package.json"), JSON.stringify(packageJson));
    // The directory it runs in has a package.json of its own.
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "somebody", version: "1.2.3" }));
    return run([join(root, "src", "index.ts"), "--version"], userEnv(join(dir, "cache")), dir);
  };
  test("is the package's, whatever directory it runs in", async () => {
    expect(await versionIn({ name: "winrpc", version: "7.8.9" })).toEqual({ stdout: "7.8.9\n", stderr: "", code: 0 });
  });
  test("is unknown without the package's package.json", async () => {
    expect(await versionIn(null)).toEqual({ stdout: "unknown\n", stderr: "", code: 0 });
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
