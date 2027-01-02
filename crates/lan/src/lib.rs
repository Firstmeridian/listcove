//! Pairwise TLS LAN replication. The desktop host supplies the only write boundary.
mod discovery;
mod identity;
mod protocol;
mod state;
mod wire;

use anyhow::{Context, Result, bail, ensure};
use identity::{Identity, device_id};
use mdns_sd::ServiceDaemon;
use serde_json::{Value, json};
use state::{Peer, State, now};
use std::{
    collections::HashMap,
    fs,
    io::{ErrorKind, Read, Seek},
    net::{Shutdown, SocketAddr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread,
    time::Duration,
};

pub use wire::SnapshotFormat;

/// The written snapshot and its heads must be read under one host lock.
/// Merge/join must validate and commit on disk before returning success.
pub trait Replica: Send + Sync + 'static {
    fn workspace_id(&self) -> Result<String>;
    fn heads(&self) -> Result<String>;
    fn snapshot(&self, format: SnapshotFormat, output: &mut std::fs::File) -> Result<String>;
    fn merge(&self, input: &mut dyn Read) -> Result<()>;
    /// Explicit initialization; the implementation must refuse to replace local edits.
    fn join(&self, workspace: &str, input: &mut dyn Read) -> Result<()>;
}

#[derive(Default)]
struct Progress {
    last_sync: Option<u64>,
    confirmed_heads: Option<String>,
    error: Option<String>,
}

#[derive(Debug)]
struct SnapshotRequiresUpgrade;
impl std::fmt::Display for SnapshotRequiresUpgrade {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("upgrade both ListCove devices to sync this workspace")
    }
}
impl std::error::Error for SnapshotRequiresUpgrade {}

type Connections = HashMap<u64, (String, TcpStream)>;
struct Inner {
    name: String,
    dir: PathBuf,
    replica: Arc<dyn Replica>,
    endpoint: SocketAddr,
    id: String,
    identity: Identity,
    state: Mutex<State>,
    progress: Mutex<HashMap<String, Progress>>,
    connections: Mutex<Connections>,
    counter: AtomicU64,
    stop: Arc<AtomicBool>,
    discovered: discovery::Discovered,
    discovery_error: Mutex<Option<String>>,
}

struct Connection<'a> {
    inner: &'a Inner,
    sequence: u64,
}
impl Drop for Connection<'_> {
    fn drop(&mut self) {
        self.inner
            .connections
            .lock()
            .unwrap()
            .remove(&self.sequence);
    }
}

impl Inner {
    fn workspace(&self, expected: Option<&str>) -> Result<String> {
        let current = self.replica.workspace_id()?;
        ensure!(expected.is_none_or(|id| id == current), "workspace_changed");
        Ok(current)
    }

    // The core serializes sorted heads. Keep control frames bounded even after
    // forwarding history from many prior installations.
    fn committed_heads(&self) -> Result<String> {
        Ok(identity::hash(self.replica.heads()?.as_bytes()))
    }

    fn committed_snapshot(&self, format: SnapshotFormat) -> Result<(String, fs::File)> {
        let mut file = tempfile::tempfile_in(&self.dir)?;
        let heads = self.replica.snapshot(format, &mut file).map_err(|error| {
            if format == SnapshotFormat::Legacy
                && error.to_string().starts_with("snapshot size_limit")
            {
                SnapshotRequiresUpgrade.into()
            } else {
                error
            }
        })?;
        file.rewind()?;
        Ok((identity::hash(heads.as_bytes()), file))
    }

    fn with_trust<T>(
        &self,
        workspace: &str,
        id: &str,
        op: impl FnOnce() -> Result<T>,
    ) -> Result<T> {
        let state = self.state.lock().unwrap();
        state.trusted(workspace, id)?;
        ensure!(
            self.replica.workspace_id()? == workspace,
            "local workspace changed"
        );
        op()
    }

    fn track(&self, id: &str, s: &TcpStream) -> Result<Connection<'_>> {
        let sequence = self.counter.fetch_add(1, Ordering::Relaxed);
        let mut connections = self.connections.lock().unwrap();
        ensure!(!self.stop.load(Ordering::Acquire), "LAN service stopped");
        connections.insert(sequence, (id.to_owned(), s.try_clone()?));
        Ok(Connection {
            inner: self,
            sequence,
        })
    }

    fn note_success(&self, ws: &str, id: &str, endpoint: SocketAddr, heads: &str) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        let peer = state.trusted(ws, id)?;
        let stamp = now();
        if peer.endpoint != endpoint || peer.confirmed_heads.as_deref() != Some(heads) {
            state.edit(&self.dir, |s| {
                let stored = s.peers.get_mut(id).expect("verified peer");
                stored.endpoint = endpoint;
                stored.confirmed_heads = Some(heads.to_owned());
                stored.last_sync = Some(stamp);
            })?;
        }
        self.progress.lock().unwrap().insert(
            id.to_owned(),
            Progress {
                last_sync: Some(stamp),
                confirmed_heads: Some(heads.to_owned()),
                error: None,
            },
        );
        Ok(())
    }

    fn synchronize(&self, id: &str, endpoint: Option<SocketAddr>, workspace: &str) -> Result<()> {
        let result = self.exchange(id, endpoint, workspace);
        if let Err(e) = &result {
            let state = self.state.lock().unwrap();
            if state.trusted(workspace, id).is_ok() {
                self.progress
                    .lock()
                    .unwrap()
                    .entry(id.to_owned())
                    .or_default()
                    .error = Some(format!("{e:#}"));
            }
        }
        result
    }

    fn peer_ids(&self, ws: &str) -> Vec<String> {
        self.state
            .lock()
            .unwrap()
            .settings
            .peers
            .iter()
            .filter(|(_, p)| p.workspace == ws)
            .map(|(id, _)| id.clone())
            .collect()
    }

    fn status(&self) -> Result<Value> {
        let state = self.state.lock().unwrap();
        let workspace = self.replica.workspace_id()?;
        let heads = self.committed_heads()?;
        let progress = self.progress.lock().unwrap();
        let connected = self.connections.lock().unwrap();
        let peers: Vec<_> = state
            .settings
            .peers
            .iter()
            .filter(|(_, p)| p.workspace == workspace)
            .map(|(id, peer)| {
                let stat = progress.get(id);
                let error = stat.and_then(|s| s.error.as_deref());
                let confirmed = stat
                    .and_then(|s| s.confirmed_heads.as_ref())
                    .or(peer.confirmed_heads.as_ref());
                let status = if connected.values().any(|(i, _)| i == id) {
                    "syncing"
                } else if error.is_some() {
                    "unreachable"
                } else if confirmed == Some(&heads) {
                    "synced"
                } else {
                    "waiting"
                };
                json!({
                    "id":id, "name":peer.name, "endpoint":peer.endpoint, "state":status,
                    "last_sync":stat.and_then(|s|s.last_sync).or(peer.last_sync), "last_error":error
                })
            })
            .collect();
        // The session is a public handle, generated independently of the
        // invitation secret. A pending candidate is optional on a live offer.
        let offer = state
            .offer
            .as_ref()
            .filter(|o| o.workspace == workspace && o.live());
        let pending: Vec<_> = offer
            .and_then(|o| {
                o.candidate.as_ref().filter(|c| c.proved).map(|candidate| {
                    json!({
                        "id":candidate.id, "name":candidate.name, "endpoint":candidate.endpoint,
                        "session":o.session, "expires_at":o.expires
                    })
                })
            })
            .into_iter()
            .collect();
        let discovered: Vec<_> = self
            .discovered
            .lock()
            .unwrap()
            .iter()
            .map(|(id,endpoints)| json!({"id":id,"endpoint":endpoints.first(),"endpoints":endpoints}))
            .collect();
        Ok(json!({
            "device_id":self.id,"name":self.name,"workspace_id":workspace,
            "endpoint":self.endpoint,"port":self.endpoint.port(),
            "auto_sync":state.settings.auto_sync,"auto_revision":state.auto_revision,
            "trust_revision":state.trust_revision,"peers":peers,"pending":pending,
            "active_invitation":offer.map(|o| &o.session),
            "discovered":discovered,"discovery_error":*self.discovery_error.lock().unwrap()
        }))
    }

    fn confirm(
        &self,
        session: &str,
        id: &str,
        expected: Option<&str>,
        revision: Option<u64>,
    ) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        let ws = self.workspace(expected)?;
        state.check_trust_revision(id, revision)?;
        if state
            .trusted(&ws, id)
            .is_ok_and(|p| p.accepted.as_ref().is_some_and(|(s, _)| s == session))
        {
            return Ok(());
        }
        let offer = state
            .offer
            .as_ref()
            .filter(|o| o.workspace == ws && o.session == session && o.live())
            .context("invitation expired or replaced")?;
        let c = offer
            .candidate
            .as_ref()
            .filter(|c| c.id == id && c.proved)
            .context("device has not proved its identity")?;
        ensure!(
            state.settings.peers.len() < 64 || state.settings.peers.contains_key(id),
            "paired device limit reached"
        );
        let peer = Peer {
            last_sync: None,
            confirmed_heads: None,
            name: c.name.clone(),
            workspace: ws,
            cert: c.cert.clone(),
            endpoint: c.endpoint,
            accepted: Some((offer.session.clone(), offer.secret_hash.clone())),
        };
        state.edit(&self.dir, |s| {
            s.peers.insert(id.to_owned(), peer);
        })?;
        state.trust_changed(id);
        self.progress.lock().unwrap().remove(id);
        state.offer = None;
        Ok(())
    }

    fn remove(&self, id: &str, expected: Option<&str>, revision: Option<u64>) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        let ws = self.workspace(expected)?;
        state.check_trust_revision(id, revision)?;
        state.trusted(&ws, id)?;
        state.edit(&self.dir, |s| {
            s.peers.remove(id);
        })?;
        state.trust_changed(id);
        if state
            .offer
            .as_ref()
            .and_then(|o| o.candidate.as_ref())
            .is_some_and(|c| c.id == id)
        {
            state.offer = None;
        }
        for (peer, socket) in self.connections.lock().unwrap().values() {
            if peer == id {
                let _ = socket.shutdown(Shutdown::Both);
            }
        }
        self.progress.lock().unwrap().remove(id);
        Ok(())
    }
}

pub struct Lan {
    inner: Arc<Inner>,
    discovery: Option<ServiceDaemon>,
    wake_listener: SocketAddr,
    workers: Vec<thread::JoinHandle<()>>,
}

impl Lan {
    /// `dir` is a device-local, single-host application-data subdirectory. Bind
    /// to 0.0.0.0:0 for normal use or a loopback address for isolated instances.
    pub fn start(dir: &Path, bind: SocketAddr, replica: Arc<dyn Replica>) -> Result<Self> {
        fs::create_dir_all(dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
        }
        let identity = Identity::load(dir)?;
        let id = device_id(&identity.cert)?;
        let port_file = dir.join("listen-port.json");
        let remembered = match fs::read(&port_file) {
            Ok(bytes) => Some(serde_json::from_slice::<u16>(&bytes)?),
            Err(e) if e.kind() == ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
        let preferred = if bind.port() == 0 {
            SocketAddr::new(bind.ip(), remembered.unwrap_or(0))
        } else {
            bind
        };
        let listener = TcpListener::bind(preferred)
            .or_else(|e| {
                if bind.port() == 0 && preferred != bind {
                    TcpListener::bind(bind)
                } else {
                    Err(e)
                }
            })
            .context("cannot listen for ListCove LAN connections")?;
        let port = listener.local_addr()?.port();
        if Some(port) != remembered {
            identity::save(&port_file, &port)?;
        }
        let bound = listener.local_addr()?;
        let wake_listener = if bound.ip().is_unspecified() {
            if bound.is_ipv4() {
                SocketAddr::from(([127, 0, 0, 1], bound.port()))
            } else {
                SocketAddr::from((std::net::Ipv6Addr::LOCALHOST, bound.port()))
            }
        } else {
            bound
        };
        let endpoint = discovery::advertised_address(listener.local_addr()?);
        let name = std::env::var("COMPUTERNAME")
            .or_else(|_| std::env::var("HOSTNAME"))
            .ok()
            .or_else(|| {
                std::process::Command::new("/bin/hostname")
                    .output()
                    .ok()
                    .filter(|r| r.status.success())
                    .map(|r| String::from_utf8_lossy(&r.stdout).trim().to_owned())
            })
            .filter(|s| !s.is_empty() && s.len() <= 200)
            .unwrap_or_else(|| format!("ListCove {}", &id[..8]));
        let state = State::open(dir, &id)?;
        let inner = Arc::new(Inner {
            name,
            dir: dir.to_owned(),
            replica,
            id,
            identity,
            endpoint,
            state: Mutex::new(state),
            progress: Mutex::default(),
            connections: Mutex::default(),
            counter: AtomicU64::new(1),
            stop: Arc::new(AtomicBool::new(false)),
            discovered: Arc::default(),
            discovery_error: Mutex::default(),
        });
        let discovery = if bind.ip().is_loopback() {
            None
        } else {
            match discovery::start(
                &inner.id,
                endpoint,
                inner.stop.clone(),
                inner.discovered.clone(),
            ) {
                Ok(d) => Some(d),
                Err(e) => {
                    *inner.discovery_error.lock().unwrap() = Some(e.to_string());
                    None
                }
            }
        };
        let server = inner.clone();
        let listener_thread = thread::spawn(move || {
            let mut clients = Vec::<thread::JoinHandle<()>>::new();
            while !server.stop.load(Ordering::Acquire) {
                let incoming = listener.accept();
                if server.stop.load(Ordering::Acquire) {
                    break;
                }
                clients.retain(|w| !w.is_finished());
                match incoming {
                    Ok((sock, _)) if clients.len() < 8 => {
                        let server = server.clone();
                        clients.push(thread::spawn(move || {
                            let _ = server.incoming(sock);
                        }));
                    }
                    Ok(_) => (),
                    Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                    Err(_) => thread::park_timeout(Duration::from_millis(500)),
                }
            }
            for client in clients {
                let _ = client.join();
            }
        });
        let automatic = inner.clone();
        let retry_thread = thread::spawn(move || {
            while !automatic.stop.load(Ordering::Acquire) {
                thread::park_timeout(Duration::from_secs(12));
                if automatic.stop.load(Ordering::Acquire) {
                    break;
                }
                let enabled = automatic.state.lock().unwrap().settings.auto_sync;
                if enabled && let Ok(ws) = automatic.replica.workspace_id() {
                    for id in automatic.peer_ids(&ws) {
                        if automatic.stop.load(Ordering::Acquire)
                            || !automatic.state.lock().unwrap().settings.auto_sync
                        {
                            break;
                        }
                        let _ = automatic.synchronize(&id, None, &ws);
                    }
                }
            }
        });
        Ok(Self {
            inner,
            discovery,
            wake_listener,
            workers: vec![listener_thread, retry_thread],
        })
    }

    /// Serialize a local backup restore with the commit phase of pairing
    /// (including its trust write) and trusted reads. Always acquire before
    /// the workspace lock. No socket I/O runs under this lock.
    pub fn guard_restore(&self) -> impl Drop + '_ {
        self.inner.state.lock().unwrap()
    }

    pub fn command(&self, op: &str, input: Value) -> Result<Value> {
        fn string<'a>(v: &'a Value, name: &str) -> Result<&'a str> {
            v.get(name)
                .and_then(Value::as_str)
                .with_context(|| format!("missing {name}"))
        }
        let expected = input
            .get("expected_workspace_id")
            .map(|v| v.as_str().context("invalid expected_workspace_id"))
            .transpose()?;
        let revision = |name: &str| {
            input
                .get(name)
                .map(|v| v.as_u64().context("invalid revision"))
                .transpose()
        };
        let endpoint = input
            .get("endpoint")
            .map(|v| {
                v.as_str()
                    .context("expected IP:port endpoint")?
                    .parse::<SocketAddr>()
                    .context("expected IP:port endpoint")
            })
            .transpose()?;
        match op {
            "sync_status" => self.inner.status(),
            "sync_invite" => self.inner.invite(expected),
            "sync_join" => {
                let (status, id, workspace) = self.inner.join(
                    expected.context("missing expected_workspace_id")?,
                    revision("expected_trust_revision")?,
                    string(&input, "invitation")?,
                    endpoint,
                )?;
                Ok(json!({"status":status,"id":id,"workspace_id":workspace}))
            }
            "sync_confirm" => {
                self.inner.confirm(
                    string(&input, "session")?,
                    string(&input, "id")?,
                    expected,
                    revision("expected_trust_revision")?,
                )?;
                Ok(json!({"status":"accepted"}))
            }
            "sync_remove" => {
                self.inner.remove(
                    string(&input, "id")?,
                    expected,
                    revision("expected_trust_revision")?,
                )?;
                Ok(json!({"status":"removed"}))
            }
            "sync_now" => {
                let workspace = self.inner.workspace(expected)?;
                let ids = if let Some(id) = input.get("id") {
                    vec![id.as_str().context("invalid device id")?.to_owned()]
                } else {
                    self.inner.peer_ids(&workspace)
                };
                ensure!(!ids.is_empty(), "no paired device");
                ensure!(
                    endpoint.is_none() || ids.len() == 1,
                    "manual endpoint requires one device"
                );
                let mut failures = Vec::new();
                for id in ids {
                    if let Err(e) = self.inner.synchronize(&id, endpoint, &workspace) {
                        failures.push(format!("{id}: {e:#}"));
                    }
                }
                ensure!(failures.is_empty(), "{}", failures.join("\n"));
                self.inner.status()
            }
            "sync_auto" => {
                let enabled = input
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .context("expected enabled boolean")?;
                {
                    let mut state = self.inner.state.lock().unwrap();
                    self.inner.workspace(expected)?;
                    ensure!(
                        revision("expected_auto_revision")?
                            .is_none_or(|rev| state.auto_revision == rev),
                        "stale_auto_sync"
                    );
                    state.edit(&self.inner.dir, |s| s.auto_sync = enabled)?;
                    state.auto_revision += 1;
                }
                if enabled {
                    self.workers.last().expect("retry worker").thread().unpark();
                }
                Ok(json!({"enabled":enabled}))
            }
            _ => bail!("unknown LAN command"),
        }
    }
}

impl Drop for Lan {
    fn drop(&mut self) {
        self.inner.stop.store(true, Ordering::Release);
        // Wake the blocking accept without polling the network during desktop idle.
        let _ = TcpStream::connect_timeout(&self.wake_listener, Duration::from_secs(2));
        for (_, sock) in self.inner.connections.lock().unwrap().values() {
            let _ = sock.shutdown(Shutdown::Both);
        }
        for worker in &self.workers {
            worker.thread().unpark();
        }
        for worker in self.workers.drain(..) {
            let _ = worker.join();
        }
        if let Some(d) = self.discovery.take() {
            let _ = d.shutdown();
        }
    }
}
