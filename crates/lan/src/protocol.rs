use crate::{
    Inner,
    identity::{SERVER_NAME, decode, device_id, encode, hash},
    state::{Peer, Ticket},
    wire::{self, MAX_SNAPSHOT, VERSION},
};
use anyhow::{Context, Result, bail, ensure};
use rustls::{ClientConnection, ServerConnection, StreamOwned, pki_types::ServerName};
use serde::{Deserialize, Serialize};
use std::{
    io::Write,
    net::{SocketAddr, TcpStream},
    sync::Arc,
    time::Duration,
};

type Client = StreamOwned<ClientConnection, TcpStream>;
type Server = StreamOwned<ServerConnection, TcpStream>;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Hello {
    name: String,
    version: u8,
    workspace: String,
    port: u16,
    action: Action,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", deny_unknown_fields)]
enum Action {
    Register {
        session: String,
        secret: String,
        cert: String,
    },
    Claim {
        session: String,
        secret: String,
    },
    Exchange {
        heads: String,
    },
}

#[derive(Serialize, Deserialize, Debug)]
enum Reply {
    Registered,
    Pending,
    Accepted(String),
    NeedSnapshot,
    Merged(String),
    Equal(String),
    Ack(String),
    Rejected(String),
}

fn read_reply(s: &mut impl std::io::Read) -> Result<Reply> {
    match wire::receive(s)? {
        Reply::Rejected(reason) => bail!("{reason}"),
        other => Ok(other),
    }
}

fn configure(socket: &TcpStream) -> Result<()> {
    socket.set_read_timeout(Some(Duration::from_secs(12)))?;
    socket.set_write_timeout(Some(Duration::from_secs(12)))?;
    socket.set_nodelay(true)?;
    Ok(())
}

fn connect(inner: &Inner, endpoint: SocketAddr, cert: &str, mutual: bool) -> Result<Client> {
    let mut sock = TcpStream::connect_timeout(&endpoint, Duration::from_secs(4))
        .with_context(|| format!("cannot connect to {endpoint}"))?;
    configure(&sock)?;
    sock.write_all(if mutual { b"M" } else { b"P" })?;
    if mutual {
        sock.write_all(inner.id.as_bytes())?;
    }
    let config = inner.identity.client(cert, mutual)?;
    let mut conn = ClientConnection::new(Arc::new(config), ServerName::try_from(SERVER_NAME)?)?;
    while conn.is_handshaking() {
        conn.complete_io(&mut sock)?;
    }
    let actual = conn
        .peer_certificates()
        .and_then(|c| c.first())
        .context("missing server certificate")?;
    ensure!(
        actual.as_ref() == decode(cert)?,
        "device identity changed; pair again"
    );
    Ok(StreamOwned::new(conn, sock))
}

impl Inner {
    pub fn incoming(&self, mut socket: TcpStream) -> Result<()> {
        use std::io::Read;
        let _transport = self.track("", &socket)?;
        configure(&socket)?;
        let addr = socket.peer_addr()?;
        let mut mode = [0];
        socket.read_exact(&mut mode)?;
        let workspace = self.replica.workspace_id()?;
        let mut hint = [0u8; 43];
        let cfg = match mode[0] {
            b'P' => self.identity.server(None)?,
            b'M' => {
                socket.read_exact(&mut hint)?;
                let hint = std::str::from_utf8(&hint)?;
                // Select only one trust anchor. The cleartext hint is public and
                // has no authority until the mutual TLS handshake has verified it.
                let state = self.state.lock().unwrap();
                let cert = state
                    .eligible_cert(&workspace, hint)
                    .context("unknown device")?;
                self.identity.server(Some(cert))?
            }
            _ => bail!("unknown ListCove transport version"),
        };
        let mut conn = ServerConnection::new(Arc::new(cfg))?;
        while conn.is_handshaking() {
            conn.complete_io(&mut socket)?;
        }
        let sender = conn
            .peer_certificates()
            .and_then(|c| c.first())
            .map(|c| hash(c));
        if mode[0] == b'M' {
            ensure!(
                sender.as_deref().map(str::as_bytes) == Some(hint.as_slice()),
                "wrong client certificate"
            );
        }
        let mut stream = StreamOwned::new(conn, socket);
        let result = self.serve(&mut stream, &workspace, sender.as_deref(), addr);
        if let Err(e) = &result {
            // Detail belongs in local UI. Never send filesystem paths or task data
            // as part of a rejection to a party which has not established trust.
            let _ = wire::send(
                &mut stream,
                &Reply::Rejected(format!(
                    "request not accepted ({})",
                    if e.is::<std::io::Error>() {
                        "transport"
                    } else {
                        "pairing, version or storage"
                    }
                )),
            );
        }
        result
    }

    fn serve(
        &self,
        stream: &mut Server,
        workspace: &str,
        sender: Option<&str>,
        addr: SocketAddr,
    ) -> Result<()> {
        let hello: Hello = wire::receive(stream)?;
        ensure!(
            hello.name.len() <= 200
                && hello.version == VERSION
                && hello.workspace == workspace
                && hello.port != 0,
            "incompatible request"
        );
        let endpoint = SocketAddr::new(addr.ip(), hello.port);
        match (sender, hello.action) {
            (
                None,
                Action::Register {
                    session,
                    secret,
                    cert,
                },
            ) => {
                ensure!(
                    self.identity.cert != cert,
                    "cannot pair this device with itself"
                );
                self.state
                    .lock()
                    .unwrap()
                    .nominate(workspace, &session, &secret, cert, endpoint)?;
                wire::send(stream, &Reply::Registered)
            }
            (Some(id), Action::Claim { session, secret }) => {
                let _conn = self.track(id, &stream.sock)?;
                {
                    let mut state = self.state.lock().unwrap();
                    if !state.accepted(workspace, &session, &secret, id) {
                        let offer = state.check_offer(workspace, &session, &secret)?;
                        let c = offer
                            .candidate
                            .as_mut()
                            .filter(|c| c.id == id)
                            .context("unexpected device identity")?;
                        c.proved = true;
                        c.name = hello.name;
                        c.endpoint = endpoint;
                        drop(state);
                        return wire::send(stream, &Reply::Pending);
                    }
                }
                let (heads, bytes) =
                    self.with_trust(workspace, id, || self.committed_snapshot())?;
                wire::send(stream, &Reply::Accepted(heads.clone()))?;
                wire::write_frame(stream, &bytes, MAX_SNAPSHOT)?;
                self.finish_received(stream, id, workspace, endpoint, &heads)
            }
            (Some(id), Action::Exchange { heads }) => {
                let _conn = self.track(id, &stream.sock)?;
                let ours = self.with_trust(workspace, id, || self.committed_heads())?;
                if heads == ours {
                    wire::send(stream, &Reply::Equal(ours.clone()))?;
                    self.finish_received(stream, id, workspace, endpoint, &ours)
                } else {
                    wire::send(stream, &Reply::NeedSnapshot)?;
                    let bytes = wire::read_frame(stream, MAX_SNAPSHOT)?;
                    // A transport frame is one complete causal closure, never a bare change.
                    // A truncated frame is discarded, with the full closure requested on retry.
                    self.with_trust(workspace, id, || self.replica.merge(&bytes))?;
                    let merged = self.with_trust(workspace, id, || self.committed_heads())?;
                    if merged == heads {
                        // Sender already has exactly our committed result.
                        wire::send(stream, &Reply::Equal(merged.clone()))?;
                        return self.finish_received(stream, id, workspace, endpoint, &merged);
                    }
                    let (heads, bytes) =
                        self.with_trust(workspace, id, || self.committed_snapshot())?;
                    wire::send(stream, &Reply::Merged(heads.clone()))?;
                    wire::write_frame(stream, &bytes, MAX_SNAPSHOT)?;
                    self.finish_received(stream, id, workspace, endpoint, &heads)
                }
            }
            _ => bail!("requested operation not available to this TLS identity"),
        }
    }

    fn finish_received(
        &self,
        stream: &mut Server,
        id: &str,
        workspace: &str,
        endpoint: SocketAddr,
        sent_heads: &str,
    ) -> Result<()> {
        stream
            .sock
            .set_read_timeout(Some(Duration::from_secs(120)))?;
        let Reply::Ack(confirmed) = read_reply(stream)? else {
            bail!("expected durable acknowledgement")
        };
        ensure!(confirmed == sent_heads, "wrong acknowledgement");
        self.note_success(workspace, id, endpoint, sent_heads)?;
        wire::send(stream, &Reply::Ack(confirmed))
    }

    fn hello(&self, workspace: &str, action: Action) -> Hello {
        Hello {
            name: self.name.clone(),
            version: VERSION,
            workspace: workspace.to_owned(),
            port: self.endpoint.port(),
            action,
        }
    }

    pub fn join(
        &self,
        invitation: &str,
        endpoint: Option<SocketAddr>,
    ) -> Result<(&'static str, String)> {
        ensure!(invitation.len() <= 16384, "invalid invitation length");
        let data = invitation
            .strip_prefix("listcove:1:")
            .context("unknown invitation format")?;
        let ticket: Ticket = serde_json::from_slice(&decode(data)?)?;
        ensure!(
            ticket.version == VERSION && self.identity.cert != ticket.cert,
            "invalid invitation"
        );
        let id = device_id(&ticket.cert)?;
        let endpoint = endpoint.unwrap_or(ticket.endpoint);
        {
            // One-way authenticated TLS accepts only registration of a prospective
            // public certificate. It never exposes a snapshot or trust grant.
            let mut c = connect(self, endpoint, &ticket.cert, false)?;
            wire::send(
                &mut c,
                &self.hello(
                    &ticket.workspace,
                    Action::Register {
                        session: ticket.session.clone(),
                        secret: ticket.secret.clone(),
                        cert: self.identity.cert.clone(),
                    },
                ),
            )?;
            ensure!(
                matches!(read_reply(&mut c)?, Reply::Registered),
                "registration refused"
            );
        }
        let mut c = connect(self, endpoint, &ticket.cert, true)?;
        let _conn = self.track(&id, &c.sock)?;
        wire::send(
            &mut c,
            &self.hello(
                &ticket.workspace,
                Action::Claim {
                    session: ticket.session,
                    secret: ticket.secret,
                },
            ),
        )?;
        match read_reply(&mut c)? {
            Reply::Pending => Ok(("pending", id)),
            Reply::Accepted(heads) => {
                let bytes = wire::read_frame(&mut c, MAX_SNAPSHOT)?;
                {
                    let mut state = self.state.lock().unwrap();
                    if self.replica.workspace_id()? != ticket.workspace {
                        self.replica.join(&ticket.workspace, &bytes)?;
                    } else {
                        self.replica.merge(&bytes)?;
                    }
                    state.edit(&self.dir, |s| {
                        s.peers.retain(|_, p| p.workspace == ticket.workspace);
                        s.peers.insert(
                            id.clone(),
                            Peer {
                                last_sync: None,
                                confirmed_heads: None,
                                name: ticket.name,
                                workspace: ticket.workspace.clone(),
                                cert: ticket.cert,
                                endpoint,
                                accepted: None,
                            },
                        );
                    })?;
                }
                self.ack(&mut c, &heads)?;
                self.note_success(&ticket.workspace, &id, endpoint, &heads)?;
                Ok(("paired", id))
            }
            _ => bail!("unexpected invitation response"),
        }
    }

    fn ack(&self, c: &mut Client, heads: &str) -> Result<()> {
        wire::send(c, &Reply::Ack(heads.to_owned()))?;
        ensure!(
            matches!(read_reply(c)?,Reply::Ack(h) if h==heads),
            "peer did not acknowledge receipt"
        );
        Ok(())
    }

    pub fn exchange(&self, id: &str, endpoint_override: Option<SocketAddr>) -> Result<()> {
        let workspace = self.replica.workspace_id()?;
        let peer = self.state.lock().unwrap().trusted(&workspace, id)?.clone();
        // mDNS addresses are hints. Always keep the previously authenticated
        // endpoint available when multicast is blocked or a stale service is seen.
        let mut routes = Vec::new();
        if let Some(endpoint) = endpoint_override {
            routes.push(endpoint);
        } else {
            routes.push(peer.endpoint);
            if let Some(addrs) = self.discovered.lock().unwrap().get(id) {
                routes.extend(addrs.iter().filter(|addr| **addr != peer.endpoint).copied());
            }
        }
        let mut failure = None;
        for endpoint in routes {
            match self.exchange_at(id, &workspace, &peer, endpoint) {
                Ok(()) => return Ok(()),
                Err(e) => failure = Some(e),
            }
        }
        Err(failure.context("peer has no usable endpoints")?)
    }

    fn exchange_at(
        &self,
        id: &str,
        workspace: &str,
        peer: &Peer,
        endpoint: SocketAddr,
    ) -> Result<()> {
        let mut c = connect(self, endpoint, &peer.cert, true)?;
        let _conn = self.track(id, &c.sock)?;
        let ours = self.with_trust(workspace, id, || self.committed_heads())?;
        wire::send(
            &mut c,
            &self.hello(
                workspace,
                Action::Exchange {
                    heads: ours.clone(),
                },
            ),
        )?;
        let ack = match read_reply(&mut c)? {
            Reply::Equal(heads) if heads == ours => heads,
            Reply::NeedSnapshot => {
                let (_, bytes) = self.with_trust(workspace, id, || self.committed_snapshot())?;
                wire::write_frame(&mut c, &bytes, MAX_SNAPSHOT)?;
                c.sock.set_read_timeout(Some(Duration::from_secs(120)))?;
                match read_reply(&mut c)? {
                    Reply::Equal(heads) if heads == ours => heads,
                    Reply::Merged(heads) => {
                        let bytes = wire::read_frame(&mut c, MAX_SNAPSHOT)?;
                        self.with_trust(workspace, id, || self.replica.merge(&bytes))?;
                        heads
                    }
                    _ => bail!("remote commit not acknowledged"),
                }
            }
            _ => bail!("incompatible sync response"),
        };
        self.ack(&mut c, &ack)?;
        self.note_success(workspace, id, endpoint, &ack)
    }

    pub fn invite(&self) -> Result<(String, u64)> {
        use crate::identity::random_id;
        use crate::state::{Offer, now};
        let workspace = self.replica.workspace_id()?;
        let ticket = Ticket {
            name: self.name.clone(),
            version: VERSION,
            session: random_id()?,
            secret: random_id()?,
            workspace: workspace.clone(),
            cert: self.identity.cert.clone(),
            endpoint: self.endpoint,
            expires_at: now() + 300,
        };
        let invitation = format!("listcove:1:{}", encode(&serde_json::to_vec(&ticket)?));
        self.state.lock().unwrap().offer = Some(Offer {
            deadline: std::time::Instant::now() + Duration::from_secs(300),
            workspace,
            session: ticket.session,
            secret_hash: hash(ticket.secret.as_bytes()),
            expires: ticket.expires_at,
            candidate: None,
        });
        Ok((invitation, ticket.expires_at))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Lan, Replica};
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::TempDir;

    struct Frozen {
        commits: AtomicUsize,
    }
    impl Replica for Frozen {
        fn workspace_id(&self) -> Result<String> {
            Ok("workspace".into())
        }
        fn heads(&self) -> Result<String> {
            Ok("head".into())
        }
        fn snapshot(&self) -> Result<(String, Vec<u8>)> {
            Ok(("head".into(), vec![1]))
        }
        fn merge(&self, _: &[u8]) -> Result<()> {
            self.commits.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
        fn join(&self, _: &str, _: &[u8]) -> Result<()> {
            bail!("unexpected join")
        }
    }

    #[test]
    fn removal_cancels_already_authenticated_connection_awaiting_causal_data() -> Result<()> {
        let temp = TempDir::new()?;
        let first = Arc::new(Frozen {
            commits: AtomicUsize::new(0),
        });
        let second = Arc::new(Frozen {
            commits: AtomicUsize::new(0),
        });
        let a = Lan::start(
            &temp.path().join("a"),
            "127.0.0.1:0".parse()?,
            first.clone(),
        )?;
        let b = Lan::start(&temp.path().join("b"), "127.0.0.1:0".parse()?, second)?;
        let args = a.command("sync_invite", json!({}))?;
        b.command("sync_join", args.clone())?;
        let pending = a.command("sync_status", json!({}))?["pending"][0].clone();
        a.command("sync_confirm", pending)?;
        b.command("sync_join", args)?;
        let mut connection = connect(&b.inner, a.inner.endpoint, &a.inner.identity.cert, true)?;
        wire::send(
            &mut connection,
            &b.inner.hello(
                "workspace",
                Action::Exchange {
                    heads: "other head".into(),
                },
            ),
        )?;
        assert!(matches!(read_reply(&mut connection)?, Reply::NeedSnapshot));
        let before = first.commits.load(Ordering::SeqCst);
        a.command("sync_remove", json!({"id":b.inner.id}))?;
        let flushed = wire::write_frame(&mut connection, &[1], MAX_SNAPSHOT);
        assert!(flushed.is_err() || read_reply(&mut connection).is_err());
        assert_eq!(first.commits.load(Ordering::SeqCst), before);
        Ok(())
    }
}
