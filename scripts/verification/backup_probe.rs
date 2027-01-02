// Built as an example in each temporary source tree by backup_cost.py.
use anyhow::Result;
use listcove_core::Workspace;
#[cfg(not(reviewed))]
use listcove_host::local_command as restore;
#[cfg(reviewed)]
use listcove_host::{backup::Checks, desktop_command as restore};
use serde_json::{Value, json};
use std::{fs, path::PathBuf, sync::Mutex, time::Instant};

fn phase(elapsed_ns: u128, mut action: Value) -> Value {
    action["elapsed_ns"] = json!(elapsed_ns);
    #[cfg(metered)]
    {
        action["meter"] = listcove_core::backup_meter::take();
    }
    action
}

#[cfg(all(reviewed, metered))]
fn cancel(
    checks: &Checks,
    db: &Mutex<Workspace>,
    root: &std::path::Path,
    request: &Value,
) -> Result<Value> {
    use listcove_core::backup_meter::bytes;
    std::thread::scope(|scope| {
        let reader = scope.spawn(|| checks.dispatch(db, root, "preview_backup", request));
        // Wait for actual progress. No delay or blocking hook in the reader.
        while bytes() < 65536 {
            assert!(!reader.is_finished(), "preview ended before cancellation");
            std::thread::yield_now();
        }
        let at_request = bytes();
        let start = Instant::now();
        let reply = checks.dispatch(db, root, "cancel_backup_preview", request)?;
        let ack = start.elapsed().as_nanos();
        let at_ack = bytes();
        let error = reader.join().unwrap().unwrap_err();
        let mut record = phase(
            start.elapsed().as_nanos(),
            json!({
                "op":"cancel", "ack_ns":ack, "bytes_at_request":at_request, "bytes_at_ack":at_ack
            }),
        );
        assert_eq!(reply["cancelled"], true);
        assert_eq!(error.to_string(), "backup_check_cancelled");
        db.lock().unwrap().require_fresh()?;
        assert!(!root.join("attachments").exists());
        record["fresh_without_attachments"] = json!(true);
        Ok(record)
    })
}

fn main() -> Result<()> {
    let args = std::env::args().collect::<Vec<_>>();
    if args[1] == "--ready" {
        return Ok(());
    }
    let work = PathBuf::from(&args[1]);
    let mode = args[2].as_str();
    let root = work.join("workspace");
    let selected = work.join("selected.lcb");
    let start = Instant::now();
    let ws = Workspace::open(&root)?;
    let writer = ws.writer_id().to_owned();
    let origin = ws.workspace_id()?;
    let before = ws.sync_heads()?;
    let db = Mutex::new(ws);
    let open_ns = start.elapsed().as_nanos();
    if mode == "warm" {
        db.lock().unwrap().command("workspace_meta", json!({}))?;
    }

    let mut phases = Vec::new();
    #[cfg(reviewed)]
    let checks = Checks::default();
    let owner = json!({
        "expected_workspace_id":origin,"expected_writer_id":writer,"path":selected
    });
    for attempt in 0..=usize::from(cfg!(reviewed) && mode == "changed") {
        if attempt == 1 {
            fs::rename(work.join("original.lcb"), &selected)?;
        }
        #[cfg(reviewed)]
        let request = {
            let mut args = owner.clone();
            #[cfg(metered)]
            if mode == "cancel" {
                args["check_id"] = json!(uuid::Uuid::new_v4());
                phases.push(cancel(&checks, &db, &root, &args)?);
            }
            args["check_id"] = json!(uuid::Uuid::new_v4());
            let start = Instant::now();
            let info = checks.dispatch(&db, &root, "preview_backup", &args)?;
            phases.push(phase(
                start.elapsed().as_nanos(),
                json!({
                    "op":"preview","sha256":info["sha256"],"bytes":info["bytes"]
                }),
            ));
            let mut request = owner.clone();
            request["expected_backup_sha256"] = info["sha256"].clone();
            request
        };
        #[cfg(not(reviewed))]
        let request = owner.clone();

        let swapped = mode == "changed" && attempt == 0;
        if swapped {
            fs::rename(work.join("other.lcb"), &selected)?;
        }
        let start = Instant::now();
        let mut guard = db.lock().unwrap();
        let locked = Instant::now();
        let result = restore(&mut guard, &root, "restore_backup", request);
        let lock_ns = locked.elapsed().as_nanos();
        drop(guard);
        phases.push(phase(
            start.elapsed().as_nanos(),
            json!({
                "op":"restore", "lock_ns":lock_ns,
                "error":result.as_ref().err().map(|e| e.to_string())
            }),
        ));
        #[cfg(reviewed)]
        if swapped {
            assert_eq!(result.unwrap_err().to_string(), "backup_changed");
            let ws = db.lock().unwrap();
            ws.require_fresh()?;
            assert_eq!(ws.sync_heads()?, before);
            assert_eq!(ws.workspace_id()?, origin);
            assert!(!root.join("attachments").exists());
            phases.last_mut().unwrap()["fresh_without_attachments"] = json!(true);
            continue;
        }
        assert_eq!(result?["writer_id"], writer);
    }

    drop(db);
    let mut ws = Workspace::open(&root)?;
    assert_eq!(ws.writer_id(), writer);
    assert_ne!(ws.sync_heads()?, before);
    let rows = ws.command("snapshot", json!({}))?;
    println!(
        "{}",
        json!({
            "open_ns":open_ns,"phases":phases,"workspace_id":ws.workspace_id()?,
            "revision":ws.sync_heads()?, "tasks":rows["tasks"].as_array().unwrap().len(),
            "lists":rows["lists"].as_array().unwrap().len(), "writer_id":writer
        })
    );
    Ok(())
}
