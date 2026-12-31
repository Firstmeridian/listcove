//! The renderer may lose contact before a write even reaches the lock. A
//! subsequent read alone cannot rule out that later write. Issue a one-shot
//! permit before dispatch and retire it under the same lock before re-reading.
//! No user content, history or persistent log is required.
use anyhow::{Context, Result, ensure};
use listcove_core::Workspace;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Mutex, time::Instant};
use uuid::Uuid;

struct Permit {
    window: String,
    workspace: String,
    op: String,
    id: Option<String>,
    issued: Instant,
}

#[derive(Default)]
pub struct Decisions(Mutex<HashMap<Uuid, Permit>>);

fn guarded(op: &str) -> bool {
    matches!(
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
            | "delete_task"
            | "restore_field"
            | "generate_occurrences"
            | "add_step"
            | "set_step"
            | "remove_step"
            | "resolve_step"
            | "add_attachment"
            | "remove_attachment"
            | "set_recurrence"
            | "restore_backup"
    )
}

impl Decisions {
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
        // A renderer reload does not stop a request already in transit.
        // A new document opens under the writer lock before reading any
        // workspace data. Disarm only its own window's unspent permits.
        if op == "begin_window" {
            let mut pending = self
                .0
                .lock()
                .map_err(|_| anyhow::anyhow!("restart the workspace host"))?;
            let before = pending.len();
            pending.retain(|_, item| item.window != window);
            return Ok(json!({"retired":before-pending.len()}));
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
        let id = if restore {
            None
        } else if !preparing && !retiring && matches!(op, "save_view" | "reorder") {
            Some(
                input["list_id"]
                    .as_str()
                    .context("invalid_field: list_id")?,
            )
        } else {
            Some(input["id"].as_str().context("invalid_field: id")?)
        };
        let mut pending = self
            .0
            .lock()
            .map_err(|_| anyhow::anyhow!("restart the workspace host"))?;
        if preparing {
            pending.retain(|_, item| item.issued.elapsed().as_secs() < 300);
            ensure!(pending.len() < 256, "pending_action_limit");
            let token = Uuid::new_v4();
            pending.insert(
                token,
                Permit {
                    window: window.to_owned(),
                    workspace: wid,
                    op: target.to_owned(),
                    id: id.map(String::from),
                    issued: Instant::now(),
                },
            );
            return Ok(json!({"ticket":token.to_string()}));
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
            let live = item.issued.elapsed().as_secs() < 300;
            pending.remove(&token);
            ensure!(retiring || live, "action_expired");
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
            return Ok(json!({"id":id}));
        }
        run(db, input)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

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
            .0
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
        let history = db.command("history", json!({"id":task["id"]}))?;
        assert_eq!(history["events"].as_array().unwrap().len(), 2);
        assert!(decisions.0.lock().unwrap().is_empty());
        Ok(())
    }
}
