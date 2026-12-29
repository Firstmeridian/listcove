use anyhow::{Context, Result, bail, ensure};
use automerge::{AutoCommit, ROOT, ReadDoc, transaction::Transactable};
use chrono::{DateTime, NaiveDate, Utc};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

pub(crate) fn uid() -> String {
    Uuid::new_v4().to_string()
}
pub(crate) fn now() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
pub(crate) fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
pub(crate) fn string<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str().with_context(|| format!("invalid_field: {k}"))
}
pub(crate) fn id<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    let s = string(v, k)?;
    valid_id(s)?;
    Ok(s)
}
pub(crate) fn valid_id(s: &str) -> Result<()> {
    ensure!(
        !s.is_empty()
            && s.len() <= 180
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)),
        "invalid_id"
    );
    Ok(())
}
pub(crate) fn keys(v: &Value, allowed: &[&str]) -> Result<()> {
    for k in v.as_object().context("invalid_object")?.keys() {
        ensure!(allowed.contains(&k.as_str()), "unknown_field: {k}");
    }
    Ok(())
}
pub(crate) fn title(v: &Value, k: &str) -> Result<String> {
    let s = string(v, k)?.trim();
    ensure!(!s.is_empty() && s.len() <= 2048, "invalid_field: {k}");
    Ok(s.to_owned())
}
pub(crate) fn day(s: &str) -> Result<NaiveDate> {
    let d = s.parse::<NaiveDate>().context("invalid_date")?;
    ensure!(
        s.len() == 10 && d.format("%Y-%m-%d").to_string() == s,
        "invalid_date"
    );
    Ok(d)
}
pub(crate) fn date_fields(k: &str, v: &Value) -> Result<()> {
    if v.is_null() {
        return Ok(());
    }
    match k {
        "planned_date" => {
            day(v.as_str().context("planned_date")?)?;
        }
        "due" if v.get("date").is_some() => {
            keys(v, &["date"])?;
            day(string(v, "date")?)?;
        }
        "due" | "reminder" => {
            keys(v, &["at", "timezone"])?;
            DateTime::parse_from_rfc3339(string(v, "at")?)?;
            crate::zone::data(string(v, "timezone")?)?;
        }
        _ => bail!("invalid_field: {k}"),
    }
    Ok(())
}
pub(crate) fn strings(v: &Value) -> Result<Vec<String>> {
    v.as_array()
        .context("expected_array")?
        .iter()
        .map(|x| {
            let s = x.as_str().context("invalid_id")?;
            valid_id(s)?;
            Ok(s.to_owned())
        })
        .collect()
}
pub(crate) fn put(d: &mut AutoCommit, key: &str, v: &Value) -> Result<()> {
    d.put(ROOT, key, serde_json::to_string(v)?)?;
    Ok(())
}
pub(crate) fn read(d: &AutoCommit, key: &str) -> Result<Option<Value>> {
    d.get(ROOT, key)?
        .map(|(v, _)| {
            serde_json::from_str(v.as_str().context("incompatible native value")?)
                .map_err(Into::into)
        })
        .transpose()
}
pub(crate) fn object_keys(kind: &str, id: &str) -> String {
    format!("o|{kind}|{id}|")
}
pub(crate) fn field(d: &mut AutoCommit, kind: &str, id: &str, k: &str, v: &Value) -> Result<()> {
    put(d, &format!("{}{k}", object_keys(kind, id)), v)
}

/// An explicit choice must be concurrent with a peer's independent choice.
/// Automerge 0.12 reduces a put of the visible winner to deleting the losers.
/// The old winner can then be overwritten by the peer's decision. Retire the
/// observed register and put a fresh value in the *same* change instead.
/// Reuse the projection already checked by the command. Ordinary writes and
/// unrelated fields keep their existing semantics and cost.
pub(crate) fn choose_field(
    d: &mut AutoCommit,
    kind: &str,
    id: &str,
    observed: &Value,
    k: &str,
    v: &Value,
) -> Result<()> {
    let key = format!("{}{k}", object_keys(kind, id));
    if observed["conflicts"].get(k).is_some() {
        d.delete(ROOT, key.as_str())?;
    }
    put(d, &key, v)
}

pub(crate) fn hash_version_part(hash: &mut Sha256, part: &str) {
    hash.update(part.as_bytes());
    hash.update([0]);
}

pub(crate) fn project(d: &AutoCommit, kind: &str, id: &str) -> Result<Value> {
    let p = object_keys(kind, id);
    let mut row = read(d, &format!("{p}base"))?.context("not_found")?;
    ensure!(row.is_object(), "incompatible object body");
    let mut conflicts = BTreeMap::new();
    let mut members = BTreeSet::new();
    let mut steps = Vec::new();
    let mut attachments = Vec::new();
    let mut hash = Sha256::new();
    let mut reminder_revision = None;
    row["id"] = json!(id);
    row["deleted"] = json!(false);
    for item in d.map_range(ROOT, p.clone()..format!("{p}~")) {
        let k = &item.key[p.len()..];
        let mut entries = d.get_all(ROOT, item.key.as_ref())?;
        entries.sort_by(|a, b| a.1.cmp(&b.1));
        let mut candidates = Vec::new();
        hash_version_part(&mut hash, k);
        let tracks_intent =
            kind == "task" && (k == "reminder" || k == "base" && !row["reminder"].is_null());
        let mut intent_hasher = tracks_intent.then(Sha256::new);
        for (val, op) in entries {
            let op_id = op.to_string();
            if let Some(h) = intent_hasher.as_mut() {
                h.update(op_id.as_bytes());
                h.update([0]);
            }
            hash_version_part(&mut hash, &op_id);
            let mut value: Value =
                serde_json::from_str(val.as_str().context("incompatible native value")?)?;
            if k == "decision" {
                value
                    .as_object_mut()
                    .context("invalid decision")?
                    .remove("choice");
            } else if k == "deleted" {
                value = json!(value.is_string());
            }
            // Keep the value of the greatest native op last even when older
            // concurrent writers selected the same semantic value.
            if let Some(previous) = candidates.iter().position(|v| v == &value) {
                candidates.remove(previous);
            }
            candidates.push(value);
        }
        if let Some(h) = intent_hasher {
            reminder_revision = Some(format!("{:x}", h.finalize()));
        }
        if k == "base" && kind == "task" && candidates.len() > 1 {
            // Concurrent generation can copy different, locally observed seed
            // values. An explicit instance edit supersedes initialization only
            // for its own field; preserve distinct defaults of untouched fields.
            for f in [
                "title",
                "notes",
                "priority",
                "list_id",
                "planned_date",
                "due",
                "reminder",
            ] {
                if d.get(ROOT, format!("{p}{f}"))?.is_some() {
                    continue;
                }
                let mut values = Vec::new();
                for candidate in &candidates {
                    let value = &candidate[f];
                    if !values.contains(value) {
                        values.push(value.clone());
                    }
                }
                if values.len() > 1 {
                    conflicts.insert(f.to_owned(), values);
                }
            }
        }
        let mut val = candidates.last().context("missing register")?.clone();
        let meaningful = !matches!(k, "updated_at" | "base")
            && !k.starts_with("tag.")
            && !k.starts_with("attachment.");
        if meaningful && candidates.len() > 1 {
            conflicts.insert(k.to_owned(), candidates.clone());
        }
        if let Some(t) = k.strip_prefix("tag.") {
            if candidates.iter().any(|v| v.is_string()) {
                members.insert(t.to_owned());
            }
        } else if let Some(s) = k.strip_prefix("step.") {
            if !val.is_null() {
                ensure!(val.is_object(), "incompatible member body");
                val["id"] = json!(s);
                steps.push(val);
            }
        } else if let Some(a) = k.strip_prefix("attachment.") {
            if !val.is_null() {
                ensure!(val.is_object(), "incompatible member body");
                val["id"] = json!(a);
                attachments.push(val);
            }
        } else if k == "decision" {
            if candidates.iter().any(|c| c["state"] == "open") {
                val = json!({"state":"open","completed_at":null});
            }
            row["state"] = val["state"].clone();
            row["completed_at"] = val["completed_at"].clone();
        } else if k == "deleted" {
            row[k] = json!(candidates.contains(&json!(true)));
        } else if k == "updated_at" {
            row[k] = candidates
                .into_iter()
                .max_by(|a, b| a.as_str().cmp(&b.as_str()))
                .unwrap();
        } else if k != "base" {
            row[k] = val;
        }
    }
    if kind == "task" {
        row["steps"] = json!(steps);
        row["attachments"] = json!(attachments);
        row["tag_ids"] = json!(members);
        if !row["reminder"].is_null() {
            row["reminder_revision"] = json!(reminder_revision);
            let instant = DateTime::parse_from_rfc3339(string(&row["reminder"], "at")?)?;
            row["reminder_due_ms"] = json!(instant.timestamp_millis());
        } else if let Some(projected) = row.as_object_mut() {
            projected.remove("reminder_revision");
            projected.remove("reminder_due_ms");
        }
    }
    row["version"] = json!(format!("{:x}", hash.finalize()));
    row["conflicts"] = json!(conflicts);
    Ok(row)
}
pub(crate) fn all_ids(d: &AutoCommit) -> Result<BTreeSet<(String, String)>> {
    let mut objects = BTreeSet::new();
    for key in d.keys(ROOT) {
        if key.starts_with("o|") {
            let pieces: Vec<_> = key.split('|').collect();
            ensure!(
                pieces.len() == 4
                    && matches!(pieces[1], "task" | "group" | "list" | "tag" | "view"),
                "incompatible object"
            );
            valid_id(pieces[2])?;
            objects.insert((pieces[1].to_owned(), pieces[2].to_owned()));
        } else {
            ensure!(
                matches!(key.as_str(), "workspace" | "schema")
                    || key.starts_with("h|")
                    || key.starts_with("r|"),
                "incompatible namespace"
            );
        }
    }
    Ok(objects)
}
pub(crate) struct Edit<'a> {
    pub doc: &'a mut AutoCommit,
    pub touched: BTreeSet<(String, String)>,
    pub events: Vec<Value>,
    pub finished: BTreeMap<(String, String), Value>,
    references: BTreeSet<(String, String)>,
    pub author: &'a str,
    pub source: &'a str,
    pub at: String,
}
impl<'a> Edit<'a> {
    pub fn new(doc: &'a mut AutoCommit, author: &'a str, source: &'a str) -> Self {
        Self {
            doc,
            touched: BTreeSet::new(),
            events: Vec::new(),
            finished: BTreeMap::new(),
            references: BTreeSet::new(),
            author,
            source,
            at: now(),
        }
    }
    pub fn touch(&mut self, kind: &str, id: &str) {
        let key = (kind.to_owned(), id.to_owned());
        self.finished.remove(&key);
        self.references.remove(&key);
        self.touched.insert(key);
    }
    pub fn result(&mut self, kind: &str, id: &str) -> Result<Value> {
        let value = project(self.doc, kind, id)?;
        self.finished
            .insert((kind.to_owned(), id.to_owned()), value.clone());
        Ok(value)
    }
    // No I/O or external state can intervene while this disposable edit owns
    // the document. Mutating a category through touch() invalidates its check.
    pub fn reference(&mut self, kind: &str, id: &str) -> Result<()> {
        ensure!(self.active_reference(kind, id)?, "not_found");
        Ok(())
    }
    pub fn active_reference(&mut self, kind: &str, id: &str) -> Result<bool> {
        self.reviewed_reference(kind, id, None)
    }
    // A name checked for this activation also proves membership for the
    // subsequent assignment. Membership alone cannot prove the name.
    pub fn reviewed_reference(
        &mut self,
        kind: &str,
        id: &str,
        name: Option<&Value>,
    ) -> Result<bool> {
        let key = (kind.to_owned(), id.to_owned());
        if name.is_some() || !self.references.contains(&key) {
            let Some(row) = self.active_row(kind, id)? else {
                return Ok(false);
            };
            if let Some(name) = name {
                ensure!(name == &row["name"], "stale_version");
            }
            self.references.insert(key);
        }
        Ok(true)
    }
    // Deleting a tag leaves its original task registers intact for merging.
    // New snapshots inherit only the effective memberships of this edit.
    pub fn active_tags(&mut self, ids: &Value) -> Result<Vec<String>> {
        let mut active = Vec::new();
        for tag in strings(ids)? {
            if self.active_reference("tag", &tag)? {
                active.push(tag);
            }
        }
        Ok(active)
    }
    pub fn add_event(&mut self, task: &str, op: &str, fields: Value) -> Result<()> {
        let event_id = uid();
        let event = json!({"id":event_id,"task_id":task,"op":op,"at":self.at,"author":self.author,"source":self.source,"fields":fields});
        put(self.doc, &format!("h|{task}|{event_id}"), &event)?;
        field(self.doc, "task", task, "updated_at", &json!(self.at))?;
        self.events.push(event);
        self.touch("task", task);
        Ok(())
    }
    pub fn require(&self, kind: &str, id: &str) -> Result<Value> {
        self.active_row(kind, id)?.context("not_found")
    }
    // A task version binds the list ID, but a rename or deletion changes
    // only the list. Check both before applying an independent editor action.
    pub fn check_extension(&self, v: &Value, task: &Value, fields: &[&str]) -> Result<()> {
        for k in v.as_object().context("invalid_object")?.keys() {
            ensure!(
                matches!(
                    k.as_str(),
                    "id" | "expected_version" | "expected_list_version"
                ) || fields.contains(&k.as_str()),
                "unknown_field: {k}"
            );
        }
        self.check_task_list(v, task, None)
    }
    pub fn check_task_list(
        &self,
        v: &Value,
        task: &Value,
        unavailable: Option<&'static str>,
    ) -> Result<()> {
        let expected = v.get("expected_list_version");
        if expected.is_none() && unavailable.is_none() {
            return Ok(());
        }
        let current = self.active_row("list", id(task, "list_id")?)?;
        if let Some(error) = unavailable {
            ensure!(current.is_some(), error);
        }
        if let Some(expected) = expected {
            ensure!(
                v.get("expected_version").is_some(),
                "expected_version_required"
            );
            // Explicit null is the user's review of an unassigned task.
            let version = current
                .as_ref()
                .map_or(&Value::Null, |list| &list["version"]);
            ensure!(expected == version, "stale_version");
        }
        Ok(())
    }
    fn active_row(&self, kind: &str, id: &str) -> Result<Option<Value>> {
        valid_id(id)?;
        let row = project(self.doc, kind, id)?;
        Ok((row["deleted"] != true).then_some(row))
    }
}

pub(crate) fn validate_decision(row: &Value) -> Result<()> {
    match string(row, "state")? {
        "completed" => {
            DateTime::parse_from_rfc3339(string(row, "completed_at")?)?;
        }
        "open" => ensure!(row["completed_at"].is_null(), "unexpected completion time"),
        _ => bail!("invalid native state"),
    }
    Ok(())
}

// Validate the externally loaded projection before it can replace the local
// query state. Deleted targets and competing field candidates are legal facts.
pub(crate) fn validate_row(kind: &str, row: &Value) -> Result<()> {
    id(row, "id")?;
    match kind {
        "task" => {
            keys(
                row,
                &[
                    "id",
                    "title",
                    "notes",
                    "priority",
                    "list_id",
                    "planned_date",
                    "due",
                    "reminder",
                    "reminder_revision",
                    "reminder_due_ms",
                    "state",
                    "completed_at",
                    "created_at",
                    "updated_at",
                    "deleted",
                    "version",
                    "conflicts",
                    "tag_ids",
                    "steps",
                    "attachments",
                    "source",
                    "series_id",
                    "original_date",
                    "recurrence",
                ],
            )?;
            title(row, "title")?;
            id(row, "list_id")?;
            ensure!(
                string(row, "notes")?.len() <= 262144,
                "invalid native notes"
            );
            ensure!(
                matches!(string(row, "priority")?, "normal" | "important"),
                "invalid native priority"
            );
            for key in ["planned_date", "due", "reminder"] {
                date_fields(key, &row[key])?;
            }
            for key in ["created_at", "updated_at"] {
                DateTime::parse_from_rfc3339(string(row, key)?)?;
            }
            validate_decision(row)?;
            strings(&row["tag_ids"])?;
            for s in row["steps"].as_array().context("steps")? {
                keys(s, &["id", "title", "completed"])?;
                id(s, "id")?;
                title(s, "title")?;
                ensure!(s["completed"].is_boolean(), "invalid native step");
            }
            for a in row["attachments"].as_array().context("attachments")? {
                keys(a, &["id", "name", "sha256", "size"])?;
                id(a, "id")?;
                crate::transfer::validate_attachment(a)?;
            }
            if !row["series_id"].is_null() {
                id(row, "series_id")?;
                day(string(row, "original_date")?)?;
            }
            if !row["recurrence"].is_null() {
                crate::recurrence::validate(&row["recurrence"])?;
            }
        }
        "view" => {
            keys(
                row,
                &[
                    "id",
                    "list_id",
                    "sort",
                    "order",
                    "conflicts",
                    "version",
                    "deleted",
                ],
            )?;
            id(row, "list_id")?;
            ensure!(
                matches!(string(row, "sort")?, "manual" | "created" | "due"),
                "invalid native sort"
            );
            if let Some(v) = row.get("order") {
                strings(v)?;
            }
        }
        _ => {
            keys(
                row,
                &["id", "name", "group_id", "conflicts", "version", "deleted"],
            )?;
            title(row, "name")?;
            if !row["group_id"].is_null() {
                id(row, "group_id")?;
            }
        }
    }
    Ok(())
}
