//! The renderer may lose contact before a write even reaches the lock. A
//! subsequent read alone cannot rule out that later write. Issue a one-shot
//! permit before dispatch and retire it under the same lock before re-reading.
//! No user content, history or persistent log is required.
use anyhow::{Context, Result, ensure};
use listcove_core::Workspace;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::Mutex,
    time::Instant,
};
use uuid::Uuid;

struct Permit {
    window: String,
    // Non-authorizing handle for one reload snapshot. A delayed reload
    // cannot retire operations that were not present when it started.
    marker: String,
    // A spent detail permit is never usable again. Until the renderer
    // acknowledges it, keep only the target and optional field name.
    spent: bool,
    field: Option<String>,
    workspace: String,
    op: String,
    id: Option<String>,
    destination: Option<String>,
    issued: Instant,
}

// Save dialogs can overlap in different windows. A slow request may
// arrive after a new save has already consumed its permit. Keep only a
// bounded, host-local sequence of destination hashes (not paths or results).
const OUTPUT_WINDOW: usize = 256;
#[derive(Default)]
struct OutputOrder {
    cursor: u64,
    recent: VecDeque<String>,
}
impl OutputOrder {
    fn unchanged(&self, since: Option<&str>, destination: &str) -> bool {
        let Some(distance) = since
            .and_then(|s| s.parse().ok())
            .and_then(|start| self.cursor.checked_sub(start))
        else {
            return false;
        };
        distance <= self.recent.len() as u64
            && !self
                .recent
                .iter()
                .rev()
                .take(distance as usize)
                .any(|d| d == destination)
    }
    fn record(&mut self, destination: String) -> Result<()> {
        self.cursor = self.cursor.checked_add(1).context("output_changed")?;
        if self.recent.len() == OUTPUT_WINDOW {
            self.recent.pop_front();
        }
        self.recent.push_back(destination);
        Ok(())
    }
}

#[derive(Default)]
pub struct Decisions {
    permits: Mutex<HashMap<Uuid, Permit>>,
    outputs: Mutex<OutputOrder>,
    // The empty slot before an import is different from an empty slot
    // after it has been closed. This is not a durable job or replay key.
    empty_slot: Mutex<Option<String>>,
}

fn output(op: &str) -> bool {
    matches!(op, "file_export" | "file_attachment" | "backup")
}

// File replacements target a directory entry. Resolve the parent, not
// a final symlink that will itself be replaced. Never retain paths in
// the permit table. Recheck the destination when consuming the permit.
fn destination(path: &str) -> Result<String> {
    let path = Path::new(path);
    let parent = path.parent().context("select a file")?;
    let name = path.file_name().context("select a file")?;
    let mut hash = Sha256::new();
    let parent = parent.canonicalize().unwrap_or_else(|_| parent.to_owned());
    hash.update(parent.as_os_str().as_encoded_bytes());
    hash.update([0]);
    #[cfg(target_os = "macos")]
    hash.update(
        icu_normalizer::ComposingNormalizer::new_nfc()
            .normalize(&name.to_string_lossy().to_lowercase())
            .as_bytes(),
    );
    #[cfg(windows)]
    hash.update(name.to_string_lossy().to_lowercase().as_bytes());
    #[cfg(not(any(windows, target_os = "macos")))]
    hash.update(name.as_encoded_bytes());
    Ok(format!("{:x}", hash.finalize()))
}

fn guarded(op: &str) -> bool {
    output(op)
        || detail(op)
        || matches!(
            op,
            "update_task"
                | "set_task_completed"
                | "restore_task"
                | "save_view"
                | "reorder"
                | "delete_tag"
                | "delete_group"
                | "delete_list"
                | "rename_tag"
                | "rename_group"
                | "rename_list"
                | "resolve_category"
                | "prepare_import"
                | "finish_import"
                | "restore_backup"
        )
}

fn detail(op: &str) -> bool {
    matches!(
        op,
        "delete_task"
            | "restore_field"
            | "set_recurrence"
            | "generate_occurrences"
            | "add_step"
            | "set_step"
            | "remove_step"
            | "resolve_step"
            | "add_attachment"
            | "remove_attachment"
    )
}

impl Decisions {
    fn output_order(&self) -> Result<std::sync::MutexGuard<'_, OutputOrder>> {
        self.outputs
            .lock()
            .map_err(|_| anyhow::anyhow!("restart the workspace host"))
    }

    fn pending(&self) -> Result<std::sync::MutexGuard<'_, HashMap<Uuid, Permit>>> {
        self.permits
            .lock()
            .map_err(|_| anyhow::anyhow!("restart the workspace host"))
    }

    fn start(&self, db: &Workspace, window: &str, input: Value) -> Result<Value> {
        let markers: HashSet<String> = serde_json::from_value(input["markers"].clone())?;
        let workspace = db.workspace_id()?;
        let mut checks = vec![];
        let mut retired = 0;
        self.pending()?.retain(|ticket, item| {
            if item.window != window || !markers.contains(&item.marker) {
                return true;
            }
            if !item.spent {
                retired += 1;
                return false;
            }
            if item.workspace != workspace {
                return false;
            }
            checks.push(json!({
                "action":item.op, "id":item.id, "field":item.field,
                "expected_workspace_id":workspace,"expected_writer_id":db.writer_id(),
                "ticket":ticket.to_string()
            }));
            true
        });
        Ok(json!({"retired":retired,"checks":checks}))
    }

    /// Call with the workspace lock held continuously through execution.
    /// A lost reserve reply can leave a short-lived unused permit only.
    pub fn dispatch(
        &self,
        db: &mut Workspace,
        window: &str,
        op: &str,
        input: Value,
        ticket: Option<&str>,
        run: impl FnOnce(&mut Workspace, Value) -> Result<Value>,
    ) -> Result<Value> {
        if op == "output_checkpoint" {
            return Ok(json!({"since":self.output_order()?.cursor.to_string()}));
        }
        if op == "window_checkpoint" {
            let pending = self.pending()?;
            let markers: Vec<_> = pending
                .values()
                .filter(|item| item.window == window)
                .map(|item| &item.marker)
                .collect();
            return Ok(json!({"markers":markers}));
        }
        if op == "begin_window" {
            return self.start(db, window, input);
        }
        if op == "acknowledge_action" {
            let token = ticket
                .and_then(|s| Uuid::parse_str(s).ok())
                .context("invalid_field: ticket")?;
            let mut pending = self.pending()?;
            if let Some(item) = pending.get(&token) {
                ensure!(item.spent && item.window == window, "action_changed");
                pending.remove(&token);
            }
            return Ok(Value::Null);
        }
        // Supplying an existing job ID reads that job only. It cannot
        // create one, including after another window closes the old job.
        if op == "prepare_import" && input.get("job_id").is_some_and(Value::is_string) {
            return run(db, input);
        }
        if op == "check_import" && input["observe_empty"] == true {
            let job = run(db, input)?;
            if !job.is_null() {
                return Ok(job);
            }
            let mut slot = self
                .empty_slot
                .lock()
                .map_err(|_| anyhow::anyhow!("restart the workspace host"))?;
            return Ok(json!({"empty_slot":slot.get_or_insert_with(||Uuid::new_v4().to_string())}));
        }
        let preparing = op == "reserve_action";
        let retiring = op == "retire_action";
        if !preparing && !retiring && !guarded(op) {
            return run(db, input);
        }
        let wid = db.workspace_id()?;
        ensure!(
            input["expected_writer_id"] == db.writer_id(),
            "workspace_changed"
        );
        let target = if preparing || retiring {
            input["action"]
                .as_str()
                .filter(|s| guarded(s))
                .context("invalid_field: action")?
        } else {
            op
        };
        // After successful adoption the previous workspace ID is gone. Only
        // the same installation may ask which workspace is now active.
        let restore = target == "restore_backup";
        let expected = input["expected_workspace_id"]
            .as_str()
            .context("workspace_changed")?;
        ensure!(
            wid == expected || (restore && retiring),
            "workspace_changed"
        );
        let mut entry = None;
        let destination_id;
        let id = if output(target) {
            let key = if preparing || retiring { "id" } else { "path" };
            let path = input[key].as_str().context("invalid_field: path")?;
            // Conflict checking may conservatively combine aliases. Admission
            // still requires the exact path the user originally chose.
            destination_id = format!("{:x}", Sha256::digest(path.as_bytes()));
            if !retiring {
                entry = Some(destination(path)?);
            }
            Some(destination_id.as_str())
        } else if restore {
            None
        } else {
            let key = match op {
                "save_view" | "reorder" => "list_id",
                "prepare_import" => "digest",
                "finish_import" => "job_id",
                _ => "id",
            };
            Some(input[key].as_str().context("invalid_field: id")?)
        };
        let mut pending = self.pending()?;
        if preparing {
            pending.retain(|_, item| item.spent || item.issued.elapsed().as_secs() < 300);
            // All three producers compete for the same destination, even
            // across windows. Unrelated destinations remain independent.
            if let Some(destination) = entry.as_deref() {
                ensure!(
                    !pending.values().any(|item| output(&item.op)
                        && item.workspace == wid
                        && item.destination == entry),
                    "output_pending"
                );
                ensure!(
                    self.output_order()?
                        .unchanged(input["since"].as_str(), destination),
                    "output_changed"
                );
            }
            ensure!(pending.len() < 256, "pending_action_limit");
            let token = Uuid::new_v4();
            pending.insert(
                token,
                Permit {
                    window: window.to_owned(),
                    marker: Uuid::new_v4().to_string(),
                    spent: false,
                    field: None,
                    workspace: wid,
                    op: target.to_owned(),
                    id: id.map(String::from),
                    destination: entry,
                    issued: Instant::now(),
                },
            );
            return Ok(json!({"ticket":token.to_string(),"review":detail(target)}));
        }
        let token = ticket
            .and_then(|s| Uuid::parse_str(s).ok())
            .context("invalid_field: ticket")?;
        if let Some(item) = pending.get(&token) {
            ensure!(
                item.window == window
                    && item.workspace == expected
                    && item.op == target
                    && item.id.as_deref() == id,
                "action_changed"
            );
            if !item.spent {
                let live = item.issued.elapsed().as_secs() < 300;
                let mut permit = pending.remove(&token).unwrap();
                ensure!(retiring || live, "action_expired");
                ensure!(retiring || permit.destination == entry, "action_changed");
                if !retiring && detail(op) {
                    drop(pending);
                    if op == "restore_field" {
                        permit.field = input["field"].as_str().map(str::to_owned);
                    }
                    let result = run(db, input)?;
                    permit.spent = true;
                    // The write has committed. A failed bookkeeping step
                    // must never turn it into a reported refusal.
                    if let Ok(mut pending) = self.pending() {
                        pending.insert(token, permit);
                    }
                    return Ok(result);
                }
            } else {
                ensure!(retiring, "action_expired");
            }
        } else {
            ensure!(retiring, "action_expired");
        }
        drop(pending);
        if retiring {
            if restore {
                let fresh = match db.require_fresh() {
                    Ok(()) => true,
                    Err(e) if e.to_string() == "restore_requires_fresh_workspace" => false,
                    Err(e) => return Err(e),
                };
                return Ok(json!({"workspace_id":wid,"writer_id":db.writer_id(),"fresh":fresh}));
            }
            return Ok(json!({"id":input["id"]}));
        }
        // Even a flush error can follow replacement. A later choice must
        // review the file again if a competing write reached execution.
        if let Some(destination) = entry {
            self.output_order()?.record(destination)?;
        }
        if matches!(op, "prepare_import" | "finish_import") {
            let mut slot = self
                .empty_slot
                .lock()
                .map_err(|_| anyhow::anyhow!("restart the workspace host"))?;
            if op == "prepare_import" {
                ensure!(
                    slot.is_some() && input["expected_empty"].as_str() == slot.as_deref(),
                    "import_job_changed"
                );
                let result = run(db, input)?;
                *slot = None;
                return Ok(result);
            }
            run(db, input)?;
            *slot = Some(Uuid::new_v4().to_string());
            return Ok(json!({"empty_slot":*slot}));
        }
        run(db, input)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn file_permits_bind_exact_choices_and_exclude_competing_replacements() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut db = Workspace::open(dir.path())?;
        let mut reserve = json!({"expected_workspace_id":db.workspace_id()?,"expected_writer_id":db.writer_id(),"id":dir.path().join("é.json"),"action":"file_export"});
        let decisions = Decisions::default();
        let mut run = |window: &str, op: &str, input, ticket: Option<&str>| {
            decisions.dispatch(&mut db, window, op, input, ticket, |_, _| {
                Ok(json!("written"))
            })
        };
        reserve["since"] = run("one", "output_checkpoint", json!({}), None)?["since"].clone();
        let a = run("one", "reserve_action", reserve.clone(), None)?;
        let token = a["ticket"].as_str();
        std::fs::create_dir(dir.path().join("sub"))?;
        let mut other = reserve.clone();
        other["action"] = json!("backup");
        other["id"] = json!(dir.path().join("sub/../é.json"));
        assert_eq!(
            run("two", "reserve_action", other.clone(), None)
                .unwrap_err()
                .to_string(),
            "output_pending"
        );
        #[cfg(target_os = "macos")]
        {
            other["id"] = json!(dir.path().join("E\u{301}.JSON"));
            assert_eq!(
                run("two", "reserve_action", other.clone(), None)
                    .unwrap_err()
                    .to_string(),
                "output_pending"
            );
        }
        other["id"] = json!(dir.path().join("other.json"));
        run("two", "reserve_action", other.clone(), None)?;
        let mut request = reserve.clone();
        request["path"] = other["id"].clone();
        assert!(run("one", "file_export", request.clone(), token).is_err());
        request["path"] = reserve["id"].clone();
        assert!(run("two", "file_export", request.clone(), token).is_err());
        run("one", "retire_action", reserve.clone(), token)?;
        assert!(run("one", "file_export", request.clone(), token).is_err());
        reserve["action"] = json!("file_attachment");
        let b = run("two", "reserve_action", reserve.clone(), None)?;
        assert_eq!(
            run(
                "two",
                "file_attachment",
                request.clone(),
                b["ticket"].as_str()
            )?,
            "written"
        );
        assert!(run("two", "file_attachment", request, b["ticket"].as_str()).is_err());
        assert_eq!(
            run("one", "reserve_action", reserve.clone(), None)
                .unwrap_err()
                .to_string(),
            "output_changed"
        );
        reserve["since"] = run("one", "output_checkpoint", json!({}), None)?["since"].clone();
        run("one", "reserve_action", reserve, None)?;
        Ok(())
    }

    #[test]
    fn stale_output_positions_do_not_authorize_an_unverifiable_replacement() -> Result<()> {
        let mut order = OutputOrder::default();
        for _ in 0..OUTPUT_WINDOW {
            order.record("other".into())?;
        }
        assert!(order.unchanged(Some("0"), "target"));
        assert!(!order.unchanged(Some("0"), "other"));
        order.record("other".into())?;
        assert!(!order.unchanged(Some("0"), "target"));
        assert!(order.unchanged(Some("1"), "target"));
        assert!(!order.unchanged(None, "target"));
        assert!(!order.unchanged(Some("999"), "target"));
        Ok(())
    }

    #[test]
    fn retiring_under_the_writer_lock_excludes_late_delivery_without_revoking_other_decisions()
    -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut db = Workspace::open(dir.path())?;
        let task = db.command("save_task", json!({"task":{"title":"Delete once"}}))?;
        let inbox=db.command("get_task",json!({"id":task["id"],"include_list":true}))?["active_list"]["name"].clone();
        let owner = json!({"expected_workspace_id":db.workspace_id()?,"expected_writer_id":db.writer_id(),"id":task["id"]});
        let decisions = Decisions::default();
        let mut action = owner.clone();
        action["action"] = json!("delete_task");
        let mut request = owner;
        request["expected_version"] = task["version"].clone();
        request["expected_list_name"] = inbox.clone();
        request["expected_lists"] = json!({"lang":"en","items":{"inbox":{"name":inbox}}});
        let mut run = |op: &str, input, ticket: Option<&str>| {
            decisions.dispatch(&mut db, "first", op, input, ticket, |ws, input| {
                crate::desktop_command(ws, dir.path(), op, input)
            })
        };
        let a = run("reserve_action", action.clone(), None)?;
        let b = run("reserve_action", action.clone(), None)?;
        assert_ne!(a, b);
        for field in [
            "expected_workspace_id",
            "expected_writer_id",
            "id",
            "action",
        ] {
            let mut wrong = action.clone();
            wrong[field] = json!("wrong");
            assert!(run("retire_action", wrong, b["ticket"].as_str()).is_err());
        }
        for _ in 0..2 {
            assert_eq!(
                run("retire_action", action.clone(), a["ticket"].as_str())?["id"],
                task["id"]
            );
        }
        assert_eq!(
            run("delete_task", request.clone(), a["ticket"].as_str())
                .unwrap_err()
                .to_string(),
            "action_expired"
        );
        let expired = run("reserve_action", action.clone(), None)?;
        decisions
            .permits
            .lock()
            .unwrap()
            .get_mut(&Uuid::parse_str(expired["ticket"].as_str().unwrap())?)
            .unwrap()
            .issued -= Duration::from_secs(301);
        assert_eq!(
            run("delete_task", request.clone(), expired["ticket"].as_str())
                .unwrap_err()
                .to_string(),
            "action_expired"
        );
        assert!(run("delete_task", request.clone(), None).is_err());
        let accepted = run("delete_task", request.clone(), b["ticket"].as_str())?;
        assert_eq!(accepted["deleted"], true);
        assert!(run("delete_task", request, b["ticket"].as_str()).is_err());
        assert_eq!(
            run("retire_action", action, b["ticket"].as_str())?["id"],
            task["id"]
        );
        run("acknowledge_action", json!({}), b["ticket"].as_str())?;
        let history = db.command("history", json!({"id":task["id"]}))?;
        assert_eq!(history["events"].as_array().unwrap().len(), 2);
        assert!(decisions.permits.lock().unwrap().is_empty());
        Ok(())
    }
}
