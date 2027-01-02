//! Portable business snapshots contain selected dependencies, with explicit
//! disclosure of omitted history, conflicts and shared presentation settings.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};
const TASK_FIELDS: &[&str] = &[
    "id",
    "list_id",
    "title",
    "notes",
    "priority",
    "planned_date",
    "due",
    "reminder",
    "state",
    "completed_at",
    "deleted",
    "tag_ids",
    "created_at",
    "updated_at",
    "steps",
    "attachments",
    "series_id",
    "original_date",
    "recurrence",
    "source",
];
// Desktop-only projection. A preview may describe excluded tasks, but
// neither their content nor their file references belong in the snapshot.
const MEMBER_FIELDS: &[&str] = &[
    "id",
    "title",
    "list_id",
    "unassigned",
    "version",
    "planned_date",
    "due",
    "due_day",
    "due_minute",
    "deleted",
    "state",
    "completed_at",
    "tag_ids",
    "attachments",
];

// Compare the effective business values, not operation IDs or modification
// times. Stream the projected values directly without cloning notes or steps.
// These local comparison aids never authorize writing or enter portable JSON.
fn preview_digest(value: impl serde::Serialize, notes: &str) -> Result<String> {
    let mut hash = Sha256::new();
    // The JSON object/array is self-delimiting. Append the final UTF-8
    // field directly, without another escaping pass over large notes.
    serde_json::to_writer(&mut hash, &value)?;
    hash.update(notes.as_bytes());
    Ok(format!("{:x}", hash.finalize()))
}

const CATEGORY_FIELDS: &[&str] = &["id", "name", "group_id", "deleted"];
const SOURCE_FIELDS: &[&str] = &[
    "id",
    "created_at",
    "updated_at",
    "series_id",
    "original_date",
    "source",
];
fn select(row: &Value, fields: &[&str]) -> Value {
    let mut result = json!({});
    for k in fields {
        if let Some(v) = row.get(k) {
            result[k] = v.clone();
        }
    }
    result
}
fn objects<'a>(doc: &'a Value, k: &str) -> Result<&'a Vec<Value>> {
    doc[k]
        .as_array()
        .with_context(|| format!("invalid array {k}"))
}
// Source metadata in v1 was opaque. Keep extensions (including null) intact.
// Reserve space for the snapshot, event and transport envelopes. An unusually
// deep extension is preserved as JSON text rather than making the copy unreadable.
fn history_entry(record: Value) -> Value {
    fn fits(value: &Value, budget: usize) -> bool {
        match value {
            Value::Object(m) => budget > 0 && m.values().all(|v| fits(v, budget - 1)),
            Value::Array(a) => budget > 0 && a.iter().all(|v| fits(v, budget - 1)),
            _ => true,
        }
    }
    if fits(&record, 96) {
        record
    } else {
        json!({"legacy_source_json":record.to_string()})
    }
}

// Both old native tasks and old v1 snapshots can contain a linked list, with
// a flat tail when an older client has copied a newer snapshot. Move each
// predecessor into the array once, newest first, keeping source.id unchanged.
fn flatten_source(source: &mut Value) {
    let Some(mut previous) = source.as_object_mut().and_then(|m| m.remove("source")) else {
        return;
    };
    let mut ancestors = Vec::new();
    loop {
        // Preserve opaque metadata as one entry, even if a foreign data
        // source uses similarly named keys.
        let Some(record) = previous.as_object_mut().filter(|m| {
            ["id", "created_at", "updated_at"]
                .iter()
                .all(|k| m.get(*k).is_some_and(Value::is_string))
        }) else {
            ancestors.push(history_entry(previous));
            break;
        };
        if let Some(older) = record.remove("source") {
            ancestors.push(history_entry(previous));
            previous = older;
            continue;
        }
        let tail = record
            .get("ancestors")
            .is_some_and(Value::is_array)
            .then(|| record.remove("ancestors"))
            .flatten();
        ancestors.push(history_entry(previous));
        if let Some(Value::Array(records)) = tail {
            ancestors.extend(records.into_iter().map(history_entry));
        }
        break;
    }
    source["ancestors"] = Value::Array(ancestors);
}

fn option(v: &Value, k: &str, default: bool) -> Result<bool> {
    v.get(k)
        .map(|x| x.as_bool().with_context(|| format!("invalid option {k}")))
        .unwrap_or(Ok(default))
}

// Drive the primary-key lookups from the requested IDs. Preserve the
// existing task order without changing the caller's scope.ids order.
const SELECTED_TASKS: &str = "
    SELECT t.body FROM json_each(?1) AS chosen
    CROSS JOIN object AS t
    WHERE t.kind='task' AND t.id=chosen.value";

impl Workspace {
    fn selected_tasks(&self, ids: &Value) -> Result<Vec<Value>> {
        let requested = ids.as_array().context("invalid_selection")?;
        ensure!(!requested.is_empty(), "invalid_selection");
        let mut unique = BTreeSet::new();
        for value in requested {
            let id = value.as_str().context("invalid_selection")?;
            ensure!(
                valid_id(id).is_ok() && unique.insert(id),
                "invalid_selection"
            );
        }
        let mut stmt = self.conn.prepare_cached(SELECTED_TASKS)?;
        let mut rows: Vec<Value> = stmt
            .query_map([serde_json::to_string(ids)?], |row| row.get::<_, String>(0))?
            .map(|row| Ok(serde_json::from_str(&row?)?))
            .collect::<Result<Vec<_>>>()?;
        // IDs are unique on both sides of the join. An absent ID is not
        // equivalent to an existing task excluded by the export options.
        ensure!(rows.len() == requested.len(), "invalid_selection");
        // Move the decoded values, not whole bodies through a temporary SQL sort.
        rows.sort_unstable_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
        Ok(rows)
    }

    /// Statistics and exports require an exact full scope. Browsing can
    /// still show a partially available filter for the user to repair.
    pub fn scoped_tasks(&self, query: &Value) -> Result<Vec<Value>> {
        self.filtered_tasks(query, &self.rows("list")?, &self.rows("tag")?, false)
    }

    fn filtered_tasks(
        &self,
        query: &Value,
        lists: &[Value],
        tags: &[Value],
        display: bool,
    ) -> Result<Vec<Value>> {
        // A missing item in an OR filter cannot silently narrow the export.
        for (key, rows, error) in [
            ("list_ids", lists, "list_not_found"),
            ("tag_ids", tags, "tag_not_found"),
        ] {
            if let Some(ids) = query[key].as_array().filter(|a| !a.is_empty()) {
                let mut missing: BTreeSet<_> = ids.iter().filter_map(Value::as_str).collect();
                for row in rows {
                    if row["deleted"] != true {
                        missing.remove(string(row, "id")?);
                    }
                }
                ensure!(missing.is_empty(), error);
            }
        }
        let tasks = self.tasks_with(lists, tags)?;
        if display {
            // Reuse the civil deadline already computed to decide membership.
            // It belongs to this preview only, never to the exchange file.
            Ok(query::matching(&tasks, query)?.for_display())
        } else {
            query::search(&tasks, query)
        }
    }

    pub(crate) fn export_json(&self, v: &Value, preview: bool) -> Result<Value> {
        keys(
            v,
            &[
                "scope",
                "list_id",
                "group_id",
                "query",
                "ids",
                "include_completed",
                "include_deleted",
                "include_attachments",
                "include_series",
            ],
        )?;
        let scope = match v.get("scope") {
            Some(scope) => scope.as_str().context("invalid export scope")?,
            None => "all",
        };
        // A missing or mismatched scope must never silently discard a selector.
        for (key, owner) in [
            ("group_id", "group"),
            ("list_id", "list"),
            ("ids", "selected"),
            ("query", "filter"),
        ] {
            ensure!(
                v.get(key).is_none() || scope == owner,
                "invalid export scope"
            );
        }
        let all = scope == "all";
        let lists = self.rows("list")?;
        let groups = self.rows("group")?;
        let tags = self.rows("tag")?;
        let lists_in_group: BTreeSet<_> = if scope == "group" {
            let gid = id(v, "group_id")?;
            ensure!(
                groups
                    .iter()
                    .any(|g| g["id"] == gid && g["deleted"] != true),
                "group_not_found"
            );
            lists
                .iter()
                .filter(|l| l["group_id"] == gid)
                .map(|l| l["id"].as_str().unwrap().to_owned())
                .collect()
        } else {
            BTreeSet::new()
        };
        if scope == "list" {
            let lid = id(v, "list_id")?;
            ensure!(
                lists.iter().any(|l| l["id"] == lid && l["deleted"] != true),
                "list_not_found"
            );
        }
        let include_deleted = option(v, "include_deleted", false)?;
        let include_completed = option(v, "include_completed", true)?;
        let include_files = option(v, "include_attachments", false)?;
        let include_series = option(v, "include_series", false)?;
        let rows = match scope {
            "selected" => Self::project_tasks(self.selected_tasks(&v["ids"])?, &lists, &tags),
            "filter" => self.filtered_tasks(&v["query"], &lists, &tags, preview)?,
            "all" => self.tasks_with(&lists, &tags)?,
            "group" => self
                .tasks_with(&lists, &tags)?
                .into_iter()
                // A deleted list can be exported as trash metadata. Its tasks
                // are unassigned and no longer belong to the former group.
                .filter(|t| {
                    t["unassigned"] != true
                        && lists_in_group.contains(t["list_id"].as_str().unwrap())
                })
                .collect(),
            "list" => self
                .tasks_with(&lists, &tags)?
                .into_iter()
                .filter(|t| t["list_id"] == v["list_id"])
                .collect(),
            _ => anyhow::bail!("invalid export scope"),
        };

        // One scope query per command. Decide inclusion and file/rule policy
        // once, then project either review rows or portable task records.
        let member_count = rows.len();
        let mut projected = Vec::with_capacity(member_count);
        let mut included = 0usize;
        let mut list_ids = BTreeSet::new();
        let mut tag_ids = BTreeSet::new();
        let mut group_ids = BTreeSet::new();
        for mut row in rows {
            let deleted = !include_deleted && row["deleted"] == true;
            let completed = !include_completed && row["state"] == "completed";
            let keep = !deleted && !completed;
            if keep {
                ensure!(
                    !include_series || row["conflicts"]["recurrence"].is_null(),
                    "resolve_recurrence_conflict"
                );
                included += 1;
            } else if !preview {
                continue;
            }
            if !include_files || !keep {
                row["attachments"] = json!([]);
            }
            if preview {
                let series_rule = keep && include_series && !row["recurrence"].is_null();
                let rule_digest = series_rule
                    .then(|| preview_digest(&row["recurrence"], ""))
                    .transpose()?;
                // Raw date/time intents only. A timezone change may change
                // due_day or due_minute without changing the exported task.
                let content_digest = preview_digest(
                    [
                        &row["title"],
                        &row["priority"],
                        &row["planned_date"],
                        &row["due"],
                        &row["reminder"],
                        &row["steps"],
                    ],
                    string(&row, "notes")?,
                )?;
                row.as_object_mut()
                    .context("invalid task")?
                    .retain(|k, _| MEMBER_FIELDS.contains(&k.as_str()));
                // Older rows may omit nullable properties. On the wire,
                // explicit absence and a truncated receipt must differ.
                for key in ["planned_date", "due", "completed_at"] {
                    if row.get(key).is_none() {
                        row[key] = Value::Null;
                    }
                }
                let mut excluded = Vec::new();
                if deleted {
                    excluded.push(Value::from("deleted"));
                }
                if completed {
                    excluded.push(Value::from("completed"));
                }
                row["excluded"] = Value::Array(excluded);
                row["series_rule"] = series_rule.into();
                row["content_digest"] = content_digest.into();
                row["rule_digest"] = rule_digest.into();
            } else {
                row.as_object_mut().context("invalid task")?.retain(|k, _| {
                    TASK_FIELDS.contains(&k.as_str()) && (include_series || k != "recurrence")
                });
                if let Some(source) = row.get_mut("source") {
                    flatten_source(source);
                }
                list_ids.insert(string(&row, "list_id")?.to_owned());
                tag_ids.extend(strings(&row["tag_ids"])?);
            }
            projected.push(row);
        }

        let mut attachments = BTreeMap::new();
        let mut references = 0usize;
        let mut total_bytes = 0usize;
        if include_files {
            for row in &projected {
                for a in objects(row, "attachments")? {
                    let (hash, size) = crate::transfer::validate_attachment(a)?;
                    references += 1;
                    if let Some(previous) = attachments.insert(hash, a) {
                        ensure!(
                            previous["size"] == a["size"],
                            "inconsistent attachment {hash}"
                        );
                    } else {
                        total_bytes += size;
                        ensure!(
                            total_bytes <= 80 * 1024 * 1024,
                            "export attachment size_limit"
                        );
                    }
                }
            }
        }
        if preview {
            let mut report = json!({
                "member_count":member_count, "tasks":included,
                "files":attachments.len(), "attachments":references,
                "revision":self.sync_heads()?
            });
            report["members"] = Value::Array(projected);
            return Ok(report);
        }
        let mut files = serde_json::Map::new();
        for (hash, meta) in attachments {
            files.insert(
                hash.to_owned(),
                Value::String(STANDARD.encode(self.blob(meta)?)),
            );
        }
        if scope == "list" {
            list_ids.insert(string(v, "list_id")?.to_owned());
        }
        if scope == "group" {
            group_ids.insert(string(v, "group_id")?.to_owned());
        }
        let lists: Vec<_> = lists
            .iter()
            .filter(|l| {
                let id = l["id"].as_str().unwrap();
                list_ids.contains(id)
                    || (all || lists_in_group.contains(id))
                        && (include_deleted || l["deleted"] != true)
            })
            .map(|l| {
                if let Some(g) = l["group_id"].as_str() {
                    group_ids.insert(g.to_owned());
                }
                select(l, CATEGORY_FIELDS)
            })
            .collect();
        let categories = |items: &[Value], ids: &BTreeSet<String>| {
            items
                .iter()
                .filter(|v| {
                    ids.contains(v["id"].as_str().unwrap())
                        || all && (include_deleted || v["deleted"] != true)
                })
                .map(|v| select(v, CATEGORY_FIELDS))
                .collect::<Vec<_>>()
        };
        let mut doc = json!({
            "format":"listcove-json", "schema_version":1, "exported_at":now(), "scope":v,
            "options":{
                "include_completed":include_completed, "include_deleted":include_deleted,
                "include_attachments":include_files, "series_rules":include_series,
                "views":false, "conflicts":false
            },
            "warnings":["snapshot_without_history_conflicts_or_views"]
        });
        // Move existing values, especially encoded files, into the envelope.
        doc["groups"] = Value::Array(categories(&groups, &group_ids));
        doc["lists"] = Value::Array(lists);
        doc["tags"] = Value::Array(categories(&tags, &tag_ids));
        doc["tasks"] = Value::Array(projected);
        doc["files"] = Value::Object(files);
        Ok(doc)
    }
    pub(crate) fn preview_import(&self, d: &Value) -> Result<Value> {
        Self::validate_import(d, |_, _| {})
    }
    fn validate_import(d: &Value, mut verified_file: impl FnMut(&str, Vec<u8>)) -> Result<Value> {
        keys(
            d,
            &[
                "format",
                "schema_version",
                "exported_at",
                "scope",
                "options",
                "groups",
                "lists",
                "tags",
                "tasks",
                "files",
                "warnings",
            ],
        )?;
        ensure!(
            d["format"] == "listcove-json" && d["schema_version"] == 1,
            "unsupported JSON version"
        );
        let warnings = match d.get("warnings") {
            None => &[][..],
            Some(Value::Array(items)) if items.iter().all(Value::is_string) => items.as_slice(),
            _ => anyhow::bail!("invalid warnings: expected an array of strings"),
        };
        let opts = &d["options"];
        keys(
            opts,
            &[
                "include_completed",
                "include_deleted",
                "include_attachments",
                "series_rules",
                "views",
                "conflicts",
            ],
        )?;
        for key in opts.as_object().unwrap().keys() {
            ensure!(opts[key].is_boolean(), "invalid option {key}");
        }
        ensure!(
            opts["views"] != true && opts["conflicts"] != true,
            "unsupported snapshot options"
        );
        let mut refs = BTreeMap::new();
        for k in ["groups", "lists", "tags", "tasks"] {
            let mut seen = BTreeSet::new();
            for row in objects(d, k)? {
                keys(
                    row,
                    if k == "tasks" {
                        TASK_FIELDS
                    } else {
                        CATEGORY_FIELDS
                    },
                )?;
                ensure!(
                    seen.insert(id(row, "id")?.to_owned()),
                    "duplicate_id in {k}"
                );
                ensure!(row["deleted"].is_boolean(), "invalid tombstone");
                if k != "lists" {
                    ensure!(row.get("group_id").is_none(), "invalid field group_id");
                }
                if k != "tasks" {
                    title(row, "name")?;
                }
            }
            refs.insert(k, seen);
        }
        for l in objects(d, "lists")? {
            if !l["group_id"].is_null() {
                ensure!(refs["groups"].contains(id(l, "group_id")?), "unknown_group");
            }
        }
        let mut file_refs = BTreeMap::new();
        let files = d["files"].as_object().context("invalid_files")?;
        let mut occurrences = BTreeSet::new();
        // Counts describe the validated rows, not optional flags supplied by a file.
        let (mut completed, mut deleted, mut attachments, mut series_rules) =
            (0usize, 0usize, 0usize, 0usize);
        for task in objects(d, "tasks")? {
            if let Some(rule) = task.get("recurrence").filter(|r| !r.is_null()) {
                ensure!(
                    opts["series_rules"] == true && task["series_id"].is_null(),
                    "invalid recurrence opt-in"
                );
                keys(
                    rule,
                    &["start", "until", "frequency", "interval", "timezone"],
                )?;
                recurrence::validate(rule)?;
                series_rules += 1;
            }
            if !task["series_id"].is_null() {
                let original = day(string(task, "original_date")?)?;
                ensure!(
                    occurrences.insert((id(task, "series_id")?, original)),
                    "duplicate occurrence"
                );
            } else if !task["original_date"].is_null() {
                day(string(task, "original_date")?)?;
            }
            title(task, "title")?;
            ensure!(refs["lists"].contains(id(task, "list_id")?), "unknown_list");
            let mut names = BTreeSet::new();
            for tag in objects(task, "tag_ids")? {
                let tag = tag.as_str().context("invalid_id")?;
                valid_id(tag)?;
                ensure!(refs["tags"].contains(tag), "unknown_tag");
                ensure!(names.insert(tag), "duplicate_tag");
            }
            ensure!(
                matches!(task["state"].as_str(), Some("open" | "completed")),
                "invalid state"
            );
            ensure!(
                matches!(task["priority"].as_str(), Some("normal" | "important")),
                "invalid_priority"
            );
            ensure!(
                task["notes"].as_str().is_some_and(|n| n.len() <= 262144),
                "invalid notes"
            );
            chrono::DateTime::parse_from_rfc3339(string(task, "created_at")?)?;
            chrono::DateTime::parse_from_rfc3339(string(task, "updated_at")?)?;
            if task["state"] == "completed" {
                chrono::DateTime::parse_from_rfc3339(string(task, "completed_at")?)?;
                completed += 1;
            } else {
                ensure!(task["completed_at"].is_null(), "invalid completed_at");
            }
            for k in ["planned_date", "due", "reminder"] {
                date_fields(k, &task[k])?;
            }
            deleted += usize::from(task["deleted"] == true);
            names.clear();
            for step in objects(task, "steps")? {
                keys(step, &["id", "title", "completed"])?;
                ensure!(names.insert(id(step, "id")?), "duplicate step");
                title(step, "title")?;
                ensure!(step["completed"].is_boolean(), "invalid step");
            }
            names.clear();
            for a in objects(task, "attachments")? {
                attachments += 1;
                keys(a, &["id", "sha256", "size", "name"])?;
                ensure!(names.insert(id(a, "id")?), "duplicate attachment");
                let (hash, n) = crate::transfer::validate_attachment(a)?;
                let encoded = files
                    .get(hash)
                    .and_then(|v| v.as_str())
                    .context("missing attachment")?;
                ensure!(encoded.len() == n.div_ceil(3) * 4, "attachment_size");
                if let Some(previous) = file_refs.insert(hash, n) {
                    ensure!(previous == n, "inconsistent attachment size: {hash}");
                } else {
                    let raw = STANDARD.decode(encoded)?;
                    ensure!(
                        raw.len() == n && digest(&raw) == hash,
                        "attachment size or digest mismatch: {hash}"
                    );
                    verified_file(hash, raw);
                }
            }
        }
        ensure!(file_refs.len() == files.len(), "unused_attachment");
        Ok(json!({
            "tasks": refs["tasks"].len(), "groups": refs["groups"].len(),
            "lists": refs["lists"].len(), "tags": refs["tags"].len(),
            "completed": completed, "deleted": deleted, "series_rules": series_rules,
            "attachments": attachments, "files": files.len(), "warnings": warnings
        }))
    }
    pub(crate) fn import_document(
        &self,
        e: &mut Edit,
        d: &Value,
        batch: &mut transfer::BlobBatch,
    ) -> Result<Value> {
        let mut verified = Vec::new();
        Self::validate_import(d, |hash, bytes| verified.push((hash.to_owned(), bytes)))?;
        let mut ids = BTreeMap::new();
        let mut tombstones = Vec::new();
        for (k, kind) in [("groups", "group"), ("lists", "list"), ("tags", "tag")] {
            for r in objects(d, k)? {
                let mut body = json!({"name":r["name"]});
                if let Some(g) = r["group_id"].as_str() {
                    body["group_id"] = json!(ids[&("group", g.to_owned())]);
                }
                let obj = commands::category(e, kind, &body)?;
                let new = string(&obj, "id")?.to_owned();
                if r["deleted"] == true {
                    tombstones.push((kind, new.clone()));
                }
                ids.insert((kind, string(r, "id")?.to_owned()), new);
            }
        }
        for (hash, bytes) in verified {
            self.store_verified_blob(&hash, &bytes, batch)?;
        }
        let series: BTreeMap<_, _> = objects(d, "tasks")?
            .iter()
            .filter(|r| !r["recurrence"].is_null())
            .map(|r| (r["id"].as_str().unwrap(), uid()))
            .collect();
        let mut result = Vec::new();
        for r in objects(d, "tasks")? {
            let mut raw = select(
                r,
                &[
                    "title",
                    "notes",
                    "priority",
                    "planned_date",
                    "due",
                    "reminder",
                ],
            );
            raw["list_id"] = json!(ids[&("list", string(r, "list_id")?.to_owned())]);
            raw["tag_ids"] = json!(
                strings(&r["tag_ids"])?
                    .iter()
                    .map(|t| &ids[&("tag", t.clone())])
                    .collect::<Vec<_>>()
            );
            let parent = r["series_id"].as_str().and_then(|id| series.get(id));
            let new_id = if let Some(parent) = parent {
                format!("r-{}-{}", parent, string(r, "original_date")?)
            } else {
                series.get(string(r, "id")?).cloned().unwrap_or_else(uid)
            };
            let tid = new_id.as_str();
            let mut initial = commands::create_at(e, &raw, tid)?;
            if let Some(parent) = parent {
                field(e.doc, "task", tid, "series_id", &json!(parent))?;
                field(e.doc, "task", tid, "original_date", &r["original_date"])?;
            }
            if !r["recurrence"].is_null() {
                initial["recurrence"] = recurrence::validate(&r["recurrence"])?;
                field(e.doc, "task", tid, "recurrence", &initial["recurrence"])?;
            }
            let mut source = select(r, SOURCE_FIELDS);
            flatten_source(&mut source);
            field(e.doc, "task", tid, "source", &source)?;
            if r["state"] == "completed" {
                initial["state"] = r["state"].clone();
                initial["completed_at"] = r["completed_at"].clone();
                field(
                    e.doc,
                    "task",
                    tid,
                    "decision",
                    &json!({"state":"completed","completed_at":r["completed_at"],"choice":uid()}),
                )?;
            }
            if r["deleted"] == true {
                field(e.doc, "task", tid, "deleted", &json!(uid()))?;
            }
            for (key, prefix) in [("steps", "step"), ("attachments", "attachment")] {
                for item in objects(r, key)? {
                    let mut body = item.clone();
                    body.as_object_mut().unwrap().remove("id");
                    field(e.doc, "task", tid, &format!("{prefix}.{}", uid()), &body)?;
                }
            }
            initial["source"] = source;
            e.add_initial_event(tid, "import_copy", initial)?;
            result.push(tid.to_owned());
        }
        for (kind, id) in tombstones {
            field(e.doc, kind, &id, "deleted", &json!(uid()))?;
            e.touch(kind, &id);
        }
        Ok(json!({"ids":result,"tasks":result.len()}))
    }
}

#[cfg(test)]
#[test]
fn selected_export_seeks_tasks_by_the_complete_primary_key() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let ws = Workspace::open(dir.path())?;
    let mut plan = ws
        .conn
        .prepare(&format!("EXPLAIN QUERY PLAN {SELECTED_TASKS}"))?;
    let details = plan
        .query_map([r#"["one","two"]"#], |row| row.get::<_, String>(3))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    println!("Selected task plan {details:?}");
    assert!(
        !details.iter().any(|s| s.contains("TEMP B-TREE")),
        "{details:?}"
    );
    assert!(
        details
            .iter()
            .any(|s| s.contains("SEARCH t ") && s.contains("kind=? AND id=?")),
        "{details:?}"
    );
    Ok(())
}
