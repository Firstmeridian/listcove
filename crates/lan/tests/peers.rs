// Two separately persisted device identities and TLS listeners in the same process.
// A minimal durable replica allows deterministic commit faults at the protocol boundary.
use anyhow::{Result, ensure};
use listcove_lan::{Lan, Replica, SnapshotFormat};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    fs,
    io::Read,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use tempfile::TempDir;

struct Disk {
    file: PathBuf,
    doc: Mutex<(String, BTreeSet<String>)>,
    fail: AtomicBool,
}
impl Disk {
    fn new(root: &Path, name: &str) -> Self {
        let file = root.join(format!("{name}.json"));
        let data = (name.to_owned(), BTreeSet::<String>::new());
        fs::write(&file, serde_json::to_vec(&data).unwrap()).unwrap();
        Self {
            doc: Mutex::new(data),
            file,
            fail: AtomicBool::new(false),
        }
    }
    fn insert(&self, item: &str) {
        let mut doc = self.doc.lock().unwrap();
        doc.1.insert(item.to_owned());
        fs::write(&self.file, serde_json::to_vec(&*doc).unwrap()).unwrap();
    }
    fn read_disk(&self) -> (String, BTreeSet<String>) {
        let _lock = self.doc.lock().unwrap();
        serde_json::from_slice(&fs::read(&self.file).unwrap()).unwrap()
    }
    fn commit(&self, input: &mut dyn Read, join: Option<&str>) -> Result<()> {
        let (remote, items): (String, BTreeSet<String>) = serde_json::from_reader(input)?;
        let mut doc = self.doc.lock().unwrap();
        if let Some(id) = join {
            ensure!(
                remote == id && doc.1.is_empty(),
                "workspace contains local edits"
            )
        } else {
            ensure!(doc.0 == remote, "workspace mismatch")
        }
        let next = (
            remote,
            doc.1.union(&items).cloned().collect::<BTreeSet<_>>(),
        );
        ensure!(!self.fail.load(Ordering::Acquire), "storage fault");
        fs::write(&self.file, serde_json::to_vec(&next)?)?;
        *doc = next;
        Ok(())
    }
}
impl Replica for Disk {
    fn workspace_id(&self) -> Result<String> {
        Ok(self.doc.lock().unwrap().0.clone())
    }
    fn heads(&self) -> Result<String> {
        Ok(serde_json::to_string(&*self.doc.lock().unwrap())?)
    }
    fn snapshot(&self, _: SnapshotFormat, out: &mut fs::File) -> Result<String> {
        let doc = self.doc.lock().unwrap();
        serde_json::to_writer(out, &*doc)?;
        Ok(serde_json::to_string(&*doc)?)
    }
    fn merge(&self, v: &mut dyn Read) -> Result<()> {
        self.commit(v, None)
    }
    fn join(&self, id: &str, v: &mut dyn Read) -> Result<()> {
        self.commit(v, Some(id))
    }
}
fn start(path: &Path, disk: &Arc<Disk>, addr: Option<SocketAddr>) -> Result<Lan> {
    let lan = Lan::start(path, addr.unwrap_or("127.0.0.1:0".parse()?), disk.clone())?;
    lan.command("sync_auto", json!({"enabled":false}))?;
    Ok(lan)
}
fn status(lan: &Lan) -> Result<Value> {
    lan.command("sync_status", json!({}))
}

#[test]
fn interrupted_confirm_offline_commits_restart_replay_and_revocation() -> Result<()> {
    let tmp = TempDir::new()?;
    let ad = Arc::new(Disk::new(tmp.path(), "A"));
    let bd = Arc::new(Disk::new(tmp.path(), "B"));
    let cd = Arc::new(Disk::new(tmp.path(), "C"));
    ad.insert("initial");
    let a_dir = tmp.path().join("a-keys");
    let b_dir = tmp.path().join("b-keys");
    let a = start(&a_dir, &ad, None)?;
    let b = start(&b_dir, &bd, None)?;
    let c = start(&tmp.path().join("c-keys"), &cd, None)?;
    let invite = a.command("sync_invite", json!({}))?;
    let mut args =
        json!({"invitation":invite["invitation"],"expected_workspace_id":bd.workspace_id()?});
    assert_eq!(b.command("sync_join", args.clone())?["status"], "pending");
    {
        let mut stolen = args.clone();
        stolen["expected_workspace_id"] = json!(cd.workspace_id()?);
        assert!(c.command("sync_join", stolen).is_err());
    }
    let pending = &status(&a)?["pending"][0];
    a.command(
        "sync_confirm",
        json!({"id":pending["id"],"session":pending["session"]}),
    )?;
    // Lose the confirmation response: restart the inviter after its trust write.
    drop(a);
    let a = start(&a_dir, &ad, None)?;
    args["endpoint"] = status(&a)?["endpoint"].clone();
    assert_eq!(b.command("sync_join", args.clone())?["status"], "paired");
    assert_eq!(bd.read_disk(), ad.read_disk());
    {
        let mut stolen = args.clone();
        stolen["expected_workspace_id"] = json!(cd.workspace_id()?);
        assert!(c.command("sync_join", stolen).is_err());
    }
    let aid = status(&a)?["device_id"].clone();
    let bid = status(&b)?["device_id"].clone();
    ad.insert("offline-A");
    bd.insert("offline-B");
    bd.fail.store(true, Ordering::Release);
    assert!(a.command("sync_now", json!({"id":bid})).is_err());
    assert_eq!(status(&a)?["peers"][0]["state"], "unreachable");
    assert!(!bd.read_disk().1.contains("offline-A"));
    assert!(!ad.read_disk().1.contains("offline-B"));
    bd.fail.store(false, Ordering::Release);
    a.command("sync_now", json!({"id":bid}))?;
    b.command("sync_now", json!({"id":aid}))?;
    assert_eq!(ad.read_disk(), bd.read_disk());
    assert_eq!(ad.read_disk().1.len(), 3);
    let next_port = std::net::TcpListener::bind("127.0.0.1:0")?;
    let new_addr = next_port.local_addr()?;
    drop(b);
    drop(next_port);
    let b = start(&b_dir, &bd, Some(new_addr))?;
    // OS-assigned port change uses the saved identity with a new endpoint.
    a.command(
        "sync_now",
        json!({"id":bid,"endpoint":status(&b)?["endpoint"]}),
    )?;
    assert_eq!(status(&a)?["peers"][0]["state"], "synced");
    ad.insert("automatic change");
    a.command("sync_auto", json!({"enabled":true}))?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(6);
    while !bd.read_disk().1.contains("automatic change") && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(bd.read_disk().1.contains("automatic change"));
    // Wait for the receiver to report the final durable acknowledgement as well.
    while status(&b)?["peers"][0]["state"] != "synced" && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    assert_eq!(status(&b)?["peers"][0]["state"], "synced");
    a.command("sync_auto", json!({"enabled":false}))?;
    // C now genuinely trusts A too. Connecting to a live, eligible TLS server
    // under B's saved identity must still fail; connecting to C as C must work.
    let mut second_invite = a.command("sync_invite", json!({}))?;
    second_invite["expected_workspace_id"] = json!(cd.workspace_id()?);
    c.command("sync_join", second_invite.clone())?;
    a.command("sync_confirm", status(&a)?["pending"][0].clone())?;
    c.command("sync_join", second_invite)?;
    let c_status = status(&c)?;
    assert!(
        a.command(
            "sync_now",
            json!({"id":bid,"endpoint":c_status["endpoint"]})
        )
        .is_err()
    );
    a.command(
        "sync_now",
        json!({"id":c_status["device_id"],"endpoint":c_status["endpoint"]}),
    )?;
    a.command("sync_remove", json!({"id":bid}))?;
    assert!(b.command("sync_now", json!({"id":aid})).is_err());
    args["expected_workspace_id"] = json!(bd.workspace_id()?);
    assert!(b.command("sync_join", args).is_err());
    assert_eq!(ad.read_disk(), bd.read_disk());
    drop(b);
    fs::rename(
        b_dir.join("device-key.json"),
        b_dir.join("old-test-device.json"),
    )?;
    let replacement = start(&b_dir, &bd, None)?;
    assert_ne!(status(&replacement)?["device_id"], bid);
    assert!(
        status(&replacement)?["peers"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    Ok(())
}

#[test]
fn nonempty_independent_workspace_survives_attempted_join() -> Result<()> {
    let tmp = TempDir::new()?;
    let ad = Arc::new(Disk::new(tmp.path(), "A"));
    let bd = Arc::new(Disk::new(tmp.path(), "B"));
    ad.insert("A only");
    bd.insert("B only");
    let a = start(&tmp.path().join("a"), &ad, None)?;
    let b = start(&tmp.path().join("b"), &bd, None)?;
    let invite = a.command("sync_invite", json!({}))?;
    let args =
        json!({"invitation":invite["invitation"],"expected_workspace_id":bd.workspace_id()?});
    b.command("sync_join", args.clone())?;
    let pending = &status(&a)?["pending"][0];
    a.command("sync_confirm", pending.clone())?;
    assert!(b.command("sync_join", args).is_err());
    assert_eq!(bd.read_disk().1, BTreeSet::from(["B only".to_owned()]));
    assert!(status(&b)?["peers"].as_array().unwrap().is_empty());
    Ok(())
}
