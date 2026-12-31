//! A preview belongs to one selection on one local host. Release the writer
//! lock while reading, then verify that the target can still be initialized.
use anyhow::{Context, Result, ensure};
use listcove_core::Workspace;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use uuid::Uuid;

#[derive(Clone, Hash, Eq, PartialEq)]
struct Selection {
    workspace: String,
    writer: String,
    id: Uuid,
}

#[derive(Default)]
pub struct Checks {
    active: Mutex<HashMap<Selection, Arc<AtomicBool>>>,
}

impl Checks {
    pub fn dispatch(
        &self,
        db: &Mutex<Workspace>,
        root: &Path,
        op: &str,
        input: &Value,
    ) -> Result<Value> {
        self.run(db, op, input, |cancelled| {
            let path = Path::new(input["path"].as_str().context("choose a file")?);
            crate::files::outside_workspace(path, root)?;
            Workspace::preview_backup(path, || cancelled.load(Ordering::Relaxed))
        })
    }

    fn run(
        &self,
        db: &Mutex<Workspace>,
        op: &str,
        input: &Value,
        read: impl FnOnce(&AtomicBool) -> Result<Value>,
    ) -> Result<Value> {
        let workspace = input["expected_workspace_id"]
            .as_str()
            .context("workspace_changed")?;
        let writer = input["expected_writer_id"]
            .as_str()
            .context("workspace_changed")?;
        let owner = || {
            let ws = db
                .lock()
                .map_err(|_| anyhow::anyhow!("restart the workspace host"))?;
            ensure!(
                workspace == ws.workspace_id()? && writer == ws.writer_id(),
                "workspace_changed"
            );
            Ok::<_, anyhow::Error>(ws)
        };
        let checks = || {
            self.active
                .lock()
                .map_err(|_| anyhow::anyhow!("restart the workspace host"))
        };
        let ws = owner()?;
        let id = input["check_id"]
            .as_str()
            .and_then(|s| Uuid::parse_str(s).ok())
            .context("invalid_field: check_id")?;
        let key = Selection {
            workspace: workspace.to_owned(),
            writer: writer.to_owned(),
            id,
        };
        if op == "cancel_backup_preview" {
            let active = checks()?;
            let check = active.get(&key);
            if let Some(flag) = check {
                flag.store(true, Ordering::Relaxed);
            }
            return Ok(json!({"cancelled":check.is_some()}));
        }
        ensure!(op == "preview_backup", "unknown backup operation");
        ws.require_fresh()?;
        let cancelled = Arc::new(AtomicBool::new(false));
        {
            let mut active = checks()?;
            ensure!(!active.contains_key(&key), "invalid_field: check_id");
            active.insert(key.clone(), cancelled.clone());
        }
        drop(ws);

        let result = read(&cancelled);
        // Serialize retirement with cancellation. Always retire the ID, even
        // on a read error, a workspace switch or a poisoned writer lock.
        let current = owner();
        checks()?.remove(&key);
        ensure!(!cancelled.load(Ordering::Relaxed), "backup_check_cancelled");
        current?.require_fresh()?;
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::Cell, fs};

    #[test]
    fn cancellation_stops_the_selected_read_and_never_blocks_reselection() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("fresh");
        let source = Workspace::open(dir.path().join("other").as_path())?;
        let selected = dir.path().join("selected");
        let mut bytes = source.sync_snapshot()?;
        bytes.resize(256 * 1024, b' ');
        fs::write(&selected, &bytes)?;
        let ws = Workspace::open(&root)?;
        let input = json!({
            "expected_workspace_id":ws.workspace_id()?,"expected_writer_id":ws.writer_id(),
            "check_id":Uuid::new_v4(),"path":selected
        });
        let mut other = input.clone();
        other["check_id"] = json!(Uuid::new_v4());
        let db = Mutex::new(ws);
        let checks = Checks::default();
        let polls = Cell::new(0);
        let result = checks.run(&db, "preview_backup", &input, |flag| {
            assert!(db.try_lock().is_ok());
            Workspace::preview_backup(&selected, || {
                polls.set(polls.get() + 1);
                if polls.get() == 2 {
                    let cancel = |request| {
                        checks
                            .dispatch(&db, &root, "cancel_backup_preview", request)
                            .unwrap()["cancelled"]
                            .as_bool()
                            .unwrap()
                    };
                    assert!(!cancel(&other));
                    assert!(!flag.load(Ordering::Relaxed));
                    assert!(cancel(&input));
                }
                flag.load(Ordering::Relaxed)
            })
        });
        assert_eq!(result.unwrap_err().to_string(), "backup_check_cancelled");
        assert_eq!(polls.get(), 2);
        assert!(checks.active.lock().unwrap().is_empty());
        let info = checks.dispatch(&db, &root, "preview_backup", &other)?;
        assert_eq!(info["bytes"], bytes.len());
        assert_eq!(info["declared_workspace_id"], source.workspace_id()?);
        assert!(!root.join("attachments").exists());
        db.lock().unwrap().require_fresh()
    }

    #[test]
    fn a_write_or_adoption_while_reading_cannot_return_a_ready_preview() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut source = Workspace::open(&dir.path().join("source"))?;
        let row = source.command("save_task", json!({"task":{"title":"Keep it"}}))?;
        let selected = dir.path().join("selected");
        source.command("backup", json!({"path":selected}))?;
        for switch in [false, true] {
            let root = dir.path().join(if switch { "switch" } else { "write" });
            let ws = Workspace::open(&root)?;
            let input = json!({"expected_workspace_id":ws.workspace_id()?,"expected_writer_id":ws.writer_id(),
                "check_id":Uuid::new_v4(),"path":selected});
            let db = Mutex::new(ws);
            let checks = Checks::default();
            let result = checks.run(&db, "preview_backup", &input, |_| {
                let preview = Workspace::preview_backup(&selected, || false)?;
                let mut ws = db.try_lock().expect("preview must not hold the writer");
                if switch {
                    ws.join_workspace(&source.workspace_id()?, &source.sync_snapshot()?)?;
                } else {
                    ws.command("save_task", json!({"task":{"title":"Already here"}}))?;
                }
                Ok(preview)
            });
            assert_eq!(
                result.unwrap_err().to_string(),
                if switch {
                    "workspace_changed"
                } else {
                    "restore_requires_fresh_workspace"
                }
            );
            assert!(checks.active.lock().unwrap().is_empty());
            drop(db);
            let mut reopened = Workspace::open(&root)?;
            if switch {
                assert_eq!(reopened.command("get_task", json!({"id":row["id"]}))?, row);
            } else {
                assert_eq!(
                    reopened.command("snapshot", json!({}))?["tasks"][0]["title"],
                    "Already here"
                );
            }
        }
        Ok(())
    }
}
