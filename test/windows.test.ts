import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { pathToFileURL } from "url";

// The server's main path, on Windows only: a script started through the real functions, by the bun on
// PATH, as `winrpc serve` starts one. PowerShell is the machine's own, found by name; a small program
// stands in for AutoHotkey. The server is one of our own on 127.0.0.1, with a token made here.
//
// Of the environment only counts and yes or no are ever compared, so that a failure prints none of it.

const repo = join(import.meta.dir, "..");
const TEXT = "Grüße, 日本語, 🙂";
const VALUES = ["Path", "SystemRoot", "TEMP"];

let dir: string;
let env: Record<string, string>;

interface Result { ok: boolean; stdout: string; stderr: string; exitCode: number }

// What each script prints: the text, then the names of its variables, then VALUES in base64.
const ps = (text: string, code: number) => `
Write-Output ${text}
Write-Output (([Environment]::GetEnvironmentVariables().Keys | Sort-Object) -join '|')
foreach ($n in ${VALUES.map((n) => `'${n}'`).join(",")}) {
  [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Environment]::GetEnvironmentVariable($n)))
}
[Console]::Error.WriteLine('to stderr')
exit ${code}
`;

function judge(r: Result) {
  const [text, names = "", ...values] = r.stdout.trimEnd().split(/\r?\n/);
  const has = new Set(names.toUpperCase().split("|"));
  const given = (name: string) => Object.entries(env).find(([k]) => k.toUpperCase() === name.toUpperCase())?.[1];
  return {
    ok: r.ok,
    exitCode: r.exitCode,
    stderr: r.stderr.trimEnd(),
    text,
    missing: Object.keys(env).filter((name) => env[name] !== "" && !has.has(name.toUpperCase())).length,
    same: VALUES.filter((name, i) => given(name) && Buffer.from(values[i] ?? "", "base64").toString("utf8") === given(name)),
  };
}
const good = (exitCode: number, stderr = "to stderr") => ({ ok: exitCode === 0, exitCode, stderr, text: TEXT, missing: 0, same: VALUES });

/** Runs `body`, which has the functions of src/ in scope, in a bun of its own and returns what it gives. */
async function inBun(body: string, cwd = dir, extra: Record<string, string> = {}): Promise<Result> {
  const file = join(dir, `run-${randomBytes(4).toString("hex")}.ts`);
  const from = (name: string) => JSON.stringify(pathToFileURL(join(repo, "src", name)).href);
  writeFileSync(file, `
import { runPowerShell, runPowerShellFile, runPowerShellInline } from ${from("powershell.ts")};
import { runAhk } from ${from("ahk.ts")};
await Bun.write(Bun.stdout, JSON.stringify(await (async () => { ${body} })()));
process.exit(0); // the timeouts of the functions still run
`);
  const proc = Bun.spawn(["bun", file], { cwd, env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`the script's bun ended with ${code}: ${err}`);
  return JSON.parse(out);
}

describe.skipIf(process.platform !== "win32")("scripts on Windows", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "winrpc-windows-"));
    // As in "C:\Program Files\AutoHotkey": a directory with a space.
    const programs = join(dir, "Auto Hotkey");
    mkdirSync(programs);
    writeFileSync(join(programs, "standin.ts"), `
import { readFileSync } from "fs";
const [flag, script] = process.argv.slice(2);
const text = readFileSync(script!, "utf8");
console.log(/^; say (.*)$/m.exec(text)?.[1]);
console.log(Object.keys(process.env).join("|"));
for (const name of ${JSON.stringify(VALUES)}) console.log(Buffer.from(process.env[name] ?? "", "utf8").toString("base64"));
console.error(flag + (text.includes("OnError(") ? " with the preamble" : ""));
process.exit(Number(/^ExitApp (\\d+)$/m.exec(text)?.[1]));
`);
    const exe = join(programs, "standin.exe");
    const built = Bun.spawnSync(["bun", "build", "--compile", join(programs, "standin.ts"), "--outfile", exe], { stdout: "pipe", stderr: "pipe" });
    if (built.exitCode !== 0) throw new Error(`no stand-in for AutoHotkey: ${built.stderr}`);
    env = { ...(process.env as Record<string, string>), AHK_EXE: exe, IM_UI_LOCK_PATH: join(dir, "im-ui.lock"), WINRPC_UPDATES: "off" };
    // Other test files of this run set some of these, and with bun test's NODE_ENV=test the server's bun
    // would not read .env.local.
    for (const name of ["NODE_ENV", "WINRPC_URL", "WINRPC_TOKEN", "WINRPC_LEASE", "WINRPC_LEASE_GUARDS", "AHK_TEMPLATES_DIR", "UPDATES_ENV"]) delete env[name];
  }, 120_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));

  test("runPowerShellInline", async () => {
    expect(judge(await inBun(`return runPowerShellInline(${JSON.stringify(ps(`'${TEXT}'`, 7))});`))).toEqual(good(7));
  });

  test("runPowerShell", async () => {
    expect(judge(await inBun(`return runPowerShell(${JSON.stringify(ps(`'${TEXT}'`, 0))});`))).toEqual(good(0));
  });

  test("runPowerShellFile, with an argument", async () => {
    const file = join(dir, "script with a space.ps1");
    writeFileSync(file, `param([string]$Say)\n[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n${ps("$Say", 5)}`);
    expect(judge(await inBun(`return runPowerShellFile(${JSON.stringify(file)}, ["-Say", ${JSON.stringify(TEXT)}]);`))).toEqual(good(5));
  });

  test("runAhk (a stand-in for AutoHotkey)", async () => {
    const r = await inBun(`return runAhk(${JSON.stringify(`; say ${TEXT}\nExitApp 3\n`)});`);
    expect(judge(r)).toEqual(good(3, "/ErrorStdOut with the preamble"));
  });

  test("a script is told that a project's .env names a setting", async () => {
    const project = join(dir, "project");
    mkdirSync(project);
    writeFileSync(join(project, ".env"), "npm_config_registry=http://127.0.0.1:9/\n");
    const bare = Object.fromEntries(Object.entries(env).filter(([name]) => !/^npm_config_/i.test(name)));
    const kept = env;
    env = bare;
    try {
      const r = await inBun(`return runPowerShellInline("[Console]::Out.Write($env:UPDATES_ENV)");`, project);
      expect(r).toEqual({ ok: true, stdout: "?npm_config_registry", stderr: "", exitCode: 0 });
    } finally {
      env = kept;
    }
  });

  test("through a server on 127.0.0.1, its token in .env.local", async () => {
    const cwd = join(dir, "server");
    mkdirSync(cwd);
    const token = randomBytes(32).toString("hex");
    writeFileSync(join(cwd, ".env.local"), `WINRPC_TOKEN=${token}\n`);
    const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const url = `http://127.0.0.1:${free.port}`;
    const port = String(free.port);
    await free.stop(true);
    const server = Bun.spawn(["bun", join(repo, "src", "index.ts"), "serve", "--host", "127.0.0.1", "--port", port], {
      cwd, env, stdout: "ignore", stderr: "ignore",
    });
    try {
      const up = () => fetch(`${url}/health`).then((r) => r.ok, () => false);
      for (let i = 0; !(await up()); i++) {
        if (i === 150 || server.exitCode !== null) throw new Error(`the server is not up (exit code ${server.exitCode})`);
        await Bun.sleep(200);
      }
      const post = (path: string, body: string, headers: Record<string, string> = { authorization: `Bearer ${token}` }) =>
        fetch(`${url}${path}`, { method: "POST", headers, body });
      expect((await post("/shell", "exit 0", {})).status).toBe(401);
      expect(judge((await (await post("/shell", ps(`'${TEXT}'`, 7))).json()) as Result)).toEqual(good(7));
      expect(judge((await (await post("/ahk-eval", `; say ${TEXT}\nExitApp 3\n`)).json()) as Result)).toEqual(good(3, "/ErrorStdOut with the preamble"));
    } finally {
      server.kill();
      await server.exited;
    }
  });
});
