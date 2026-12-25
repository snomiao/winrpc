//! `winrpc ahk-repl` where the system gives it fewer sockets than it has
//! lines: every line is sent all the same, in order (rs/src/client.rs,
//! `send_lines`). Not a parity case: under a hard limit bun reports the
//! lines it has no socket for as failed. The case under a soft limit, which
//! both raise, is in rs/parity.json.
#![cfg(unix)]

use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::process::{Command, Stdio};

#[test]
fn no_line_is_left_out_under_a_hard_limit_of_open_files() {
    const LINES: usize = 400;
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    // Answers one line at a time, as a winrpc server does.
    let server = std::thread::spawn(move || {
        let mut got = Vec::new();
        while got.len() < LINES {
            let (mut stream, _) = listener.accept().unwrap();
            let (mut request, mut buffer) = (String::new(), [0_u8; 4096]);
            while !request.ends_with(';') {
                match stream.read(&mut buffer).unwrap() {
                    // The connection that only asks whether a server is there.
                    0 => break,
                    n => request.push_str(&String::from_utf8_lossy(&buffer[..n])),
                }
            }
            if request.is_empty() {
                continue;
            }
            got.push(request.rsplit("\r\n\r\n").next().unwrap().to_string());
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 14\r\n\r\n{\"stdout\":\"x\"}").unwrap();
        }
        got
    });

    let home = std::env::temp_dir().join(format!("winrpc-ahk-repl-{}", std::process::id()));
    std::fs::create_dir_all(&home).unwrap();
    let mut child = Command::new("sh")
        .args(["-c", "ulimit -n 40 && exec \"$@\"", "sh", env!("CARGO_BIN_EXE_winrpc"), "ahk-repl", &url])
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", &home)
        .env("CI", "1")
        // Would say on standard error that the JavaScript answered.
        .env("RUSTIFY_HANDBACK_TRACE", "1")
        .env("WINRPC_PACKAGE_ROOT", Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
        .current_dir(&home)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let scripts: Vec<String> = (0..LINES).map(|n| format!("Send {n};")).collect();
    let input = scripts.join("\n");
    let mut stdin = child.stdin.take().unwrap();
    let writer = std::thread::spawn(move || stdin.write_all(input.as_bytes()).unwrap());
    let output = child.wait_with_output().unwrap();
    writer.join().unwrap();
    let _ = std::fs::remove_dir_all(&home);

    assert_eq!(String::from_utf8_lossy(&output.stderr), "");
    assert_eq!(output.status.code(), Some(0));
    assert_eq!(output.stdout, b"x\n".repeat(LINES));
    assert_eq!(server.join().unwrap(), scripts);
}
