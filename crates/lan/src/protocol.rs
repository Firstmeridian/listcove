use crate::{
    Inner,
    identity::{SERVER_NAME, decode, device_id, encode, hash},
    state::{Peer, Ticket},
    wire::{self, SnapshotFormat, VERSION},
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
    fn discovered_routes(&self, id: &str, tried: SocketAddr) -> Vec<SocketAddr> {
        let table = self.discovered.lock().unwrap();
        let mut routes = Vec::new();
        if let Some(hints) = table.get(id) {
            for &hint in hints {
                if hint != tried && !routes.contains(&hint) {
                    routes.push(hint);
                    if routes.len() == crate::discovery::MAX_ADDRESSES_PER_DEVICE {
                        break;
                    }
                }
            }
        }
        routes
    }

    fn connect_peer(
        &self,
        id: &str,
        cert: &str,
        primary: SocketAddr,
        manual: Option<SocketAddr>,
        mutual: bool,
    ) -> Result<(SocketAddr, Client)> {
        let first = manual.unwrap_or(primary);
        let mut failure = match connect(self, first, cert, mutual) {
            Ok(tls) => return Ok((first, tls)),
            Err(e) if manual.is_some() => return Err(e),
            Err(e) => e,
        };
        // Discovery can finish during a failed handshake. It supplies addresses
        // only. No registration, claim or exchange is sent until TLS pins cert.
        for address in self.discovered_routes(id, first) {
            match connect(self, address, cert, mutual) {
                Ok(tls) => return Ok((address, tls)),
                Err(e) => failure = e,
            }
        }
        Err(failure)
    }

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
                    if e.is::<crate::SnapshotRequiresUpgrade>() {
                        "upgrade both ListCove devices to sync this workspace"
                    } else if e.is::<std::io::Error>() {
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
        let format = SnapshotFormat::negotiated(stream.conn.alpn_protocol());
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
                let (heads, snapshot) =
                    self.with_trust(workspace, id, || self.committed_snapshot(format))?;
                wire::send(stream, &Reply::Accepted(heads.clone()))?;
                format.send(stream, snapshot)?;
                self.finish_received(stream, id, workspace, endpoint, &heads)
            }
            (Some(id), Action::Exchange { heads }) => {
                let _conn = self.track(id, &stream.sock)?;
                let ours = self.with_trust(workspace, id, || self.committed_heads())?;
                if heads == ours {
                    wire::send(stream, &Reply::Equal(ours.clone()))?;
                    self.finish_received(stream, id, workspace, endpoint, &ours)
                } else {
                    // The authenticated sender must first stage a consistent snapshot on disk.
                    stream
                        .sock
                        .set_read_timeout(Some(Duration::from_secs(120)))?;
                    wire::send(stream, &Reply::NeedSnapshot)?;
                    let mut snapshot = format.receive(stream, &self.dir)?;
                    // A transport frame is one complete causal closure, never a bare change.
                    // A truncated frame is discarded, with the full closure requested on retry.
                    self.with_trust(workspace, id, || self.replica.merge(&mut snapshot))?;
                    let merged = self.with_trust(workspace, id, || self.committed_heads())?;
                    if merged == heads {
                        // Sender already has exactly our committed result.
                        wire::send(stream, &Reply::Equal(merged.clone()))?;
                        return self.finish_received(stream, id, workspace, endpoint, &merged);
                    }
                    let (heads, snapshot) =
                        self.with_trust(workspace, id, || self.committed_snapshot(format))?;
                    wire::send(stream, &Reply::Merged(heads.clone()))?;
                    format.send(stream, snapshot)?;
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

    fn pairing_revision(&self, origin: &str, id: &str, observed: Option<u64>) -> Result<u64> {
        let state = self.state.lock().unwrap();
        self.workspace(Some(origin))?;
        state.check_trust_revision(id, observed)?;
        Ok(state.trust_revision)
    }

    pub fn join(
        &self,
        origin: &str,
        observed: Option<u64>,
        invitation: &str,
        endpoint: Option<SocketAddr>,
    ) -> Result<(&'static str, String, String)> {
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
        let revision = Some(self.pairing_revision(origin, &id, observed)?);
        let endpoint = {
            // One-way authenticated TLS accepts only registration of a prospective
            // public certificate. It never exposes a snapshot or trust grant.
            let (address, mut registration) =
                self.connect_peer(&id, &ticket.cert, ticket.endpoint, endpoint, false)?;
            self.pairing_revision(origin, &id, revision)?;
            wire::send(
                &mut registration,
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
                matches!(read_reply(&mut registration)?, Reply::Registered),
                "registration refused"
            );
            address
        };
        let mut c = connect(self, endpoint, &ticket.cert, true)?;
        let _conn = self.track(&id, &c.sock)?;
        self.pairing_revision(origin, &id, revision)?;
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
        let format = SnapshotFormat::negotiated(c.conn.alpn_protocol());
        c.sock.set_read_timeout(Some(Duration::from_secs(120)))?;
        match read_reply(&mut c)? {
            Reply::Pending => {
                self.pairing_revision(origin, &id, revision)?;
                Ok(("pending", id, origin.to_owned()))
            }
            Reply::Accepted(heads) => {
                let mut snapshot = format.receive(&mut c, &self.dir)?;
                {
                    let mut state = self.state.lock().unwrap();
                    // A restore can adopt the *same* workspace as the ticket
                    // while the snapshot is in flight. Check the initiator
                    // under the same lock as guard_restore and the trust write.
                    self.workspace(Some(origin))?;
                    state.check_trust_revision(&id, revision)?;
                    if origin != ticket.workspace {
                        self.replica.join(&ticket.workspace, &mut snapshot)?;
                    } else {
                        self.replica.merge(&mut snapshot)?;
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
                    state.trust_changed(&id);
                    self.progress.lock().unwrap().remove(&id);
                }
                self.ack(&mut c, &heads)?;
                self.note_success(&ticket.workspace, &id, endpoint, &heads)?;
                Ok(("paired", id, ticket.workspace))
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

    pub fn exchange(
        &self,
        id: &str,
        endpoint_override: Option<SocketAddr>,
        workspace: &str,
    ) -> Result<()> {
        let peer = self.state.lock().unwrap().trusted(workspace, id)?.clone();
        let (endpoint, mut c) =
            self.connect_peer(id, &peer.cert, peer.endpoint, endpoint_override, true)?;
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
        let format = SnapshotFormat::negotiated(c.conn.alpn_protocol());
        let ack = match read_reply(&mut c)? {
            Reply::Equal(heads) if heads == ours => heads,
            Reply::NeedSnapshot => {
                let (_, snapshot) =
                    self.with_trust(workspace, id, || self.committed_snapshot(format))?;
                format.send(&mut c, snapshot)?;
                c.sock.set_read_timeout(Some(Duration::from_secs(120)))?;
                match read_reply(&mut c)? {
                    Reply::Equal(heads) if heads == ours => heads,
                    Reply::Merged(heads) => {
                        let mut snapshot = format.receive(&mut c, &self.dir)?;
                        self.with_trust(workspace, id, || self.replica.merge(&mut snapshot))?;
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

    pub fn invite(&self, expected: Option<&str>) -> Result<serde_json::Value> {
        use crate::identity::random_id;
        use crate::state::{Offer, now};
        let mut state = self.state.lock().unwrap();
        let workspace = self.workspace(expected)?;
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
        state.offer = Some(Offer {
            deadline: std::time::Instant::now() + Duration::from_secs(300),
            workspace,
            session: ticket.session.clone(),
            secret_hash: hash(ticket.secret.as_bytes()),
            expires: ticket.expires_at,
            candidate: None,
        });
        Ok(serde_json::json!({
            "invitation":invitation,"expires_at":ticket.expires_at,
            "workspace_id":ticket.workspace,"session":ticket.session
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Lan, Replica};
    use serde_json::json;
    use std::io::Read;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tempfile::TempDir;

    #[derive(Default)]
    struct Frozen {
        commits: AtomicUsize,
        legacy_too_large: AtomicBool,
    }
    impl Replica for Frozen {
        fn workspace_id(&self) -> Result<String> {
            Ok("workspace".into())
        }
        fn heads(&self) -> Result<String> {
            Ok("head".into())
        }
        fn snapshot(&self, format: SnapshotFormat, output: &mut std::fs::File) -> Result<String> {
            match format {
                SnapshotFormat::Legacy => {
                    ensure!(
                        !self.legacy_too_large.load(Ordering::SeqCst),
                        "snapshot size_limit: upgrade the peer for streamed sync"
                    );
                    output.write_all(b"legacy payload")?;
                }
                SnapshotFormat::Archive => output.write_all(&[1])?,
            }
            Ok("head".into())
        }
        fn merge(&self, _: &mut dyn std::io::Read) -> Result<()> {
            self.commits.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
        fn join(&self, _: &str, _: &mut dyn std::io::Read) -> Result<()> {
            bail!("unexpected join")
        }
    }

    fn device(temp: &TempDir, name: &str) -> Result<Lan> {
        let lan = Lan::start(
            &temp.path().join(name),
            "127.0.0.1:0".parse()?,
            Arc::new(Frozen::default()),
        )?;
        lan.command("sync_auto", json!({"enabled":false}))?;
        Ok(lan)
    }

    fn invitation(lan: &Lan) -> Result<Ticket> {
        let issued = lan.inner.invite(None)?;
        let value = issued["invitation"]
            .as_str()
            .context("missing invitation")?;
        Ok(serde_json::from_slice(&decode(
            value.strip_prefix("listcove:1:").unwrap(),
        )?)?)
    }

    #[test]
    fn status_exposes_only_the_current_live_invitation_handle() -> Result<()> {
        let temp = TempDir::new()?;
        let a = device(&temp, "a")?;
        let active = || -> Result<Option<String>> {
            let status = a.command("sync_status", json!({}))?;
            assert!(status.get("invitation").is_none());
            assert!(status.get("secret").is_none());
            assert!(status.get("secret_hash").is_none());
            Ok(status["active_invitation"].as_str().map(str::to_owned))
        };
        assert!(active()?.is_none());
        let first = a.command("sync_invite", json!({"expected_workspace_id":"workspace"}))?;
        let session = first["session"].as_str().context("missing session")?;
        assert!(first["workspace_id"] == "workspace");
        assert!(active()?.as_deref() == Some(session));
        assert!(
            a.command("sync_invite", json!({"expected_workspace_id":"other"}))
                .is_err()
        );
        assert!(active()?.as_deref() == Some(session));
        let second = invitation(&a)?;
        assert!(second.session != session);
        assert!(active()?.as_ref() == Some(&second.session));
        let status = a.command("sync_status", json!({}))?.to_string();
        assert!(!status.contains(&second.secret));
        assert!(!status.contains(&hash(second.secret.as_bytes())));
        assert!(!status.contains(&invitation_text(&second)?));
        // The host's monotonic limit and wall-clock expiry both apply, even
        // if the browser's clock has not yet advanced.
        let amend = |f: fn(&mut crate::state::Offer)| {
            f(a.inner.state.lock().unwrap().offer.as_mut().unwrap());
        };
        amend(|offer| offer.deadline = std::time::Instant::now());
        assert!(active()?.is_none());
        invitation(&a)?;
        amend(|offer| offer.expires = crate::state::now());
        assert!(active()?.is_none());
        invitation(&a)?;
        amend(|offer| offer.workspace = "other".into());
        assert!(active()?.is_none());
        Ok(())
    }

    fn invitation_text(ticket: &Ticket) -> Result<String> {
        Ok(format!(
            "listcove:1:{}",
            encode(&serde_json::to_vec(ticket)?)
        ))
    }

    // A pre-archive client offers no ALPN. Its only snapshot framing is the
    // original four-byte length, independent of the new SnapshotFormat codec.
    fn legacy_client(sender: &Lan, server: &Lan) -> Result<Client> {
        let mut socket = TcpStream::connect(server.inner.endpoint)?;
        configure(&socket)?;
        socket.write_all(b"M")?;
        socket.write_all(sender.inner.id.as_bytes())?;
        let mut config = sender
            .inner
            .identity
            .client(&server.inner.identity.cert, true)?;
        config.alpn_protocols.clear();
        let conn = ClientConnection::new(Arc::new(config), ServerName::try_from(SERVER_NAME)?)?;
        Ok(StreamOwned::new(conn, socket))
    }

    #[test]
    fn mixed_version_tls_preserves_v1_frames_and_remote_upgrade_message() -> Result<()> {
        let tmp = TempDir::new()?;
        let replica = Arc::new(Frozen::default());
        let a = Lan::start(
            &tmp.path().join("a"),
            "127.0.0.1:0".parse()?,
            replica.clone(),
        )?;
        a.command("sync_auto", json!({"enabled":false}))?;
        let b = device(&tmp, "b")?;
        let ticket = invitation(&a)?;
        let args =
            json!({"invitation":invitation_text(&ticket)?,"expected_workspace_id":"workspace"});
        assert_eq!(b.command("sync_join", args.clone())?["status"], "pending");
        a.command(
            "sync_confirm",
            a.command("sync_status", json!({}))?["pending"][0].clone(),
        )?;
        assert_eq!(b.command("sync_join", args)?["status"], "paired");

        for oversized in [false, true] {
            replica.legacy_too_large.store(oversized, Ordering::SeqCst);
            let mut stream = legacy_client(&b, &a)?;
            wire::send(
                &mut stream,
                &b.inner.hello(
                    "workspace",
                    Action::Exchange {
                        heads: "old".into(),
                    },
                ),
            )?;
            assert!(matches!(read_reply(&mut stream)?, Reply::NeedSnapshot));
            assert_eq!(stream.conn.alpn_protocol(), None);
            wire::write_frame(&mut stream, b"old input", wire::MAX_SNAPSHOT)?;
            if oversized {
                // The old client is still expecting a control frame. The server
                // must reject before announcing or writing a snapshot.
                let error = read_reply(&mut stream).unwrap_err();
                assert!(error.to_string().contains("upgrade both ListCove devices"));
            } else {
                let Reply::Merged(heads) = read_reply(&mut stream)? else {
                    bail!("expected merged heads")
                };
                assert_eq!(
                    wire::read_frame(&mut stream, wire::MAX_SNAPSHOT)?,
                    b"legacy payload"
                );
                b.inner.ack(&mut stream, &heads)?;
            }
        }

        // Reverse roles. An old server requires a four-byte snapshot from a
        // current initiating client, then exchanges the original durable ACKs.
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let endpoint = listener.local_addr()?;
        let mut cfg = a.inner.identity.server(Some(&b.inner.identity.cert))?;
        cfg.alpn_protocols.clear();
        let expected_id = b.inner.id.clone();
        let server = std::thread::spawn(move || -> Result<()> {
            let (mut socket, _) = listener.accept()?;
            configure(&socket)?;
            let mut preface = [0; 44];
            socket.read_exact(&mut preface)?;
            ensure!(preface[0] == b'M' && preface[1..] == *expected_id.as_bytes());
            let mut stream = StreamOwned::new(ServerConnection::new(Arc::new(cfg))?, socket);
            let hello: Hello = wire::receive(&mut stream)?;
            let Action::Exchange { heads } = hello.action else {
                bail!("expected exchange")
            };
            assert_eq!(stream.conn.alpn_protocol(), None);
            wire::send(&mut stream, &Reply::NeedSnapshot)?;
            assert_eq!(
                wire::read_frame(&mut stream, wire::MAX_SNAPSHOT)?,
                b"legacy payload"
            );
            wire::send(&mut stream, &Reply::Equal(heads.clone()))?;
            assert!(matches!(read_reply(&mut stream)?, Reply::Ack(h) if h == heads));
            wire::send(&mut stream, &Reply::Ack(heads))
        });
        let result = b.inner.exchange(&a.inner.id, Some(endpoint), "workspace");
        server.join().unwrap()?;
        result
    }

    #[test]
    fn first_pair_uses_only_matching_discovery_after_tls_failure() -> Result<()> {
        let temp = TempDir::new()?;
        let a = device(&temp, "a")?;
        let b = device(&temp, "b")?;
        let other = device(&temp, "other")?;
        let mut ticket = invitation(&a)?;
        ticket.endpoint = other.inner.endpoint;
        let text = invitation_text(&ticket)?;
        let map = &b.inner.discovered;
        map.lock()
            .unwrap()
            .insert(other.inner.id.clone(), vec![a.inner.endpoint]);
        assert!(b.inner.join("workspace", None, &text, None).is_err());
        assert!(
            a.inner
                .state
                .lock()
                .unwrap()
                .offer
                .as_ref()
                .unwrap()
                .candidate
                .is_none()
        );

        map.lock().unwrap().insert(
            a.inner.id.clone(),
            vec![other.inner.endpoint, a.inner.endpoint, a.inner.endpoint],
        );
        assert!(
            b.inner
                .join("workspace", None, &text, Some(other.inner.endpoint))
                .is_err()
        );
        assert!(
            a.inner
                .state
                .lock()
                .unwrap()
                .offer
                .as_ref()
                .unwrap()
                .candidate
                .is_none()
        );

        let before = other.inner.counter.load(Ordering::SeqCst);
        assert_eq!(
            b.inner.join("workspace", None, &text, None)?,
            ("pending", a.inner.id.clone(), "workspace".into())
        );
        assert_eq!(other.inner.counter.load(Ordering::SeqCst), before + 1);
        let pending = a.command("sync_status", json!({}))?["pending"][0].clone();
        assert_eq!(pending["id"], b.inner.id);
        a.command("sync_confirm", pending)?;
        assert_eq!(
            b.inner.join("workspace", None, &text, None)?,
            ("paired", a.inner.id.clone(), "workspace".into())
        );
        let peer = b.command("sync_status", json!({}))?["peers"][0].clone();
        assert_eq!(peer["endpoint"], a.inner.endpoint.to_string());
        assert_eq!(peer["state"], "synced");
        Ok(())
    }

    #[test]
    fn wrong_certificate_cannot_claim_an_offer_and_authenticated_rejection_stops_retry()
    -> Result<()> {
        let temp = TempDir::new()?;
        let a = device(&temp, "a")?;
        let b = device(&temp, "b")?;
        let other = device(&temp, "other")?;
        let mut mismatch = invitation(&other)?;
        mismatch.cert = a.inner.identity.cert.clone();
        assert!(
            b.inner
                .join(
                    "workspace",
                    None,
                    &invitation_text(&mismatch)?,
                    Some(other.inner.endpoint)
                )
                .is_err()
        );
        // This endpoint has the matching active session and secret, but a different
        // certificate. Its application never registers B.
        assert!(
            other
                .inner
                .state
                .lock()
                .unwrap()
                .offer
                .as_ref()
                .unwrap()
                .candidate
                .is_none()
        );

        let expired = invitation(&a)?;
        let _new_offer = invitation(&a)?;
        b.inner
            .discovered
            .lock()
            .unwrap()
            .insert(a.inner.id.clone(), vec![other.inner.endpoint]);
        let before = other.inner.counter.load(Ordering::SeqCst);
        let error = b
            .inner
            .join("workspace", None, &invitation_text(&expired)?, None)
            .unwrap_err();
        assert!(error.to_string().contains("request not accepted"));
        assert_eq!(other.inner.counter.load(Ordering::SeqCst), before);
        Ok(())
    }

    #[test]
    fn discovery_retry_addresses_are_distinct_and_bounded() -> Result<()> {
        let temp = TempDir::new()?;
        let host = device(&temp, "client")?;
        let addresses: Vec<_> = (1..=20)
            .map(|port| SocketAddr::from(([127, 0, 0, 1], port)))
            .collect();
        let repeated = addresses.iter().flat_map(|addr| [*addr, *addr]).collect();
        host.inner
            .discovered
            .lock()
            .unwrap()
            .insert("peer".into(), repeated);
        assert_eq!(
            host.inner.discovered_routes("peer", addresses[0]),
            addresses[1..9]
        );
        assert!(
            host.inner
                .discovered_routes("other", addresses[0])
                .is_empty()
        );
        Ok(())
    }

    #[test]
    fn removal_cancels_already_authenticated_connection_awaiting_causal_data() -> Result<()> {
        let temp = TempDir::new()?;
        let first = Arc::new(Frozen::default());
        let second = Arc::new(Frozen::default());
        let a = Lan::start(
            &temp.path().join("a"),
            "127.0.0.1:0".parse()?,
            first.clone(),
        )?;
        let b = Lan::start(&temp.path().join("b"), "127.0.0.1:0".parse()?, second)?;
        let mut args = a.command("sync_invite", json!({}))?;
        args["expected_workspace_id"] = json!("workspace");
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
        let flushed = wire::write_frame(&mut connection, &[1], wire::MAX_SNAPSHOT);
        assert!(flushed.is_err() || read_reply(&mut connection).is_err());
        assert_eq!(first.commits.load(Ordering::SeqCst), before);
        Ok(())
    }
}
