//! Newline-framed MCP stdio adapter and authenticated loopback host discovery.
use anyhow::{Context, Result, ensure};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::Sha256;
use std::{
    fs,
    io::{BufRead, BufReader, BufWriter, Read, Write},
    net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    thread,
    time::Duration,
};
use uuid::Uuid;

const MAX: usize = 2 * 1024 * 1024;
#[derive(Serialize, Deserialize)]
struct Endpoint {
    port: u16,
    proof_key: String,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum HostReply {
    Value(Value),
    Error(String),
}
fn proof(key: &str, nonce: &str) -> String {
    let mut h = Hmac::<Sha256>::new_from_slice(key.as_bytes()).expect("HMAC key");
    h.update(nonce.as_bytes());
    format!("{:x}", h.finalize().into_bytes())
}
fn line(r: &mut impl BufRead) -> Result<Option<Value>> {
    let mut bytes = Vec::new();
    let n = r.take((MAX + 1) as u64).read_until(b'\n', &mut bytes)?;
    if n == 0 {
        return Ok(None);
    }
    ensure!(
        n <= MAX && bytes.last() == Some(&b'\n'),
        "frame too large or incomplete"
    );
    Ok(Some(serde_json::from_slice(&bytes)?))
}
fn send(w: &mut impl Write, data: &impl Serialize) -> Result<()> {
    let mut w = BufWriter::new(w);
    serde_json::to_writer(&mut w, data)?;
    w.write_all(b"\n")?;
    w.flush()?;
    Ok(())
}
fn configure(stream: &TcpStream) -> Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(15)))?;
    stream.set_write_timeout(Some(Duration::from_secs(15)))?;
    Ok(())
}
pub type Handler = dyn Fn(&str, &str, &Value) -> Result<Value> + Send + Sync + 'static;

pub struct LocalServer {
    stop: Arc<AtomicBool>,
    address: std::net::SocketAddr,
    thread: Option<thread::JoinHandle<()>>,
}
impl Drop for LocalServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = TcpStream::connect_timeout(&self.address, Duration::from_secs(1));
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}
pub fn listen(dir: &Path, handler: Arc<Handler>) -> Result<LocalServer> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    let endpoint = Endpoint {
        port: listener.local_addr()?.port(),
        proof_key: Uuid::new_v4().to_string(),
    };
    let mut out = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer(&mut out, &endpoint)?;
    out.persist(dir.join("mcp-endpoint.json"))?;
    let active = Arc::new(AtomicUsize::new(0));
    let address = listener.local_addr()?;
    let stop = Arc::new(AtomicBool::new(false));
    let stopping = stop.clone();
    let worker = thread::spawn(move || {
        thread::scope(|scope| {
            for incoming in listener.incoming() {
                if stopping.load(Ordering::Acquire) {
                    break;
                }
                let Ok(mut conn) = incoming else { continue };
                if active.load(Ordering::Relaxed) >= 12 {
                    continue;
                }
                let key = endpoint.proof_key.clone();
                let handle = handler.clone();
                let counter = active.clone();
                counter.fetch_add(1, Ordering::Relaxed);
                scope.spawn(move || {
                    let mut serve = || -> Result<()> {
                        configure(&conn)?;
                        let mut r = BufReader::new(conn.try_clone()?);
                        let hello = line(&mut r)?.context("empty hello")?;
                        let nonce = hello["nonce"]
                            .as_str()
                            .filter(|s| s.len() == 36)
                            .context("invalid nonce")?;
                        send(&mut conn, &json!({"proof":proof(&key,nonce)}))?;
                        let req = line(&mut r)?.context("empty request")?;
                        let reply = handle(
                            req["token"].as_str().unwrap_or(""),
                            req["method"].as_str().unwrap_or(""),
                            &req["params"],
                        );
                        let payload = match reply {
                            Ok(v) => HostReply::Value(v),
                            Err(_) => {
                                HostReply::Error("Host rejected the request or credential".into())
                            }
                        };
                        send(&mut conn, &payload)
                    };
                    let _ = serve();
                    counter.fetch_sub(1, Ordering::Relaxed);
                });
            }
        })
    });
    Ok(LocalServer {
        stop,
        address,
        thread: Some(worker),
    })
}
pub fn request(dir: &Path, token: &str, method: &str, params: &Value) -> Result<Value> {
    let endpoint: Endpoint = serde_json::from_reader(
        fs::File::open(dir.join("mcp-endpoint.json"))
            .context("start the ListCove desktop application")?,
    )?;
    let addr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, endpoint.port).into();
    let mut conn = TcpStream::connect_timeout(&addr, Duration::from_secs(3))?;
    configure(&conn)?;
    let mut r = BufReader::new(conn.try_clone()?);
    let nonce = Uuid::new_v4().to_string();
    send(&mut conn, &json!({"nonce":nonce}))?;
    let hello = line(&mut r)?.context("host disconnected")?;
    ensure!(
        hello["proof"] == proof(&endpoint.proof_key, &nonce),
        "invalid local host"
    );
    send(
        &mut conn,
        &json!({"token":token,"method":method,"params":params}),
    )?;
    read_reply(r)
}
fn read_reply(mut reader: impl BufRead) -> Result<Value> {
    // The authenticated host sends one compact JSON object followed by a newline.
    // Persisted data and its MCP text encoding can exceed the input frame limit.
    let mut json = serde_json::Deserializer::from_reader(&mut reader);
    let reply = HostReply::deserialize(&mut json).context("invalid or incomplete host response")?;
    let mut end = [0u8];
    reader
        .read_exact(&mut end)
        .context("incomplete host response")?;
    ensure!(&end == b"\n", "invalid host response terminator");
    match reply {
        HostReply::Value(value) => Ok(value),
        HostReply::Error(_) => anyhow::bail!("Host rejected the request or credential"),
    }
}
pub fn stdio(dir: &Path) -> Result<()> {
    let mut input = std::io::stdin().lock();
    let mut output = std::io::stdout().lock();
    let token =
        std::env::var("LISTCOVE_TOKEN").context("configure LISTCOVE_TOKEN from AI Access")?;
    let mut initialized = false;
    while let Some(msg) = line(&mut input)? {
        let Some(id) = msg.get("id") else { continue };
        let method = msg["method"].as_str().unwrap_or("");
        let params = &msg["params"];
        let result = match method {
            "initialize" if msg["jsonrpc"] == "2.0" => {
                initialized = true;
                Ok(
                    json!({"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"ListCove","version":env!("CARGO_PKG_VERSION")}}),
                )
            }
            "ping" => Ok(json!({})),
            "tools/list" | "tools/call" if initialized => request(dir, &token, method, params),
            _ => {
                send(
                    &mut output,
                    &json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method unavailable"}}),
                )?;
                continue;
            }
        };
        let mut response = json!({"jsonrpc":"2.0","id":id});
        match result {
            Ok(value) => response["result"] = value,
            Err(err) => response["error"] = json!({"code":-32000,"message":err.to_string()}),
        }
        send(&mut output, &response)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::access;
    use listcove_core::Workspace;
    use std::sync::{Mutex, mpsc};

    #[test]
    fn host_reply_requires_a_complete_success_frame() -> Result<()> {
        let valid = b"{\"value\":{\"ok\":true}}\n";
        assert_eq!(read_reply(&valid[..])?, json!({"ok":true}));
        for length in 0..valid.len() {
            assert!(read_reply(&valid[..length]).is_err());
        }
        for invalid in [
            r#"{"error":"rejected"}"#,
            r#"{"unexpected":true}"#,
            r#"{"value":1,"error":"rejected"}"#,
            r#"{"value":1}garbage"#,
        ] {
            let frame = format!("{invalid}\n");
            assert!(read_reply(frame.as_bytes()).is_err());
        }
        Ok(())
    }

    #[test]
    fn disconnected_stdio_adapter_retries_after_disk_commit() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut ws = Workspace::open(root.path())?;
        access::init(ws.connection())?;
        let client = access::settings(&mut ws, "ai_create", json!({"name":"Loss test"}))?;
        access::settings(
            &mut ws,
            "ai_grant",
            json!({"id":client["id"],"tools":["create_tasks"],"list_ids":["inbox"]}),
        )?;
        let token = client["token"].as_str().unwrap();
        let (committed, observed) = mpsc::channel();
        let ws = Mutex::new(ws);
        let _listener = listen(
            root.path(),
            Arc::new(move |token, method, args| {
                let result = access::mcp(&mut ws.lock().unwrap(), token, method, args)?;
                let _ = committed.send(result.clone());
                Ok(result)
            }),
        )?;
        let params = json!({"name":"create_tasks","arguments":{"tasks":[{"title":"Persistent","list_id":"inbox"}],"idempotency_key":"dropped"}});
        let ep: Endpoint =
            serde_json::from_reader(fs::File::open(root.path().join("mcp-endpoint.json"))?)?;
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, ep.port))?;
        configure(&stream)?;
        let mut r = BufReader::new(stream.try_clone()?);
        let nonce = Uuid::new_v4().to_string();
        send(&mut stream, &json!({"nonce":nonce}))?;
        assert_eq!(
            line(&mut r)?.unwrap()["proof"],
            proof(&ep.proof_key, &nonce)
        );
        send(
            &mut stream,
            &json!({"token":token,"method":"tools/call","params":params}),
        )?;
        // Close the adapter without reading the tool result.
        drop(r);
        drop(stream);
        let original = observed.recv_timeout(Duration::from_secs(5))?;
        let replay = request(root.path(), token, "tools/call", &params)?;
        assert_eq!(replay["isError"], false, "{replay}");
        assert_eq!(
            replay["structuredContent"]["object_ids"],
            original["structuredContent"]["object_ids"]
        );
        let query = request(
            root.path(),
            token,
            "tools/call",
            &json!({"name":"search_tasks","arguments":{}}),
        )?;
        assert_eq!(query["structuredContent"]["total"], 1);
        Ok(())
    }
}
