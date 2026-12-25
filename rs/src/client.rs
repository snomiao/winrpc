//! The client side of src/index.ts: `resolveClient`, `postJson` (`winrpc
//! lock` and `lock acquire|renew|release`) and `ahkRepl`.
//!
//! `lock show` only reads: whatever is not certain, before its GET or after,
//! goes back to the JavaScript, which then asks again.
//!
//! The others change something, so a hand-back after the request would do it
//! twice. All that can go back is decided before (`Ready::check`, and the
//! connection of `http::connect`): a proxy, a header fetch would change, a
//! server that is not there, colours that are not known, standard output or
//! error without room for a short answer. Then the request is sent, and this
//! client is the one that reports, in the TypeScript's words for
//!
//! - every answer `lock show` reads for certain;
//! - a connection closed without an answer, and five minutes without one.
//!
//! What a server of winrpc never answers (a redirect, a compressed or broken
//! body, a reply that is hardly HTTP) has no words the two could share: bun
//! follows, unpacks or throws, and its report of an error is a code frame of
//! this package's source. There this client says what it got, that the
//! request may have been carried out, and that WINRPC_NO_NATIVE=1 leaves it
//! to the JavaScript, and exits with 1 (`unread`).
//!
//! `ahk-repl` runs here when neither standard input nor standard output is a
//! terminal (there it is a prompt with line editing, the JavaScript's). As in the TypeScript every
//! line is sent as soon as it is read, without waiting for the answer to the
//! one before, and the answers are printed as they arrive. bun has at most
//! 256 requests under way at a time, and so has this.

use std::io::{IsTerminal, Read, Write as _};
use std::net::TcpStream;
use std::sync::mpsc::{sync_channel, SyncSender};

use crate::args::{Action, AhkRepl, Lock};
use crate::http::{self, Broken, Response};
use crate::js;
use crate::json::{self, Fail, Json};
use crate::machine::Machine;
use crate::peer;
use crate::redact;
use crate::room::{self, Kind, Stream, Write};
use crate::url::{self, Url};
use crate::{js_fallback, Answer, HandBack};

/// What the TypeScript prints, as it prints it: `console.log` and
/// `console.error` through the redaction of src/redact.ts, and
/// `process.stderr.write` as it is.
pub struct Out<'a> {
    machine: &'a Machine,
    secrets: Vec<String>,
    answer: Answer,
}

impl<'a> Out<'a> {
    pub fn new(machine: &'a Machine) -> Result<Out<'a>, HandBack> {
        Ok(Out { machine, secrets: redact::known(&machine.env)?, answer: Answer::default() })
    }

    fn push(&mut self, stream: Stream, kind: Kind, bytes: Vec<u8>) {
        self.answer.writes.push(Write { stream, kind, bytes });
    }

    /// `console.log(text)`
    pub fn log(&mut self, text: &str) {
        let line = format!("{}\n", redact::redact(text, &self.secrets));
        self.push(Stream::Out, Kind::Console, line.into_bytes());
    }

    /// `console.error(text)`, in the colour bun gives it.
    pub fn error(&mut self, text: &str) -> Result<(), HandBack> {
        let text = redact::redact(text, &self.secrets);
        let line = if self.machine.red()? { format!("\x1b[0m\x1b[31m{text}\x1b[0m\n") } else { format!("{text}\n") };
        self.push(Stream::Err, Kind::Console, line.into_bytes());
        Ok(())
    }

    /// `console.error()`: bun writes the line end of a call without arguments
    /// to standard output, and without colour.
    pub fn error_nothing(&mut self) {
        self.push(Stream::Out, Kind::Console, b"\n".to_vec());
    }

    /// `process.stderr.write(text)`, which the TypeScript follows with
    /// `process.exit`.
    fn write_stderr(&mut self, text: &str) {
        self.push(Stream::Err, Kind::Raw, text.as_bytes().to_vec());
    }

    pub fn exit(mut self, code: i32) -> Answer {
        self.answer.code = code;
        self.answer
    }

    /// `console.error(text); process.exit(code)`
    fn fail(mut self, text: &str, code: i32) -> Result<Answer, HandBack> {
        self.error(text)?;
        Ok(self.exit(code))
    }
}

struct Client {
    url: Url,
    headers: Vec<(&'static str, String)>,
    /// This client's version, as rs/src/peer.rs gives it.
    own: Option<String>,
}

/// `resolveClient(target, lease)`: the client, or the answer of a refusal.
fn resolve<'a>(target: Option<&str>, lease: Option<&str>, out: Out<'a>) -> Result<Result<(Client, Out<'a>), Answer>, HandBack> {
    let env = &out.machine.env;
    let raw = match target {
        Some(target) => Some(target.to_string()),
        None => env.get("WINRPC_URL"),
    };
    let Some(raw) = raw.filter(|raw| !raw.is_empty()) else {
        return out.fail("error: provide <url> / --url or set WINRPC_URL", 2).map(Err);
    };
    let url = match url::parse(&raw) {
        Ok(url) => url,
        Err(url::Parsed::Invalid) => return out.fail(&format!("error: invalid URL: {}", redact::redact_url(&raw)), 2).map(Err),
        Err(url::Parsed::Unsure) => return Err(HandBack),
    };
    let token = if url.username.is_empty() { env.truthy("WINRPC_TOKEN") } else { Some(url.username.clone()) };
    let mut headers = Vec::new();
    if let Some(token) = token {
        headers.push(("authorization", format!("Bearer {token}")));
    }
    let lease = match lease {
        Some(lease) => Some(lease.to_string()),
        None => env.truthy("WINRPC_LEASE"),
    };
    if let Some(lease) = lease.filter(|lease| !lease.is_empty()) {
        headers.push(("x-winrpc-lease", lease));
    }
    let own = peer::own_version(&js_fallback::package_root().ok_or(HandBack)?)?;
    headers.extend(peer::client_headers(own.as_deref()));
    Ok(Ok((Client { url, headers, own }, out)))
}

pub fn lock(args: &Lock, machine: &Machine) -> Result<Answer, HandBack> {
    let out = Out::new(machine)?;
    let (client, out) = match resolve(args.url.as_deref(), None, out)? {
        Ok(resolved) => resolved,
        Err(answer) => return Ok(answer),
    };
    // `Number(seconds) * 1000`, left out where it is undefined.
    let milliseconds = |name: &str, seconds: Option<f64>| seconds.map(|seconds| (name.to_string(), json::finite(seconds * 1000.0)));
    let string = |name: &str, value: &str| (name.to_string(), json::stringify_str(value));
    match args.action {
        Action::Show => ask(&client, "/lock", None, out),
        Action::Acquire => {
            let Some(owner) = args.owner.as_deref().filter(|owner| !owner.is_empty()) else {
                return out.fail("error: lock acquire needs --owner", 2);
            };
            let mut members = vec![string("owner", owner)];
            members.extend(args.label.as_deref().map(|label| string("label", label)));
            members.extend(milliseconds("ttl_ms", args.ttl));
            members.extend(milliseconds("wait_ms", args.wait));
            ask(&client, "/lock/acquire", Some(object(&members)), out)
        }
        Action::Renew | Action::Release => {
            let lease = args.lease.clone().or_else(|| machine.env.get("WINRPC_LEASE"));
            let Some(lease) = lease.filter(|lease| !lease.is_empty()) else {
                return out.fail(&format!("error: lock {} needs the lease id (argument or $WINRPC_LEASE)", args.action.name()), 2);
            };
            let mut members = vec![string("lease", &lease)];
            if args.action == Action::Renew {
                members.extend(milliseconds("ttl_ms", args.ttl));
            }
            ask(&client, &format!("/lock/{}", args.action.name()), Some(object(&members)), out)
        }
    }
}

/// `JSON.stringify` of an object whose values are JSON already.
fn object(members: &[(String, String)]) -> String {
    let members: Vec<String> = members.iter().map(|(name, value)| format!("{}:{value}", json::stringify_str(name))).collect();
    format!("{{{}}}", members.join(","))
}

/// A header value bun's `fetch` sends as it is: printable ASCII, no space at
/// either end (`fetch` would trim it), nothing it would refuse.
fn plain_header(value: &str) -> bool {
    value.bytes().all(|b| (0x20..0x7f).contains(&b)) && !value.starts_with(' ') && !value.ends_with(' ')
}

/// `c.base`: the URL without user and password, and without a last `/`.
fn base(url: &Url) -> String {
    let shown = url.without_credentials();
    shown.strip_suffix('/').map(str::to_string).unwrap_or(shown)
}

/// `${base}${path}` without scheme and host.
fn target(client: &Client, path: &str) -> String {
    format!("{}{path}", client.url.path.strip_suffix('/').unwrap_or(&client.url.path))
}

/// What a request that must not be made twice needs to be known beforehand:
/// everything after it that would hand back.
fn check(client: &Client, machine: &Machine) -> Result<(), HandBack> {
    if machine.proxy_set() || !client.headers.iter().all(|(_, value)| plain_header(value)) {
        return Err(HandBack);
    }
    Ok(())
}

/// The room for a short answer on both streams: more than a winrpc server
/// answers a lock request with. Of a longer one bun may lose the end where
/// nobody reads in time (rs/src/room.rs); this client writes all of it.
fn room_for_a_short_answer() -> Result<(), HandBack> {
    let short = |stream| Write { stream, kind: Kind::Console, bytes: vec![b' '; 4096] };
    room::certain(&[short(Stream::Out), short(Stream::Err)]).then_some(()).ok_or(HandBack)
}

/// `postJson(c, path, body)`
fn ask(client: &Client, path: &str, body: Option<String>, mut out: Out<'_>) -> Result<Answer, HandBack> {
    check(client, out.machine)?;
    // Whatever the answer: a failure goes through console.error.
    let changes = body.is_some();
    let mut headers = client.headers.clone();
    if changes {
        out.machine.red()?;
        room_for_a_short_answer()?;
        headers.push(("content-type", "application/json".into()));
    }
    let mut stream = http::connect(&client.url)?;
    if changes {
        out.answer.sent = true;
        js_fallback::commit();
    }
    let response = match http::ask(&mut stream, &client.url, &target(client, path), &headers, body.as_deref()) {
        Ok(response) => response,
        Err(broken) => {
            // `e?.code` of what fetch throws.
            let code = match broken {
                Broken::Closed => "ECONNRESET",
                Broken::TimedOut => "23",
                Broken::CutShort | Broken::Odd(_) if !changes => return Err(HandBack),
                Broken::CutShort => return unread(out, path, "an answer that breaks off", None),
                Broken::Odd(what) => return unread(out, path, what, None),
            };
            return out.fail(&format!("error: cannot reach winrpc at {} ({path}): {code}", base(&client.url)), 1);
        }
    };
    // `notePeer(c, res)`, before anything else is printed.
    if let Some(notice) = notice(client, &response) {
        out.error(&notice)?;
    }
    let bytes = match response.body {
        Ok(bytes) => bytes,
        Err(_) if !changes => return Err(HandBack),
        Err(Broken::Odd(what)) => return unread(out, path, what, None),
        Err(_) => return unread(out, path, "an answer that breaks off", None),
    };
    let text = decode(&bytes);
    // `let data = {}; try { data = JSON.parse(txt) } catch {}`
    let data = match json::parse_js(&text) {
        Ok(value) => value,
        Err(Fail::Invalid) => Json::Obj(Vec::new()),
        Err(Fail::Unsure) if !changes => return Err(HandBack),
        Err(Fail::Unsure) => return unread(out, path, "an answer beyond its JSON reader", Some(&text)),
    };
    if response.status == 423 {
        return match lease_held(&data) {
            Ok(line) => {
                out.write_stderr(&line);
                Ok(out.exit(EXIT_LEASE_HELD))
            }
            Err(_) if !changes => Err(HandBack),
            Err(_) => unread(out, path, "a 423 with values that are no text", Some(&text)),
        };
    }
    if !(200..300).contains(&response.status) {
        out.error(&format!("HTTP {} {} on {path}", response.status, response.reason))?;
        out.error(&text)?;
        return Ok(out.exit(1));
    }
    match json::stringify_js(&data) {
        Ok(shown) => out.log(&shown),
        Err(_) if !changes => return Err(HandBack),
        Err(_) => return unread(out, path, "an answer beyond its JSON reader", Some(&text)),
    }
    Ok(out.exit(0))
}

/// `res.text()`: UTF-8, without a byte order mark in front.
fn decode(bytes: &[u8]) -> String {
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    String::from_utf8_lossy(bytes).into_owned()
}

fn notice(client: &Client, response: &Response) -> Option<String> {
    peer::notice(&base(&client.url), &peer::peer_of(&response.headers), client.own.as_deref())
}

/// After a request that may have changed something: an answer this client
/// does not read as the JavaScript does (see the module's comment).
fn unread(mut out: Out<'_>, path: &str, what: &str, text: Option<&str>) -> Result<Answer, HandBack> {
    out.error(&format!(
        "error: winrpc sent the request ({path}) and got something its native client does not read: {what}. The server may have carried it out: `winrpc lock` shows the lock. WINRPC_NO_NATIVE=1 leaves requests to the JavaScript client."
    ))?;
    if let Some(text) = text {
        out.error(text)?;
    }
    Ok(out.exit(1))
}

const EXIT_LEASE_HELD: i32 = 75;

/// `printLeaseHeld(data)`
fn lease_held(data: &Json) -> Result<String, Fail> {
    let or_question = |value: Option<&Json>| match value {
        None | Some(Json::Null) => Ok("?".to_string()),
        Some(value) => value.to_js_string(),
    };
    let holder = or_question(data.get("holder"))?;
    let label = match data.get("label") {
        Some(label) if label.truthy()? => format!(" ({})", label.to_js_string()?),
        _ => String::new(),
    };
    let expires = or_question(data.get("expires_at"))?;
    Ok(format!("ui lease held by {holder}{label} until {expires}; retry after it, or pass --lease\n"))
}

// ─────────────────────────────── ahk-repl ───────────────────────────────

/// bun's fetch has this many requests under way at a time, and queues more.
const MAX_REQUESTS: usize = 256;

/// One answer, as the main thread prints it.
#[derive(Debug, Default, PartialEq)]
struct Said {
    /// `notePeer`, printed for the first answer that has one.
    notice: Option<String>,
    stdout: Option<String>,
    stderr: Option<String>,
    exit: Option<i32>,
}

pub fn ahk_repl(args: &AhkRepl, machine: &Machine) -> Result<Answer, HandBack> {
    let out = Out::new(machine)?;
    let (client, mut out) = match resolve(args.url.as_deref(), args.lease.as_deref(), out)? {
        Ok(resolved) => resolved,
        Err(answer) => return Ok(answer),
    };
    // Without a terminal as standard input `terminal:` is undefined, and
    // readline takes a terminal as standard output for one: it echoes.
    if std::io::stdin().is_terminal() || machine.stdout_tty {
        return Err(HandBack);
    }
    check(&client, machine)?;
    machine.red()?;
    room_for_a_short_answer()?;
    // Whether the server is there, before a line is taken from standard input.
    let again = http::again(&http::connect(&client.url)?);
    out.answer.sent = true;
    js_fallback::commit();

    let (sender, answers) = sync_channel::<Said>(MAX_REQUESTS);
    let client = std::sync::Arc::new(client);
    // Waits on standard input, so an answer that ends the program does not
    // wait for the next line.
    std::thread::spawn(move || {
        let slots = std::sync::Arc::new((std::sync::Mutex::new(0_usize), std::sync::Condvar::new()));
        let mut headers = client.headers.clone();
        headers.push(("content-type", "text/plain".into()));
        lines(&mut std::io::stdin().lock(), &mut |script| {
            let (count, freed) = &*slots;
            let mut under_way = count.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            while *under_way >= MAX_REQUESTS {
                under_way = freed.wait(under_way).unwrap_or_else(|poisoned| poisoned.into_inner());
            }
            *under_way += 1;
            drop(under_way);
            // Sent from here, so the lines reach the server in their order.
            let sent = again().map(|mut stream| {
                http::send(&mut stream, &client.url, &target(&client, "/ahk-eval"), &headers, Some(script));
                stream
            });
            let (client, sender, slots) = (client.clone(), sender.clone(), slots.clone());
            let wait = move || {
                reply(&client, sent, &sender);
                *slots.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) -= 1;
                slots.1.notify_one();
            };
            std::thread::spawn(wait);
        });
    });

    // Until standard input has ended and every answer is in.
    let mut noted = false;
    for said in answers {
        if let Some(notice) = said.notice.filter(|_| !noted) {
            noted = true;
            out.error(&notice)?;
            for write in out.answer.writes.drain(..) {
                print(Stream::Err, &write.bytes);
            }
        }
        if let Some(text) = said.stdout {
            print(Stream::Out, text.as_bytes());
        }
        if let Some(text) = said.stderr {
            print(Stream::Err, text.as_bytes());
        }
        if let Some(code) = said.exit {
            return Ok(out.exit(code));
        }
    }
    Ok(out.exit(0))
}

/// A reader that has gone away is not an error.
fn print(stream: Stream, bytes: &[u8]) {
    let _ = match stream {
        Stream::Out => {
            let mut stdout = std::io::stdout().lock();
            stdout.write_all(bytes).and_then(|()| stdout.flush())
        }
        Stream::Err => std::io::stderr().lock().write_all(bytes),
    };
}

/// The lines of `input` as node's readline cuts them (\n, \r\n, \r, U+2028
/// and U+2029; the last one without an end too), each `line.trim()`, but for
/// the empty ones, which `ahk-repl` skips. Each as soon as its end is read.
fn lines(input: &mut dyn Read, take: &mut dyn FnMut(&str)) {
    let mut line: Vec<u8> = Vec::new();
    let mut end = |line: &mut Vec<u8>| {
        let text = String::from_utf8_lossy(line);
        let script = js::trim(&text);
        if !script.is_empty() {
            take(script);
        }
        line.clear();
    };
    let mut buffer = [0_u8; 16384];
    loop {
        let n = match input.read(&mut buffer) {
            Ok(n) => n,
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => 0,
        };
        if n == 0 {
            return end(&mut line);
        }
        for &byte in &buffer[..n] {
            line.push(byte);
            if byte == b'\n' || byte == b'\r' {
                line.pop();
                end(&mut line);
            } else if line.ends_with("\u{2028}".as_bytes()) || line.ends_with("\u{2029}".as_bytes()) {
                line.truncate(line.len() - 3);
                end(&mut line);
            }
        }
    }
}

/// Reads the answer to one line and says it.
fn reply(client: &Client, sent: std::io::Result<TcpStream>, sender: &SyncSender<Said>) {
    let said = match sent {
        // bun 1.4.5 and 1.5.0; 1.4.0 has the second sentence alone.
        Err(err) if err.kind() == std::io::ErrorKind::ConnectionRefused => failed("ECONNREFUSED: Unable to connect. Is the computer able to access the url?"),
        Err(err) => failed(&format!("cannot connect: {err}")),
        Ok(mut stream) => match http::receive(&mut stream) {
            Ok(response) => {
                let notice = notice(client, &response);
                Said { notice, ..said(&response) }
            }
            // Likewise: 1.4.0 has no `ECONNRESET: ` in front.
            Err(Broken::Closed) => failed("ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()"),
            Err(Broken::TimedOut) => failed("The operation timed out."),
            Err(Broken::CutShort) => failed_to_read("an answer that breaks off", None),
            Err(Broken::Odd(what)) => failed_to_read(what, None),
        },
    };
    let _ = sender.send(said);
}

/// ``process.stderr.write(`[request failed] ${message}\n`)``
fn failed(message: &str) -> Said {
    Said { stderr: Some(format!("[request failed] {message}\n")), ..Said::default() }
}

/// See `unread`: an answer the two clients could not read alike.
fn failed_to_read(what: &str, text: Option<&str>) -> Said {
    let mut said = failed(&format!("winrpc's native client does not read this: {what}. The line may have run. WINRPC_NO_NATIVE=1 leaves ahk-repl to the JavaScript client."));
    if let (Some(stderr), Some(text)) = (&mut said.stderr, text) {
        stderr.push_str(text);
        stderr.push('\n');
    }
    said
}

/// What `ahkRepl` prints of an answer.
fn said(response: &Response) -> Said {
    // `await res.json().catch(async () => ({ stderr: await res.text() }))`:
    // the body has been read by then, and `text()` throws.
    const USED: &str = "Body already used";
    let bytes = match &response.body {
        Ok(bytes) => bytes,
        Err(Broken::Odd(what)) => return failed_to_read(what, None),
        Err(_) => return failed(USED),
    };
    let text = decode(bytes);
    let data = match json::parse_to_write(&text) {
        Ok(data) => data,
        // Answers without a body by their status: `json()` throws, and
        // `text()` is empty. (bun 1.4.5 and 1.5.0; in 1.4.0 `json()` is null
        // here as well. A winrpc server gives no such answer.)
        _ if matches!(response.status, 204 | 205) => return Said::default(),
        // A body that is there and empty is null to bun.
        Err(Fail::Invalid) if bytes.is_empty() => Json::Null,
        Err(Fail::Invalid) => return failed(USED),
        Err(Fail::Unsure) => return failed_to_read("an answer beyond its JSON reader", Some(&text)),
    };
    if response.status == 423 {
        return match lease_held(&data) {
            Ok(line) => Said { stderr: Some(line), exit: Some(EXIT_LEASE_HELD), ..Said::default() },
            Err(_) => failed_to_read("a 423 with values that are no text", Some(&text)),
        };
    }
    if data == Json::Null {
        return failed("null is not an object (evaluating 'data.stdout')");
    }
    let mut said = Said::default();
    let mut stderr = String::new();
    for name in ["stdout", "stderr"] {
        let line = match data.get(name) {
            Some(Json::Str(text)) if !text.is_empty() => format!("{text}{}", if text.ends_with('\n') { "" } else { "\n" }),
            Some(value) if value.get("endsWith").is_some() => return Said { stdout: said.stdout, ..failed_to_read("an output that is an object", Some(&text)) },
            Some(value) if value.truthy().unwrap_or(true) => {
                let at = format!("data.{name}.endsWith");
                stderr.push_str(&format!("[request failed] {at} is not a function. (In '{at}(`\n`)', '{at}' is undefined)\n"));
                said.stderr = Some(stderr);
                return said;
            }
            _ => continue,
        };
        match name {
            "stdout" => said.stdout = Some(line),
            _ => stderr.push_str(&line),
        }
    }
    if data.get("ok") == Some(&Json::Bool(false)) && stderr.is_empty() {
        let code = match data.get("exitCode") {
            None | Some(Json::Null) => Ok("?".to_string()),
            Some(code) => code.to_js_string(),
        };
        match code {
            Ok(code) => stderr.push_str(&format!("[exit {code}]\n")),
            Err(_) => return Said { stdout: said.stdout, ..failed_to_read("an exit code that is no text", Some(&text)) },
        }
    }
    said.stderr = Some(stderr).filter(|text| !text.is_empty());
    said
}

#[cfg(test)]
mod tests {
    use super::*;

    fn held(text: &str) -> Result<String, Fail> {
        lease_held(&json::parse_js(text).unwrap_or(Json::Obj(Vec::new())))
    }

    #[test]
    fn the_base_url() {
        for (raw, shown) in [("http://tok@127.0.0.1:12371/", "http://127.0.0.1:12371"), ("HTTP://LOCALHOST:80/a/b/", "http://localhost/a/b"), ("http://h/x", "http://h/x")] {
            assert_eq!(base(&url::parse(raw).unwrap()), shown, "{raw}");
        }
    }

    #[test]
    fn the_lease_held_line() {
        let tail = "; retry after it, or pass --lease\n";
        assert_eq!(held(r#"{"holder":"flow-a","label":"x","expires_at":"2026-01-01T00:00:00.000Z"}"#), Ok(format!("ui lease held by flow-a (x) until 2026-01-01T00:00:00.000Z{tail}")));
        assert_eq!(held("{}"), Ok(format!("ui lease held by ? until ?{tail}")));
        assert_eq!(held("not json"), Ok(format!("ui lease held by ? until ?{tail}")));
        assert_eq!(held("[1]"), Ok(format!("ui lease held by ? until ?{tail}")));
        assert_eq!(held(r#"{"holder":null,"label":"","expires_at":0}"#), Ok(format!("ui lease held by ? until 0{tail}")));
        assert_eq!(held(r#"{"holder":{},"label":[],"expires_at":[1,[2]]}"#), Ok(format!("ui lease held by [object Object] () until 1,2{tail}")));
        assert_eq!(held(r#"{"holder":{"toString":"x"}}"#), Err(Fail::Unsure));
    }

    #[test]
    fn the_lines_of_a_pipe() {
        /// Gives a few bytes at a time.
        struct Slow<'a>(&'a [u8], usize);
        impl Read for Slow<'_> {
            fn read(&mut self, into: &mut [u8]) -> std::io::Result<usize> {
                let n = self.1.min(self.0.len()).min(into.len());
                into[..n].copy_from_slice(&self.0[..n]);
                self.0 = &self.0[n..];
                Ok(n)
            }
        }
        let input = "\u{feff} a b \r\n\n\t\nc\rd\u{2028}é\u{2029}\u{a0}x\u{85}\n".as_bytes();
        let input = [input, b"\xffy\xe2\x80\nlast"].concat();
        for size in [1, 2, 3, 7, 1000] {
            let mut found = Vec::new();
            lines(&mut Slow(&input, size), &mut |line| found.push(line.to_string()));
            assert_eq!(found, ["a b", "c", "d", "é", "x\u{85}", "\u{fffd}y\u{fffd}", "last"], "{size}");
        }
    }

    #[test]
    fn what_an_answer_says() {
        let of = |status: u16, body: &str| said(&Response { status, reason: "x".into(), headers: Vec::new(), body: Ok(body.as_bytes().to_vec()) });
        let says = |stdout: Option<&str>, stderr: Option<&str>| Said { stdout: stdout.map(String::from), stderr: stderr.map(String::from), ..Said::default() };
        assert_eq!(of(200, r#"{"ok":true,"stdout":"a","stderr":"b\n"}"#), says(Some("a\n"), Some("b\n")));
        assert_eq!(of(200, r#"{"ok":false,"stdout":"","exitCode":2}"#), says(None, Some("[exit 2]\n")));
        assert_eq!(of(200, r#"{"ok":false,"stdout":"\ud800"}"#), says(Some("\u{fffd}\n"), Some("[exit ?]\n")));
        assert_eq!(of(500, "oops"), says(None, Some("[request failed] Body already used\n")));
        assert_eq!(of(200, "[1]"), says(None, None));
        assert_eq!(of(423, "{}").exit, Some(75));
    }
}
