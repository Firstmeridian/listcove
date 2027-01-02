//! Preconditions attached to decisions made in a desktop view. They are
//! checked against the current projection by the single writer, not persisted
//! with the operation or included in its idempotency fingerprint.
use anyhow::{Context, Result, ensure};
use listcove_core::Workspace;
use serde_json::{Map, Value};
use std::collections::HashSet;

#[derive(Default)]
pub(crate) struct Evidence {
    lists: Option<Value>,
    category: Option<Value>,
    tags: Option<Value>,
    row: Option<Value>,
    desktop: bool,
}

impl Evidence {
    pub(crate) fn extract(fields: &mut Map<String, Value>, desktop: bool) -> Self {
        Self {
            lists: fields.remove("expected_lists"),
            category: fields.remove("expected_category"),
            tags: fields.remove("expected_tags"),
            row: if desktop {
                fields.remove("expected_row")
            } else {
                None
            },
            desktop,
        }
    }

    /// A successful, matching receipt has precedence over all of these checks.
    pub(crate) fn check(&self, db: &Workspace, op: &str, input: &Value) -> Result<Option<String>> {
        if self.desktop {
            self.require_basis(op, input)?;
        }
        if self.desktop || self.category.is_some() {
            match op {
                "rename_group" | "delete_group" | "rename_tag" | "delete_tag" => {
                    db.check_catalog_target(op, input, self.category.as_ref())?;
                }
                "resolve_category" if input["kind"] != "list" => {
                    db.check_catalog_target(op, input, self.category.as_ref())?;
                }
                _ => ensure!(self.category.is_none(), "invalid_field: expected_category"),
            }
        }
        if op == "save_task" && (self.desktop || self.tags.is_some()) {
            let task = &input["task"];
            // 'tag_ids' is an explicit-ID create interface, never a picker edit.
            ensure!(task.get("tag_ids").is_none(), "invalid_field: tag_ids");
            let mut changed = HashSet::new();
            for field in ["add_tags", "remove_tags"] {
                if let Some(ids) = task.get(field) {
                    for id in ids.as_array().context("invalid_field: tag changes")? {
                        ensure!(
                            changed.insert(id.as_str().context("invalid_field: tag id")?),
                            "invalid_field: duplicate tag change"
                        );
                    }
                }
            }
            if !changed.is_empty() || self.tags.is_some() {
                let tags = self.tags.as_ref().context("invalid_field: expected_tags")?;
                let entries = tags.as_object().context("invalid_field: expected_tags")?;
                ensure!(
                    entries.len() == changed.len()
                        && changed.iter().all(|id| entries.contains_key(*id)),
                    "invalid_field: expected_tags"
                );
                if !changed.is_empty() {
                    db.verify_tag_labels(tags)?;
                }
            }
        } else if op == "restore_field"
            && input["field"] == "tag_ids"
            && (self.desktop || self.tags.is_some())
        {
            db.verify_restore_tags(
                input,
                self.tags.as_ref().context("invalid_field: expected_tags")?,
            )?;
        } else {
            ensure!(self.tags.is_none(), "invalid_field: expected_tags");
        }
        let version = if let Some(expected) = &self.lists {
            db.check_list_labels(op, input, expected)?
        } else {
            None
        };
        if let Some(row) = &self.row {
            db.check_row_identity(input, row)?;
        }
        Ok(version)
    }

    // Explicit null is meaningful for an unassigned task, no shared order yet,
    // and a deliberate move out of a group. Missing is not evidence of absence.
    fn require_basis(&self, op: &str, input: &Value) -> Result<()> {
        let require = |key: &str| {
            ensure!(input.get(key).is_some(), "invalid_field: {key}");
            Ok::<_, anyhow::Error>(())
        };
        let row_action = matches!(
            op,
            "update_task" | "restore_task" | "set_task_completed" | "check_task_selection"
        );
        ensure!(
            row_action == self.row.is_some(),
            "invalid_field: expected_row"
        );
        if let Some(lang) = self.row.as_ref().and_then(|row| row.get("calendar")) {
            ensure!(
                op == "set_task_completed"
                    && self
                        .lists
                        .as_ref()
                        .is_some_and(|lists| &lists["lang"] == lang),
                "invalid_field: expected_row"
            );
        }
        let needs_group = match op {
            "create_list" | "rename_list" => !input["group_id"].is_null(),
            "save_task" => !input["new_list"]["group_id"].is_null(),
            "resolve_category" if input["field"] == "group_id" => !input["candidate"].is_null(),
            _ => false,
        };
        if needs_group {
            if op == "resolve_category" {
                require("expected_group_version")?;
            }
            ensure!(
                self.lists
                    .as_ref()
                    .is_some_and(|l| l["group"]["name"].is_string()),
                "invalid_field: expected_lists.group"
            );
        }
        let needs_list = match op {
            // These explicit-ID interfaces are for the core and local host.
            // A renderer must use the reviewed save or a prepared file job.
            "create_tasks" | "import_json" => anyhow::bail!("invalid_desktop_operation"),
            "save_task" => {
                if !input["id"].is_null() {
                    require("expected_version")?;
                } else if input["new_list"].is_null() {
                    ensure!(
                        input["task"]["list_id"].is_string(),
                        "invalid_field: list_id"
                    );
                }
                !input["id"].is_null() || !input["task"]["list_id"].is_null()
            }
            "rename_list" | "delete_list" | "rename_tag" | "rename_group" | "delete_tag"
            | "delete_group" | "resolve_category" => {
                require("expected_version")?;
                matches!(op, "rename_list" | "delete_list") || input["kind"] == "list"
            }
            "save_view" | "reorder" => {
                require("expected_version")?;
                if op == "reorder" {
                    require("expected_titles")?;
                    require("expected_schedules")?;
                }
                true
            }
            "update_task" | "restore_task" | "set_task_completed" | "check_task_selection" => {
                require("expected_version")?;
                require("expected_query")?;
                require("expected_list_name")?;
                if op == "update_task" {
                    // The only inline edit is priority. All picker changes go
                    // through save_task with the original and destination lists.
                    ensure!(
                        input.as_object().unwrap().keys().all(|k| matches!(
                            k.as_str(),
                            "id" | "expected_version"
                                | "expected_query"
                                | "expected_list_name"
                                | "priority"
                        )),
                        "invalid_field: inline edit"
                    );
                }
                true
            }
            "add_step"
            | "set_step"
            | "remove_step"
            | "resolve_step"
            | "add_attachment"
            | "remove_attachment"
            | "set_recurrence"
            | "generate_occurrences" => {
                require("expected_version")?;
                require("expected_list_version")?;
                true
            }
            "delete_task" | "restore_field" => {
                require("expected_version")?;
                require("expected_list_name")?;
                if op == "restore_field"
                    && matches!(input["field"].as_str(), Some("list_id" | "tag_ids"))
                {
                    require("expected_names")?;
                }
                true
            }
            "file_attachment" => true,
            _ => false,
        };
        ensure!(
            !needs_list || self.lists.is_some(),
            "invalid_field: expected_lists"
        );
        Ok(())
    }
}
