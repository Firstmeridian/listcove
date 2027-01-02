// Exercise the production replica API, database, Automerge history and real TLS sockets.
use anyhow::Result;
use listcove_core::Workspace;
use listcove_lan::{Lan, Replica, SnapshotFormat};
use serde_json::{Value, json};
use std::{
    fs::{self, File},
    io::Read,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    time::Duration,
};
use tempfile::TempDir;

struct Core {
    db: Mutex<Workspace>,
    snapshots: AtomicUsize,
    bytes: AtomicUsize,
    pause_snapshot: Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
}

impl Core {
    fn new(dir: &Path) -> Result<Arc<Self>> {
        Ok(Arc::new(Self {
            db: Mutex::new(Workspace::open(dir)?),
            snapshots: AtomicUsize::new(0),
            bytes: AtomicUsize::new(0),
            pause_snapshot: Mutex::new(None),
        }))
    }
    fn command(&self, op: &str, v: Value) -> Result<Value> {
        self.db.lock().unwrap().command(op, v)
    }
}

impl Replica for Core {
    fn workspace_id(&self) -> Result<String> {
        self.db.lock().unwrap().workspace_id()
    }
    fn heads(&self) -> Result<String> {
        self.db.lock().unwrap().sync_heads()
    }
    fn snapshot(&self, format: SnapshotFormat, out: &mut File) -> Result<String> {
        let ws = self.db.lock().unwrap();
        match format {
            SnapshotFormat::Archive => ws.write_sync_archive(out)?,
            SnapshotFormat::Legacy => ws.write_legacy_snapshot(out)?,
        }
        self.snapshots.fetch_add(1, Ordering::Relaxed);
        self.bytes
            .fetch_add(out.metadata()?.len() as usize, Ordering::Relaxed);
        if let Some((ready, resume)) = self.pause_snapshot.lock().unwrap().take() {
            ready.send(())?;
            resume.recv_timeout(Duration::from_secs(5))?;
        }
        ws.sync_heads()
    }
    fn merge(&self, input: &mut dyn Read) -> Result<()> {
        self.db.lock().unwrap().merge_sync_archive(input)
    }
    fn join(&self, id: &str, input: &mut dyn Read) -> Result<()> {
        self.db.lock().unwrap().join_sync_archive(id, input)
    }
}

fn pair(a: &Lan, b: &Lan) -> Result<()> {
    for service in [a, b] {
        service.command("sync_auto", json!({"enabled":false}))?;
    }
    let ticket = a.command("sync_invite", json!({}))?;
    let args = json!({"invitation":ticket["invitation"],"expected_workspace_id":b.command("sync_status", json!({}))?["workspace_id"]});
    assert_eq!(b.command("sync_join", args.clone())?["status"], "pending");
    let pending = a.command("sync_status", json!({}))?["pending"][0].clone();
    a.command("sync_confirm", pending)?;
    b.command("sync_join", args)?;
    Ok(())
}

#[test]
fn join_checks_the_origin_before_registration_and_again_after_receiving_the_snapshot() -> Result<()>
{
    let tmp = TempDir::new()?;
    let bind = "127.0.0.1:0".parse()?;
    let first = Core::new(&tmp.path().join("first"))?;
    let second = Core::new(&tmp.path().join("second"))?;
    let a = Lan::start(&tmp.path().join("a-keys"), bind, first.clone())?;
    let b = Lan::start(&tmp.path().join("b-keys"), bind, second.clone())?;
    for service in [&a, &b] {
        service.command("sync_auto", json!({"enabled":false}))?;
    }
    let file = json!({"path":tmp.path().join("before.lcb")});
    first.command("backup", file.clone())?;
    first.command("create_tasks", json!({"tasks":[{"title":"not in backup"}]}))?;
    let origin = second.workspace_id()?;
    let target = first.workspace_id()?;
    let mut args = a.command("sync_invite", json!({}))?;
    assert!(b.command("sync_join", args.clone()).is_err());
    args["expected_workspace_id"] = json!(target);
    assert_eq!(
        b.command("sync_join", args.clone())
            .unwrap_err()
            .to_string(),
        "workspace_changed"
    );
    assert_eq!(a.command("sync_status", json!({}))?["pending"], json!([]));
    args["expected_workspace_id"] = json!(origin);
    assert_eq!(b.command("sync_join", args.clone())?["status"], "pending");
    a.command(
        "sync_confirm",
        a.command("sync_status", json!({}))?["pending"][0].clone(),
    )?;

    // The receiver has begun the TLS claim. Restore while waiting for the
    // snapshot and check both committed heads and trust after delivery.
    let (ready, wait) = mpsc::channel();
    let (resume, wait_resume) = mpsc::channel();
    *first.pause_snapshot.lock().unwrap() = Some((ready, wait_resume));
    let local_heads = std::thread::scope(|scope| -> Result<_> {
        let join = scope.spawn(|| b.command("sync_join", args.clone()));
        wait.recv_timeout(Duration::from_secs(5))?;
        {
            let _restore = b.guard_restore();
            second.command("restore_backup", file)?;
        }
        second.command("create_tasks", json!({"tasks":[{"title":"local only"}]}))?;
        let before = second.heads()?;
        resume.send(())?;
        let error = join.join().unwrap().unwrap_err();
        assert_eq!(error.to_string(), "workspace_changed");
        Ok(before)
    })?;
    assert_eq!(second.heads()?, local_heads);
    assert_eq!(b.command("sync_status", json!({}))?["peers"], json!([]));
    assert!(b.command("sync_now", json!({})).is_err());
    assert!(a.command("sync_now", json!({})).is_err());
    assert_eq!(first.snapshots.load(Ordering::Relaxed), 1);
    assert_eq!(second.snapshots.load(Ordering::Relaxed), 0);

    // A new, explicit action on this same identity is still valid. A local
    // edit in the current workspace must be merged, never overwritten.
    args["expected_workspace_id"] = json!(target);
    assert_eq!(b.command("sync_join", args)?["status"], "paired");
    b.command("sync_now", json!({}))?;
    assert_eq!(first.heads()?, second.heads()?);
    assert_eq!(
        first.command("snapshot", json!({}))?["tasks"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    Ok(())
}

#[test]
fn empty_paired_hosts_cannot_restore_same_id_or_publish_a_different_workspace() -> Result<()> {
    let tmp = TempDir::new()?;
    let bind = "127.0.0.1:0".parse()?;
    let first = Core::new(&tmp.path().join("first"))?;
    let second = Core::new(&tmp.path().join("second"))?;
    let other = Core::new(&tmp.path().join("other"))?;
    let a = Lan::start(&tmp.path().join("a-keys"), bind, first.clone())?;
    let b = Lan::start(&tmp.path().join("b-keys"), bind, second.clone())?;
    let same = json!({"path":tmp.path().join("empty.lcb")});
    let different = json!({"path":tmp.path().join("other.lcb")});
    first.command("backup", same.clone())?;
    other.command("create_tasks", json!({"tasks":[{"title":"unrelated"}]}))?;
    other.command("backup", different.clone())?;
    pair(&a, &b)?;
    let origin = first.workspace_id()?;
    for (service, core) in [(&a, &first), (&b, &second)] {
        let _restore = service.guard_restore();
        let error = core.command("restore_backup", same.clone()).unwrap_err();
        assert_eq!(error.to_string(), "restore_requires_fresh_workspace");
    }
    // The joiner already consumed its one adoption. The empty inviter
    // remains eligible for an unrelated backup, invalidating old trust.
    {
        let _restore = b.guard_restore();
        assert!(second.command("restore_backup", different.clone()).is_err());
    }
    {
        let _restore = a.guard_restore();
        first.command("restore_backup", different)?;
    }
    let status = a.command("sync_status", json!({}))?;
    assert_eq!(status["peers"], json!([]));
    assert_eq!(status["workspace_id"], other.workspace_id()?);
    let stale = json!({"expected_workspace_id":origin,"enabled":true});
    for op in ["sync_auto", "sync_invite", "sync_now"] {
        assert_eq!(
            a.command(op, stale.clone()).unwrap_err().to_string(),
            "workspace_changed"
        );
    }
    assert_eq!(a.command("sync_status", json!({}))?["auto_sync"], false);
    assert!(b.command("sync_now", json!({})).is_err());
    assert_eq!(first.snapshots.load(Ordering::Relaxed), 1);
    assert_eq!(second.command("snapshot", json!({}))?["tasks"], json!([]));
    Ok(())
}

#[test]
fn manual_pair_offline_edits_reconnect_and_reopen_two_native_databases() -> Result<()> {
    let tmp = TempDir::new()?;
    let a_dir = tmp.path().join("first");
    let b_dir = tmp.path().join("second");
    let a_core = Core::new(&a_dir)?;
    let b_core = Core::new(&b_dir)?;
    let id = a_core.command(
        "create_tasks",
        json!({"tasks":[{"title":"Before separation"}]}),
    )?["tasks"][0]["id"]
        .clone();
    let a = Lan::start(&a_dir.join("lan"), "127.0.0.1:0".parse()?, a_core.clone())?;
    let b = Lan::start(&b_dir.join("lan"), "127.0.0.1:0".parse()?, b_core.clone())?;
    pair(&a, &b)?;
    // Stop both endpoints to guarantee that both edits are made offline.
    drop(b);
    drop(a);
    a_core.command("update_task", json!({"id":id,"title":"Edited on first"}))?;
    b_core.command("update_task", json!({"id":id,"notes":"Edited on second"}))?;
    let a = Lan::start(&a_dir.join("lan"), "127.0.0.1:0".parse()?, a_core.clone())?;
    let b = Lan::start(&b_dir.join("lan"), "127.0.0.1:0".parse()?, b_core.clone())?;
    let status = b.command("sync_status", json!({}))?;
    a.command(
        "sync_now",
        json!({"id":status["device_id"],"endpoint":status["endpoint"]}),
    )?;
    assert_eq!(a_core.heads()?, b_core.heads()?);
    drop(a);
    drop(b);
    drop(a_core);
    drop(b_core);
    for root in [a_dir, b_dir] {
        let reopened = Core::new(&root)?;
        let row = reopened.command("get_task", json!({"id":id}))?;
        assert_eq!(row["title"], "Edited on first");
        assert_eq!(row["notes"], "Edited on second");
        let history = reopened.command("history", json!({"id":id}))?;
        assert!(history["events"].as_array().unwrap().len() >= 3);
    }
    Ok(())
}

#[test]
fn offline_attachment_union_syncs_and_pairs_above_legacy_capacity() -> Result<()> {
    const SIZE: usize = 16 * 1024 * 1024;
    let tmp = TempDir::new()?;
    let paths = ["a", "b", "c"].map(|name| tmp.path().join(name));
    let cores = paths
        .iter()
        .map(|p| Core::new(p))
        .collect::<Result<Vec<_>>>()?;
    let start = |i: usize| {
        Lan::start(
            &paths[i].join("lan"),
            "127.0.0.1:0".parse()?,
            cores[i].clone(),
        )
    };
    let task =
        cores[0].command("create_tasks", json!({"tasks":[{"title":"shared files"}]}))?["tasks"][0]
            ["id"]
            .clone();
    let attach = |i: usize, byte: u8| -> Result<()> {
        let source = tmp.path().join(byte.to_string());
        fs::write(&source, vec![byte; SIZE])?;
        cores[i].command("add_attachment", json!({"id":task,"path":source}))?;
        fs::remove_file(source)?;
        Ok(())
    };

    for byte in 0..4 {
        attach(0, byte)?;
    }
    {
        let a = start(0)?;
        let b = start(1)?;
        pair(&a, &b)?;
    }
    attach(0, 4)?;
    attach(1, 5)?;
    {
        let a = start(0)?;
        let b = start(1)?;
        let peer = b.command("sync_status", json!({}))?["device_id"].clone();
        a.command("sync_now", json!({"id":peer}))?;
        assert_eq!(cores[0].heads()?, cores[1].heads()?);
        let union = cores[0].command("get_task", json!({"id":task}))?;
        assert_eq!(union["attachments"].as_array().unwrap().len(), 6);
        // Even the raw v2 archive now exceeds the old frame size.
        for byte in 6..9 {
            attach(0, byte)?;
        }
        let c = start(2)?;
        let sent = cores[0].bytes.load(Ordering::Relaxed);
        pair(&a, &c)?;
        assert!(cores[0].bytes.load(Ordering::Relaxed) - sent > 128 * 1024 * 1024);
        assert_eq!(cores[0].heads()?, cores[2].heads()?);
    }
    drop(cores);
    for (path, expected) in paths.into_iter().zip([9, 6, 9]) {
        let reopened = Core::new(&path)?;
        let row = reopened.command("get_task", json!({"id":task}))?;
        let files = row["attachments"].as_array().unwrap();
        assert_eq!(files.len(), expected);
        let mut seen = std::collections::BTreeSet::new();
        for meta in files {
            let byte = meta["name"].as_str().unwrap().parse::<u8>()?;
            let bytes = fs::read(
                path.join("attachments")
                    .join(meta["sha256"].as_str().unwrap()),
            )?;
            assert!(bytes.len() == SIZE && bytes.iter().all(|&v| v == byte));
            seen.insert(byte);
        }
        assert_eq!(
            seen.into_iter().collect::<Vec<_>>(),
            (0..expected as u8).collect::<Vec<_>>()
        );
    }
    Ok(())
}

#[test]
#[ignore = "explicit LAN transfer baseline; run with --ignored --nocapture"]
fn transfer_workload_baseline() -> Result<()> {
    use std::time::Instant;
    let temp = TempDir::new()?;
    let a = Core::new(&temp.path().join("first"))?;
    let b = Core::new(&temp.path().join("second"))?;
    let sender = Lan::start(
        &temp.path().join("a-keys"),
        "127.0.0.1:0".parse()?,
        a.clone(),
    )?;
    let receiver = Lan::start(
        &temp.path().join("b-keys"),
        "127.0.0.1:0".parse()?,
        b.clone(),
    )?;
    pair(&sender, &receiver)?;
    let id = receiver.command("sync_status", json!({}))?["device_id"].clone();
    let mut written = 0;
    for total in [25, 100, 250] {
        while written < total {
            let end = total.min(written + 50);
            let tasks: Vec<_> = (written..end)
                .map(|i| json!({"title":format!("Task {i}")}))
                .collect();
            a.command("create_tasks", json!({"tasks":tasks}))?;
            written = end;
        }
        let before = (
            a.snapshots.load(Ordering::Relaxed),
            b.snapshots.load(Ordering::Relaxed),
            a.bytes.load(Ordering::Relaxed),
        );
        let started = Instant::now();
        sender.command("sync_now", json!({"id":id}))?;
        let transfer = started.elapsed();
        assert_eq!(a.heads()?, b.heads()?);
        assert_eq!(a.snapshots.load(Ordering::Relaxed), before.0 + 1);
        assert_eq!(b.snapshots.load(Ordering::Relaxed), before.1);
        let started = Instant::now();
        sender.command("sync_now", json!({"id":id}))?;
        let unchanged = started.elapsed();
        assert_eq!(a.snapshots.load(Ordering::Relaxed), before.0 + 1);
        assert_eq!(b.snapshots.load(Ordering::Relaxed), before.1);
        println!(
            "tasks={total} snapshot_bytes={} one_way_ms={} unchanged_ms={} snapshots=1/0/0",
            a.bytes.load(Ordering::Relaxed) - before.2,
            transfer.as_millis(),
            unchanged.as_millis()
        );
    }
    Ok(())
}

#[test]
#[ignore = "needs an active IPv4 multicast interface"]
fn two_local_devices_discover_each_others_advertised_tcp_port() -> Result<()> {
    let tmp = TempDir::new()?;
    let first = Core::new(&tmp.path().join("first"))?;
    let second = Core::new(&tmp.path().join("second"))?;
    let a = Lan::start(&tmp.path().join("a-keys"), "0.0.0.0:0".parse()?, first)?;
    let b = Lan::start(&tmp.path().join("b-keys"), "0.0.0.0:0".parse()?, second)?;
    let endpoint_a = a.command("sync_status", json!({}))?;
    let endpoint_b = b.command("sync_status", json!({}))?;
    let seen = |device: &Lan, other: &Value| -> Result<bool> {
        let state = device.command("sync_status", json!({}))?;
        anyhow::ensure!(
            state["discovery_error"].is_null(),
            "{}",
            state["discovery_error"]
        );
        Ok(state["discovered"].as_array().unwrap().iter().any(|s| {
            s["id"] == other["device_id"]
                && s["endpoints"].as_array().unwrap().iter().any(|addr| {
                    addr.as_str()
                        .and_then(|a| a.parse::<std::net::SocketAddr>().ok())
                        .is_some_and(|a| Some(a.port() as u64) == other["port"].as_u64())
                })
        }))
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    loop {
        if seen(&a, &endpoint_b)? && seen(&b, &endpoint_a)? {
            break;
        }
        anyhow::ensure!(
            std::time::Instant::now() < deadline,
            "both services did not resolve over local multicast"
        );
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    assert!(
        a.command("sync_status", json!({}))?["peers"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(
        b.command("sync_status", json!({}))?["peers"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    println!(
        "mDNS resolved both distinct device IDs and bound TCP ports; both peer trust lists remain empty"
    );
    Ok(())
}
