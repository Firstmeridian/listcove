mod reorder;
use crate::model::*;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};

const CONTENT: &[&str] = &[
    "title",
    "notes",
    "priority",
    "list_id",
    "planned_date",
    "due",
    "reminder",
];
fn assign(e: &mut Edit, task: &str, current: &Value, k: &str, v: &Value) -> Result<Value> {
    let normalized = match k {
        "list_id" => {
            e.reference("list", v.as_str().context("list_id")?)?;
            v.clone()
        }
        "title" => json!(title(&json!({"title":v}), "title")?),
        "notes" => {
            ensure!(
                v.as_str().is_some_and(|s| s.len() <= 262144),
                "invalid_field: notes"
            );
            v.clone()
        }
        "priority" => {
            ensure!(v == "normal" || v == "important", "invalid_field: priority");
            v.clone()
        }
        "planned_date" | "due" | "reminder" => {
            date_fields(k, v)?;
            v.clone()
        }
        _ => bail!("unknown_field: {k}"),
    };
    choose_field(e.doc, "task", task, current, k, &normalized)?;
    Ok(normalized)
}
fn tags(e: &mut Edit, task: &str, v: &Value, add: bool) -> Result<()> {
    let mut seen = std::collections::BTreeSet::new();
    for t in strings(v)? {
        ensure!(seen.insert(t.clone()), "duplicate_tag");
        if add {
            e.reference("tag", &t)?;
        } else if read(e.doc, &format!("o|task|{task}|tag.{t}"))?.is_none() {
            e.reference("tag", &t)?;
            continue;
        }
        field(
            e.doc,
            "task",
            task,
            &format!("tag.{t}"),
            &if add { json!(uid()) } else { Value::Null },
        )?;
    }
    Ok(())
}
pub(crate) fn check_version(v: &Value, row: &Value) -> Result<()> {
    if let Some(expected) = v.get("expected_version") {
        ensure!(expected == &row["version"], "stale_version");
    }
    Ok(())
}
pub(crate) fn category(e: &mut Edit, kind: &str, v: &Value) -> Result<Value> {
    if kind == "list" {
        keys(v, &["name", "group_id"])?;
    } else {
        keys(v, &["name"])?;
    }
    let id = uid();
    let mut body = json!({"name":title(v,"name")?});
    if kind == "list" {
        if !v["group_id"].is_null() {
            e.reference("group", string(v, "group_id")?)?;
        }
        body["group_id"] = v["group_id"].clone();
    }
    field(e.doc, kind, &id, "base", &body)?;
    e.touch(kind, &id);
    e.result(kind, &id)
}
fn rename_category(
    e: &mut Edit,
    kind: &str,
    obj: &str,
    current: Value,
    v: &Value,
) -> Result<Value> {
    if kind == "list" {
        keys(v, &["id", "name", "group_id", "expected_version"])?;
        ensure!(
            v.get("name").is_some() || v.get("group_id").is_some(),
            "missing_category_edit"
        );
    } else {
        keys(v, &["id", "name", "expected_version"])?;
    }
    // At creation both fields live in base. Writing even an unchanged
    // value into a new register would compete with a peer's first edit.
    let mut changed = false;
    if kind != "list" || v.get("name").is_some() {
        let name = title(v, "name")?;
        if current["name"] != name {
            ensure!(current["conflicts"]["name"].is_null(), "category_conflict");
            field(e.doc, kind, obj, "name", &json!(name))?;
            changed = true;
        }
    }
    if let Some(group) = v.get("group_id") {
        if !group.is_null() {
            e.reference("group", id(v, "group_id")?)?;
        }
        if group != &current["group_id"] {
            ensure!(
                current["conflicts"]["group_id"].is_null(),
                "category_conflict"
            );
            field(e.doc, kind, obj, "group_id", group)?;
            changed = true;
        }
    }
    if !changed {
        return Ok(current);
    }
    e.touch(kind, obj);
    e.result(kind, obj)
}

fn resolve_category(e: &mut Edit, v: &Value) -> Result<Value> {
    keys(
        v,
        &[
            "kind",
            "id",
            "field",
            "candidate",
            "expected_version",
            "expected_group_version",
        ],
    )?;
    let kind = string(v, "kind")?;
    let key = string(v, "field")?;
    ensure!(
        matches!(kind, "group" | "tag" | "list")
            && (key == "name" || (kind == "list" && key == "group_id")),
        "invalid_category_field"
    );
    let obj = id(v, "id")?;
    let current = e.require(kind, obj)?;
    ensure!(
        v.get("expected_version").is_some(),
        "expected_version_required"
    );
    check_version(v, &current)?;
    let choices = current["conflicts"][key]
        .as_array()
        .context("no_category_conflict")?;
    let candidate = v.get("candidate").context("missing_category_candidate")?;
    if !choices.contains(candidate) {
        // If all destination groups have disappeared, explicitly clearing
        // the membership is the only way to settle the obsolete choices.
        ensure!(
            key == "group_id" && candidate.is_null(),
            "unknown_category_candidate"
        );
        for choice in choices {
            ensure!(
                !e.active_reference("group", choice.as_str().context("group_id")?)?,
                "unknown_category_candidate"
            );
        }
    }
    if let Some(version) = v.get("expected_group_version") {
        ensure!(
            key == "group_id" && !candidate.is_null(),
            "invalid_category_field"
        );
        let group = e.require("group", id(v, "candidate")?)?;
        ensure!(version == &group["version"], "stale_version");
    } else if key == "name" {
        title(v, "candidate")?;
    } else if !candidate.is_null() {
        e.reference("group", id(v, "candidate")?)?;
    }
    // Reaffirming the displayed candidate also resolves a conflict.
    choose_field(e.doc, kind, obj, &current, key, candidate)?;
    e.touch(kind, obj);
    e.result(kind, obj)
}

pub(crate) fn create(e: &mut Edit, v: &Value) -> Result<Value> {
    let id = uid();
    let record = create_at(e, v, &id)?;
    e.add_initial_event(&id, "create_task", record)?;
    e.result("task", &id)
}
// The caller completes the event after applying any import-only fields.
pub(crate) fn create_at(e: &mut Edit, v: &Value, id: &str) -> Result<Value> {
    keys(
        v,
        &[
            "title",
            "notes",
            "priority",
            "list_id",
            "planned_date",
            "due",
            "reminder",
            "tag_ids",
        ],
    )?;
    let mut record = json!({"title":title(v,"title")?,"notes":"","list_id":"inbox","priority":"normal",
        "planned_date":null,"due":null,"reminder":null,"created_at":e.at,"updated_at":e.at,"state":"open","completed_at":null});
    field(e.doc, "task", id, "base", &record)?;
    for k in CONTENT {
        if let Some(val) = v.get(k) {
            record[k] = assign(e, id, &record, k, val)?;
        }
    }
    if let Some(t) = v.get("tag_ids") {
        tags(e, id, t, true)?;
        record["tag_ids"] = t.clone();
    }
    Ok(record)
}
fn update(e: &mut Edit, task: &str, current: &Value, v: &Value) -> Result<Value> {
    let mut changes = json!({});
    let mut changed_tags = false;
    if let (Some(add), Some(remove)) = (v.get("add_tags"), v.get("remove_tags")) {
        let added = std::collections::BTreeSet::from_iter(strings(add)?);
        ensure!(
            strings(remove)?.iter().all(|t| !added.contains(t)),
            "overlapping_tag_changes"
        );
    }
    for (k, val) in v.as_object().context("invalid_task")? {
        match k.as_str() {
            "add_tags" | "remove_tags" => {
                tags(e, task, val, k == "add_tags")?;
                changed_tags |= val.as_array().is_some_and(|x| !x.is_empty());
            }
            "id" | "expected_version" => {}
            _ => {
                changes[k] = assign(e, task, current, k, val)?;
            }
        }
    }
    if changed_tags {
        let row = project(e.doc, "task", task)?;
        changes["tag_ids"] = json!(e.active_tags(&row["tag_ids"])?);
    }
    if changes.as_object().is_some_and(|v| !v.is_empty()) {
        e.add_event(task, "update_task", changes)?;
    }
    e.result("task", task)
}
pub(crate) fn run(e: &mut Edit, op: &str, v: &Value) -> Result<Value> {
    match op {
        "create_tasks" => {
            keys(v, &["tasks"])?;
            let batch = v["tasks"].as_array().context("invalid_tasks")?;
            ensure!((1..=50).contains(&batch.len()), "batch_size");
            let rows = batch
                .iter()
                .enumerate()
                .map(|(i, raw)| create(e, raw).with_context(|| format!("item {i}")))
                .collect::<Result<Vec<_>>>()?;
            return Ok(json!({"tasks":rows}));
        }
        "save_task" => {
            keys(
                v,
                &["id", "expected_version", "task", "new_list", "new_tags"],
            )?;
            let mut raw = v["task"].clone();
            ensure!(raw.is_object(), "invalid_task");
            if let Some(l) = v.get("new_list").filter(|x| !x.is_null()) {
                raw["list_id"] = category(e, "list", l)?["id"].clone();
            }
            let mut additions = raw
                .get("add_tags")
                .map(strings)
                .transpose()?
                .unwrap_or_default();
            if let Some(new) = v.get("new_tags") {
                for tag in new.as_array().context("new_tags")? {
                    additions.push(string(&category(e, "tag", tag)?, "id")?.to_owned());
                }
            }
            raw["add_tags"] = json!(additions);
            if !v["id"].is_null() {
                let tid = id(v, "id")?;
                let current = e.require("task", tid)?;
                check_version(v, &current)?;
                return update(e, tid, &current, &raw);
            }
            raw.as_object_mut().unwrap().remove("remove_tags");
            let added = raw.as_object_mut().unwrap().remove("add_tags").unwrap();
            let mut all = raw
                .get("tag_ids")
                .map(strings)
                .transpose()?
                .unwrap_or_default();
            all.extend(strings(&added)?);
            raw["tag_ids"] = json!(all);
            return create(e, &raw);
        }
        "create_group" | "create_list" | "create_tag" => return category(e, &op[7..], v),
        "resolve_category" => return resolve_category(e, v),
        "rename_tag" | "rename_list" | "rename_group" | "delete_tag" | "delete_list"
        | "delete_group" => {
            let (action, kind) = op.split_once('_').unwrap();
            let obj = id(v, "id")?;
            let current = e.require(kind, obj)?;
            check_version(v, &current)?;
            if action == "rename" {
                return rename_category(e, kind, obj, current, v);
            }
            keys(v, &["id", "expected_version"])?;
            ensure!(obj != "inbox", "protected_inbox");
            field(e.doc, kind, obj, "deleted", &json!(uid()))?;
            e.touch(kind, obj);
            return e.result(kind, obj);
        }
        "reorder" | "save_view" => {
            if op == "reorder" {
                keys(
                    v,
                    &[
                        "list_id",
                        "order",
                        "expected_version",
                        "expected_list_name",
                        "expected_titles",
                        "expected_schedules",
                    ],
                )?;
            } else {
                keys(
                    v,
                    &["list_id", "sort", "expected_version", "expected_list_name"],
                )?;
            }
            let list = id(v, "list_id")?;
            let target = e.require("list", list)?;
            if let Some(name) = v.get("expected_list_name") {
                ensure!(name == &target["name"], "stale_version");
            }
            // Explicit null means the editor observed no shared view. Check
            // that observation before creating anything in this edit. Omission
            // preserves the unconditional command used by internal callers.
            let current = if read(e.doc, &format!("o|view|{list}|base"))?.is_some() {
                let current = project(e.doc, "view", list)?;
                check_version(v, &current)?;
                current
            } else {
                ensure!(v["expected_version"].is_null(), "stale_version");
                field(
                    e.doc,
                    "view",
                    list,
                    "base",
                    &json!({"list_id":list,"sort":"manual"}),
                )?;
                Value::Null
            };
            if op == "save_view" {
                let sort = string(v, "sort")?;
                ensure!(matches!(sort, "manual" | "created" | "due"), "invalid sort");
                choose_field(e.doc, "view", list, &current, "sort", &json!(sort))?;
                e.touch("view", list);
                return e.result("view", list);
            }
            ensure!(
                current.is_null() || current["sort"] == "manual",
                "manual_sort_required"
            );
            let ids = strings(&v["order"])?;
            let titles = v
                .get("expected_titles")
                .map(|t| t.as_object().context("invalid_field: expected_titles"))
                .transpose()?;
            let mut schedules = v
                .get("expected_schedules")
                .map(|items| reorder::Schedules::new(items, titles))
                .transpose()?;
            let mut seen = std::collections::BTreeSet::new();
            for tid in &ids {
                ensure!(seen.insert(tid), "duplicate_task");
                let item = e.require("task", tid)?;
                ensure!(item["list_id"] == list, "wrong_list");
                if let Some(title) = titles.and_then(|t| t.get(tid)) {
                    ensure!(title == &item["title"], "stale_version");
                }
                if let Some(review) = &mut schedules {
                    review.observe(tid, &item)?;
                }
            }
            if let Some(titles) = titles {
                ensure!(
                    titles.len() == 2 && titles.keys().all(|id| seen.contains(id)),
                    "invalid_field: expected_titles"
                );
            }
            if let Some(review) = schedules {
                review.check()?;
            }
            let mut order = ids.clone();
            if let Some(old) = current.get("order") {
                for x in strings(old)? {
                    if !seen.contains(&x) {
                        order.push(x);
                    }
                }
            }
            choose_field(e.doc, "view", list, &current, "order", &json!(order))?;
            e.touch("view", list);
            return e.result("view", list);
        }
        _ => {}
    }
    let tid = id(v, "id")?;
    let row = project(e.doc, "task", tid)?;
    check_version(v, &row)?;
    if matches!(op, "delete_task" | "restore_task" | "restore_field")
        && let Some(name) = v.get("expected_list_name")
    {
        ensure!(
            v.get("expected_version").is_some(),
            "expected_version_required"
        );
        let active = e.reviewed_reference("list", id(&row, "list_id")?, Some(name))?;
        ensure!(active != name.is_null(), "stale_version");
    }
    if op != "restore_task" && op != "delete_task" {
        ensure!(row["deleted"] != true, "deleted_task");
    }
    let mut changed = json!({});
    match op {
        "update_task" => return update(e, tid, &row, v),
        "delete_task" | "restore_task" => {
            keys(v, &["id", "expected_version", "expected_list_name"])?;
            let deleted = op == "delete_task";
            // The deletion-wins projection can hide a native null winner.
            // Restoring it must still be a new decision on this branch.
            choose_field(
                e.doc,
                "task",
                tid,
                &row,
                "deleted",
                &if deleted { json!(uid()) } else { Value::Null },
            )?;
            changed["deleted"] = json!(deleted);
        }
        "set_task_completed" => {
            keys(v, &["id", "expected_version", "completed"])?;
            let completed = v["completed"]
                .as_bool()
                .context("invalid_field: completed")?;
            if completed && row["state"] == "completed" && row["conflicts"]["decision"].is_null() {
                return Ok(row);
            }
            let decision = json!({"state":if completed{"completed"}else{"open"},"completed_at":if completed{json!(e.at)}else{Value::Null},"choice":uid()});
            field(e.doc, "task", tid, "decision", &decision)?;
            changed["decision"] = decision;
        }
        "restore_field" => {
            keys(
                v,
                &[
                    "id",
                    "field",
                    "event_id",
                    "expected_version",
                    "expected_list_name",
                    "expected_names",
                ],
            )?;
            let mut event = read(e.doc, &format!("h|{tid}|{}", id(v, "event_id")?))?
                .context("event_not_found")?;
            crate::history::complete(e.doc, tid, std::slice::from_mut(&mut event))?;
            let k = string(v, "field")?;
            let val = event["fields"].get(k).context("field_not_in_event")?;
            let names = v
                .get("expected_names")
                .map(|n| n.as_object().context("invalid_field: expected_names"))
                .transpose()?;
            ensure!(
                names.is_none() || matches!(k, "tag_ids" | "list_id"),
                "invalid_field: expected_names"
            );
            let reviewed = |id: &str| {
                names
                    .map(|n| n.get(id).context("invalid_field: expected_names"))
                    .transpose()
            };
            if k == "tag_ids" {
                let desired = std::collections::BTreeSet::from_iter(strings(val)?);
                ensure!(
                    names.is_none_or(|n| n.len() == desired.len()),
                    "invalid_field: expected_names"
                );
                // A deleted tag may still be linked in the raw document. A
                // difference-only check would let it replace valid user tags.
                for tag in &desired {
                    ensure!(
                        e.reviewed_reference("tag", tag, reviewed(tag)?)?,
                        "restore_tag_unavailable"
                    );
                }
                let current = std::collections::BTreeSet::from_iter(strings(&row["tag_ids"])?);
                tags(
                    e,
                    tid,
                    &json!(current.difference(&desired).collect::<Vec<_>>()),
                    false,
                )?;
                tags(
                    e,
                    tid,
                    &json!(desired.difference(&current).collect::<Vec<_>>()),
                    true,
                )?;
            } else if matches!(k, "decision" | "recurrence") {
                choose_field(e.doc, "task", tid, &row, k, val)?;
            } else {
                if k == "list_id" {
                    let target = val.as_str().context("list_id")?;
                    ensure!(
                        names.is_none_or(|n| n.len() == 1),
                        "invalid_field: expected_names"
                    );
                    let name = reviewed(target)?;
                    // Reuse the check above when restoring the current list.
                    let checked = val == &row["list_id"] && name == v.get("expected_list_name");
                    ensure!(
                        e.reviewed_reference("list", target, if checked { None } else { name })?,
                        "restore_list_unavailable"
                    );
                }
                assign(e, tid, &row, k, val)?;
            }
            changed[k] = val.clone();
        }
        "resolve_step" => {
            e.check_extension(v, &row, &["step_id", "candidate"])?;
            // A removed step has no visible row. Resolve its original register,
            // and never treat an omitted candidate as an explicit removal.
            ensure!(
                v.get("expected_version").is_some(),
                "expected_version_required"
            );
            let key = format!("step.{}", id(v, "step_id")?);
            let choices = row["conflicts"][&key]
                .as_array()
                .context("no_step_conflict")?;
            let choice = v.get("candidate").context("missing_step_candidate")?;
            ensure!(choices.contains(choice), "unknown_step_candidate");
            if !choice.is_null() {
                keys(choice, &["title", "completed"])?;
                title(choice, "title")?;
                ensure!(choice["completed"].is_boolean(), "invalid_step");
            }
            choose_field(e.doc, "task", tid, &row, &key, choice)?;
            changed[key] = choice.clone();
        }
        "add_step" | "set_step" | "remove_step" => {
            let fields: &[&str] = match op {
                "add_step" => &["title"],
                "remove_step" => &["step_id"],
                _ => &["step_id", "title", "completed"],
            };
            e.check_extension(v, &row, fields)?;
            let (sid, step) = if op == "add_step" {
                (uid(), json!({"title":title(v,"title")?,"completed":false}))
            } else {
                let sid = id(v, "step_id")?;
                ensure!(
                    row["conflicts"][format!("step.{sid}")].is_null(),
                    "step_conflict"
                );
                let mut step = read(e.doc, &format!("o|task|{tid}|step.{sid}"))?
                    .filter(|s| s.is_object())
                    .context("step_not_found")?;
                if op == "remove_step" {
                    step = Value::Null;
                } else {
                    if v.get("title").is_some() {
                        step["title"] = json!(title(v, "title")?);
                    }
                    if let Some(c) = v.get("completed") {
                        step["completed"] = json!(c.as_bool().context("completed")?);
                    }
                }
                (sid.to_owned(), step)
            };
            let key = format!("step.{sid}");
            field(e.doc, "task", tid, &key, &step)?;
            changed[key] = step;
        }
        _ => bail!("unknown_command: {op}"),
    }
    e.add_event(tid, op, changed)?;
    e.result("task", tid)
}
