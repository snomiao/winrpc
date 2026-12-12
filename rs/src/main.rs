//! winrpc — Rust entry point.
//!
//! Installed from npm, this binary is the command users run. A command runs
//! here once it has been ported and the parity cases (rs/parity.json) show
//! it behaves like the TypeScript; everything else is handed back to the
//! JavaScript the package still ships, src/index.ts, so nothing changes for
//! users.
//!
//! Native: `lock` / `lock show` against a server at an http URL
//! (rs/src/client.rs), what every client command says before it sends
//! anything (no URL, a URL that is not one, `lock acquire` without
//! `--owner`, `lock renew|release` without a lease), and the `--help` of the
//! program and of each command (rs/src/help.rs), on the systems
//! `machine::platform_is_proven` names. Each works out its whole answer
//! first and declines (`HandBack`) before any of it shows, and so does an
//! answer bun would not get out whole for want of room in a pipe
//! (rs/src/room.rs). `serve`, `tray`, the requests that change something
//! (`lock acquire|renew|release`, `ahk-repl`) and every other command line
//! go to the JavaScript.

mod args;
mod client;
mod dotenv;
mod help;
mod http;
mod js_fallback;
mod json;
mod machine;
mod peer;
mod redact;
mod room;
// Copied from a template: `poll` (for a process that runs for days) is
// winrpc's JavaScript's job, so it is not used here.
#[allow(dead_code)]
mod update_check;
#[cfg(windows)]
mod screenshot;
mod url;
#[cfg(test)]
mod vectors;

/// The package's JavaScript entry, relative to the package root.
const JS_ENTRY: &str = "src/index.ts";

/// `WINRPC_NO_NATIVE=1` hands every command back to the JavaScript: the way
/// out for a user if a ported command misbehaves.
fn native() -> bool {
    std::env::var_os("WINRPC_NO_NATIVE").is_none()
}

/// "Not mine": the invocation has to go to the JavaScript. Only ever
/// returned before the first output and before any request that changes
/// something.
pub use js_fallback::HandBack;

/// Everything a ported command prints, worked out before any of it is:
/// the TypeScript's writes, in its order, and the exit code.
#[derive(Debug, Default)]
pub struct Answer {
    pub writes: Vec<room::Write>,
    pub code: i32,
}

/// Updates (README "Updates"): what update_check needs to know of winrpc.
fn updates_config() -> update_check::Config<'static> {
    update_check::Config {
        tool: "winrpc",
        package: "winrpc",
        current: env!("CARGO_PKG_VERSION"),
        root: js_fallback::package_root(),
        level: update_check::Level::Notify,
        interval: update_check::DAY,
    }
}

fn main() {
    #[cfg(windows)]
    if std::env::args_os().nth(1).is_some_and(|arg| arg == "__capture-worker") {
        if let Err(error) = screenshot::run() {
            eprintln!("Capture worker: {error}");
            std::process::exit(1);
        }
        return;
    }

    // Arguments that are not valid UTF-8 are for the JavaScript to deal with.
    let args: Option<Vec<String>> = std::env::args_os().skip(1).map(|arg| arg.into_string().ok()).collect();
    // A check for a newer winrpc at most once a day, in the background, and
    // its notice after a native command's output. A command handed back to
    // the JavaScript gets the notice from there. Not for `upgrade`, which
    // checks for itself, and whose install must not meet one a background
    // check would start.
    let config = updates_config();
    let updates = (!args.as_deref().is_some_and(update_check::is_upgrade)).then(|| update_check::start(&config));
    if let (Some(args), true) = (&args, native()) {
        if let Some(rest) = args::upgrade(args) {
            std::process::exit(update_check::upgrade(&config, rest));
        }
        // A panic before anything has been printed is a hand-back too: a bug
        // in a ported command must not cost the user their command.
        if let Some(answer) = js_fallback::attempt(|| answer(args)) {
            finish(answer, updates);
        }
    }
    drop(args);
    #[cfg(windows)]
    if native() && std::env::var_os("WINRPC_CAPTURE_EXE").is_none() {
        if let Ok(exe) = std::env::current_exe() {
            std::env::set_var("WINRPC_CAPTURE_EXE", exe);
        }
    }
    js_fallback::run(JS_ENTRY)
}

fn answer(args: &[String]) -> Result<Answer, HandBack> {
    if !machine::platform_is_proven() {
        return Err(HandBack);
    }
    let invocation = args::recognise(args).ok_or(HandBack)?;
    let machine = machine::Machine::read()?;
    let answer = match invocation {
        args::Invocation::Help(page) => help::answer(page, &machine),
        args::Invocation::Lock(lock) => client::lock(&lock, &machine),
        args::Invocation::AhkRepl(repl) => client::ahk_repl(&repl, &machine),
    }?;
    // bun loses what a pipe has no room for (rs/src/room.rs): where that
    // may happen, the JavaScript answers, and loses the same.
    if !room::certain(&answer.writes) {
        return Err(HandBack);
    }
    Ok(answer)
}

/// Prints and exits, with the update notice (if any) after the answer. A
/// reader that has gone away is not an error, as it is not for bun.
fn finish(answer: Answer, updates: Option<update_check::Updates>) -> ! {
    use std::io::Write as _;

    for write in &answer.writes {
        let _ = match write.stream {
            room::Stream::Out => {
                let mut stdout = std::io::stdout().lock();
                stdout.write_all(&write.bytes).and_then(|()| stdout.flush())
            }
            room::Stream::Err => {
                let mut stderr = std::io::stderr().lock();
                stderr.write_all(&write.bytes).and_then(|()| stderr.flush())
            }
        };
    }
    if let Some(updates) = updates {
        updates.finish();
    }
    std::process::exit(answer.code)
}
