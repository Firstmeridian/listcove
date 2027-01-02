//! Display evidence belongs to the live directory, never to the CRDT or an
//! exported task. Compile it once per directory, before any view filtering.
use crate::{
    Workspace,
    model::{hash_version_part, id, object_keys, string},
};
use anyhow::{Context, Result, ensure};
use automerge::{ChangeHash, ROOT, ReadDoc};
use icu_normalizer::ComposingNormalizer;
use rusqlite::OptionalExtension;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};

type Names = BTreeMap<String, String>;

pub(super) fn key(name: &str) -> String {
    // Match the browser's NFC and collapsed ECMAScript whitespace.
    ComposingNormalizer::new_nfc()
        .normalize(name)
        .split(|c: char| c == '\u{feff}' || c != '\u{85}' && c.is_whitespace())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

// In the category UI these two characters can make a real destination
// indistinguishable from a reserved one. Never edit the stored text.
fn category_key(name: &str) -> String {
    if name.contains(['\u{200b}', '\u{2060}']) {
        key(&name.replace(['\u{200b}', '\u{2060}'], ""))
    } else {
        key(name)
    }
}

fn duplicates<'a>(keys: impl Iterator<Item = &'a str>) -> HashSet<&'a str> {
    let mut seen = HashSet::new();
    keys.filter(|k| !seen.insert(*k)).collect()
}

// Use directory order to break collisions, including names deliberately
// equal to a generated path or to a path with a short ID suffix.
fn distinguish(names: &Names, keys: &[String], reserved: Option<&str>) -> Names {
    let mut labels = Names::new();
    let mut repeated = duplicates(keys.iter().map(String::as_str));
    if let Some(label) = reserved
        && keys.iter().any(|key| key == label)
    {
        repeated.insert(label);
    }
    if repeated.is_empty() {
        return labels;
    }
    let mut used: HashSet<_> = keys.iter().cloned().collect();
    for ((id, name), normalized) in names.iter().zip(keys) {
        if !repeated.contains(normalized.as_str()) {
            continue;
        }
        let short = id
            .strip_prefix("draft-")
            .unwrap_or(id)
            .chars()
            .take(8)
            .collect::<String>();
        let mut label = format!("{name} · {short}");
        if !used.insert(category_key(&label)) {
            label = format!("{name} · {id}");
            let mut key = category_key(&label);
            while used.contains(&key) {
                label.push('·');
                key.push('·');
            }
            used.insert(key);
        }
        labels.insert(id.clone(), label);
    }
    labels
}

fn live_names(rows: &[Value]) -> Result<Names> {
    rows.iter()
        .filter(|row| row["deleted"] != true)
        .map(|row| Ok((string(row, "id")?.into(), string(row, "name")?.into())))
        .collect()
}

fn visible_keys(names: &Names) -> Vec<String> {
    names.values().map(|name| category_key(name)).collect()
}

fn verify_names(
    items: &serde_json::Map<String, Value>,
    names: &Names,
    labels: &Names,
) -> Result<()> {
    for (id, item) in items {
        #[cfg(test)]
        tests::CHECKS.set(tests::CHECKS.get() + 1);
        let name = names.get(id).context("stale_version")?;
        ensure!(
            item["name"] == *name && item["label"] == *labels.get(id).unwrap_or(name),
            "stale_version"
        );
    }
    Ok(())
}

// Names are indexed independently: adding or removing a tag has no bearing on
// a list path. The extra display map only contains ambiguous names.
pub(super) struct TagDirectory {
    names: Names,
    labels: Names,
}
impl TagDirectory {
    fn build(rows: &[Value]) -> Result<Self> {
        let names = live_names(rows)?;
        let labels = distinguish(&names, &visible_keys(&names), None);
        #[cfg(test)]
        {
            tests::TAG_BUILDS.set(tests::TAG_BUILDS.get() + 1);
            tests::TAG_ROWS.set(tests::TAG_ROWS.get() + names.len());
        }
        Ok(Self { names, labels })
    }
}

#[derive(Default)]
pub(super) struct Directory {
    names: Names,
    group_names: Names,
    groups: HashMap<&'static str, Names>,
    // Only store additional facts for lists that actually need them.
    qualifiers: HashMap<String, Value>,
}

impl Directory {
    pub(super) fn build(lists: &[Value], groups: &[Value]) -> Result<Self> {
        #[cfg(test)]
        tests::BUILDS.set(tests::BUILDS.get() + 1);
        let live = |row: &&Value| row["deleted"] != true;
        let mut directory = Directory {
            group_names: live_names(groups)?,
            ..Self::default()
        };
        let mut parents = HashMap::new();
        for row in lists.iter().filter(live) {
            let id = string(row, "id")?;
            directory
                .names
                .insert(id.into(), string(row, "name")?.into());
            if let Some(group) = row["group_id"].as_str() {
                parents.insert(id, group);
            }
        }
        // Normalize each user name once. Only the inbox and reserved
        // destinations depend on locale. Do not copy a unique-name catalog.
        let keys = visible_keys(&directory.names);
        let group_keys = visible_keys(&directory.group_names);
        for (lang, inbox, unassigned, ungrouped) in [
            ("zh-CN", "收集箱", "未归属清单", "无分组"),
            ("en", "Inbox", "Unassigned", "Ungrouped"),
        ] {
            // A group can also be the explicitly selected destination of a
            // new list, even when no existing list needs a qualified name.
            let group_labels = directory.groups.entry(lang).or_insert_with(|| {
                distinguish(&directory.group_names, &group_keys, Some(ungrouped))
            });
            let display_keys = || {
                directory
                    .names
                    .keys()
                    .zip(&keys)
                    .map(|(id, key)| if id == "inbox" { inbox } else { key.as_str() })
            };
            let mut repeated = duplicates(display_keys());
            if repeated.is_empty() && !display_keys().any(|key| key == unassigned) {
                continue;
            }
            repeated.insert(unassigned);
            let mut labels = directory.names.clone();
            if let Some(name) = labels.get_mut("inbox") {
                *name = inbox.into();
            }
            let mut qualified = HashMap::new();
            for ((id, label), display_key) in labels.iter_mut().zip(display_keys()) {
                if !repeated.contains(display_key) {
                    continue;
                }
                let parent = parents
                    .get(id.as_str())
                    .copied()
                    .filter(|gid| directory.group_names.contains_key(*gid));
                let prefix = parent.map_or(ungrouped, |gid| {
                    group_labels
                        .get(gid)
                        .unwrap_or(&directory.group_names[gid])
                        .as_str()
                });
                *label = format!("{prefix} / {label}");
                qualified.insert(id.clone(), parent);
            }
            let suffixes = distinguish(&labels, &visible_keys(&labels), None);
            labels.extend(suffixes);
            for (id, label) in labels {
                let raw = if id == "inbox" {
                    inbox
                } else {
                    &directory.names[&id]
                };
                if raw != label {
                    let mut evidence = json!({"label":label});
                    if let Some(group) = qualified.get(&id) {
                        evidence["group_id"] = json!(group);
                    }
                    directory.qualifiers.entry(id).or_default()[lang] = evidence;
                }
            }
        }
        Ok(directory)
    }
    pub(super) fn list_label(&self, id: &str, lang: &str) -> Result<&str> {
        if let Some(label) = self
            .qualifiers
            .get(id)
            .and_then(|q| q[lang]["label"].as_str())
        {
            return Ok(label);
        }
        if id == "inbox" {
            return Ok(if lang == "en" { "Inbox" } else { "收集箱" });
        }
        self.names
            .get(id)
            .map(String::as_str)
            .context("missing list")
    }

    pub(super) fn annotate(&self, row: &mut Value) {
        #[cfg(test)]
        tests::ANNOTATIONS.set(tests::ANNOTATIONS.get() + 1);
        if let Some(info) = row["id"].as_str().and_then(|id| self.qualifiers.get(id)) {
            row["qualifiers"] = info.clone();
        }
    }
}

impl Workspace {
    fn tag_directory(&self, rows: Option<&[Value]>) -> Result<&TagDirectory> {
        if let Some(tags) = self.tag_labels.get() {
            return Ok(tags);
        }
        let tags = match rows {
            Some(rows) => TagDirectory::build(rows)?,
            None => TagDirectory::build(&self.rows("tag")?)?,
        };
        Ok(self.tag_labels.get_or_init(|| tags))
    }

    // Return only the overrides. The original rows, their versions and all
    // public list_tags, snapshot and exchange results retain the raw names.
    pub(super) fn category_labels(
        &self,
        directory: &Directory,
        rows: &[Value],
    ) -> Result<Option<Value>> {
        let tags = &self.tag_directory(Some(rows))?.labels;
        if tags.is_empty() && directory.groups.values().all(Names::is_empty) {
            return Ok(None);
        }
        Ok(Some(json!({"tags":tags,"groups":directory.groups})))
    }

    /// Verify the desktop's explicit additions and removals at first write.
    /// The host separately binds the set of IDs to the submitted changes.
    pub fn verify_tag_labels(&self, expected: &Value) -> Result<()> {
        let items = expected
            .as_object()
            .context("invalid_field: expected_tags")?;
        if items.is_empty() {
            return Ok(());
        }
        let tags = self.tag_directory(None)?;
        verify_names(items, &tags.names, &tags.labels)
    }

    /// Restoring a tag set can also remove later memberships. Check both
    /// sides of the comparison, even if a namesake alone changed a label.
    /// The domain command checks the event against expected_names separately.
    pub fn verify_restore_tags(&self, input: &Value, expected: &Value) -> Result<()> {
        let items = expected
            .as_object()
            .context("invalid_field: expected_tags")?;
        let desired = input["expected_names"]
            .as_object()
            .context("invalid_field: expected_names")?;
        let tags = self.tag_directory(None)?;
        for key in desired.keys() {
            ensure!(tags.names.contains_key(key), "restore_tag_unavailable");
            ensure!(items.contains_key(key), "invalid_field: expected_tags");
        }
        // Read only this task's membership. Deleted tags remain in the
        // native record but were not shown in the current effective set.
        let mut query = self.conn.prepare_cached(
            "SELECT j.value FROM object t CROSS JOIN json_each(t.body, '$.tag_ids') j
             WHERE t.kind='task' AND t.id=?",
        )?;
        let mut count = desired.len();
        let mut current = query.query([id(input, "id")?])?;
        while let Some(row) = current.next()? {
            let key = row.get_ref(0)?.as_str()?;
            if tags.names.contains_key(key) && !desired.contains_key(key) {
                ensure!(items.contains_key(key), "stale_version");
                count += 1;
            }
        }
        ensure!(items.len() == count, "stale_version");
        verify_names(items, &tags.names, &tags.labels)
    }

    /// A category may acquire or lose a suffix even if its version did not
    /// change. Keep the core's version check in addition to this UI check.
    pub fn check_catalog_target(
        &self,
        op: &str,
        input: &Value,
        expected: Option<&Value>,
    ) -> Result<()> {
        let kind = match op {
            "rename_tag" | "delete_tag" => "tag",
            "rename_group" | "delete_group" => "group",
            "resolve_category" => string(input, "kind")?,
            _ => anyhow::bail!("invalid_field: expected_category"),
        };
        let expected = expected.context("invalid_field: expected_category")?;
        let lang = string(expected, "lang")?;
        let items = expected["items"]
            .as_object()
            .context("invalid_field: expected_category")?;
        ensure!(
            matches!(lang, "en" | "zh-CN") && matches!(kind, "tag" | "group"),
            "invalid_field: expected_category"
        );
        ensure!(
            input["expected_version"].is_string(),
            "expected_version_required"
        );
        ensure!(
            items.len() == 1 && items.contains_key(id(input, "id")?),
            "stale_version"
        );
        if kind == "tag" {
            self.verify_tag_labels(&expected["items"])
        } else {
            let directory = self.list_directory()?;
            verify_names(items, &directory.group_names, &directory.groups[lang])
        }
    }

    pub(super) fn list_directory(&self) -> Result<&Directory> {
        if let Some(index) = self.directory_labels.get() {
            return Ok(index);
        }
        let ready = Directory::build(&self.rows("list")?, &self.rows("group")?)?;
        Ok(self.directory_labels.get_or_init(|| ready))
    }
    // Check one historical register only on a list-version mismatch.
    // All *other* registers use today's native operation IDs, including
    // every conflicting candidate. Thus even a rename and undo cannot pass
    // as a group-only change. No fork or replay of the task history.
    fn version_with_prior_group(&self, list: &str, revision: &str) -> Result<String> {
        let heads = revision
            .split(',')
            .map(str::parse::<ChangeHash>)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| anyhow::anyhow!("stale_version"))?;
        ensure!(
            ReadDoc::get_missing_deps(&self.doc, &heads).is_empty(),
            "stale_version"
        );
        let prefix = object_keys("list", list);
        let mut registers = BTreeMap::new();
        for item in self
            .doc
            .map_range(ROOT, prefix.clone()..format!("{prefix}~"))
        {
            let field = &item.key[prefix.len()..];
            if field != "group_id" {
                registers.insert(field.to_owned(), self.doc.get_all(ROOT, item.key.as_ref())?);
            }
        }
        let old = self
            .doc
            .get_all_at(ROOT, format!("{prefix}group_id"), &heads)?;
        if !old.is_empty() {
            registers.insert("group_id".into(), old);
        }
        let mut hash = Sha256::new();
        for (field, mut ops) in registers {
            hash_version_part(&mut hash, &field);
            ops.sort_by(|a, b| a.1.cmp(&b.1));
            for (_, op) in ops {
                hash_version_part(&mut hash, &op.to_string());
            }
        }
        Ok(format!("{:x}", hash.finalize()))
    }

    /// The host holds the same lock through validation and dispatch. The
    /// key is always a list ID. Return a replacement extension precondition
    /// only if the complete old version proves a group-only change.
    pub fn check_list_labels(
        &self,
        op: &str,
        input: &Value,
        expected: &Value,
    ) -> Result<Option<String>> {
        let lang = string(expected, "lang")?;
        let items = expected["items"]
            .as_object()
            .context("invalid_field: expected_lists")?;
        let selected_group = expected.get("group");
        ensure!(
            matches!(lang, "zh-CN" | "en") && (!items.is_empty() || selected_group.is_some()),
            "invalid_field: expected_lists"
        );
        // Reject a well-formed description of a *different* list as well.
        // Tasks can move without changing either directory entry.
        let require = |list: &str| {
            ensure!(items.contains_key(list), "stale_version");
            Ok::<_, anyhow::Error>(())
        };
        let restoring = op == "restore_field" && input["field"] == "list_id";
        match op {
            "create_list" => ensure!(selected_group.is_some(), "invalid_field: expected_lists"),
            "reorder" | "save_view" => require(id(input, "list_id")?)?,
            "rename_list" | "delete_list" | "resolve_category" => require(id(input, "id")?)?,
            "file_attachment" => require(id(&input["expected_target"], "list_id")?)?,
            "ai_grant" => {
                for list in input["list_ids"].as_array().context("invalid list scope")? {
                    require(list.as_str().context("invalid list id")?)?;
                }
            }
            _ => {
                if op != "save_task" || !input["id"].is_null() {
                    let current: String = self.conn.prepare_cached(
                        "SELECT json_extract(body,'$.list_id') FROM object WHERE kind='task' AND id=?"
                    )?.query_row([id(input, "id")?], |r| r.get(0)).optional()?.context("not_found")?;
                    require(&current)?;
                }
                if op == "save_task"
                    && let Some(dest) = input["task"]["list_id"].as_str()
                {
                    require(dest)?;
                }
                if restoring {
                    for dest in input["expected_names"]
                        .as_object()
                        .context("invalid_field: expected_names")?
                        .keys()
                    {
                        require(dest)?;
                    }
                }
            }
        }
        let directory = self.list_directory()?;
        if let Some(group) = selected_group {
            let dest = match op {
                "create_list" | "rename_list" => id(input, "group_id")?,
                "save_task" => id(&input["new_list"], "group_id")?,
                "resolve_category" if input["field"] == "group_id" => id(input, "candidate")?,
                _ => anyhow::bail!("invalid_field: expected_lists"),
            };
            let label = directory.groups[lang]
                .get(dest)
                .or_else(|| directory.group_names.get(dest))
                .context("not_found")?;
            ensure!(
                group["id"] == dest
                    && group["label"] == *label
                    && group
                        .get("name")
                        .is_none_or(|name| name == &directory.group_names[dest]),
                "stale_version"
            );
        }
        for (id, item) in items {
            #[cfg(test)]
            tests::LIST_CHECKS.set(tests::LIST_CHECKS.get() + 1);
            match directory.names.get(id) {
                None if !item.is_null() => {
                    // Keep the domain's actionable error for a deleted destination.
                    ensure!(op != "generate_occurrences", "recurrence_list_unavailable");
                    ensure!(
                        !restoring || input["expected_names"].get(id).is_none(),
                        "restore_list_unavailable"
                    );
                    anyhow::bail!("stale_version");
                }
                None => (),
                Some(name) => {
                    let qualifier = directory
                        .qualifiers
                        .get(id)
                        .map_or(&Value::Null, |q| &q[lang]);
                    ensure!(
                        item["name"] == *name && &item["qualifier"] == qualifier,
                        "stale_version"
                    );
                }
            }
        }
        if let Some(version) = input["expected_list_version"].as_str()
            && let Some(revision) = expected["observed_at"].as_str()
            && let Some((list, item)) = items.iter().next()
            && items.len() == 1
            && !item.is_null()
            // A bare suffix is independent of group membership. An explicit
            // null means the "Ungrouped" path was part of the decision.
            && item["qualifier"].get("group_id").is_none()
        {
            let current: String = self
                .conn
                .prepare_cached(
                    "SELECT json_extract(body,'$.version') FROM object WHERE kind='list' AND id=?",
                )?
                .query_row([list], |r| r.get(0))?;
            if current != version {
                ensure!(
                    self.version_with_prior_group(list, revision)? == version,
                    "stale_version"
                );
                return Ok(Some(current));
            }
        }
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use tempfile::tempdir;

    thread_local! {
        pub(super) static BUILDS: Cell<usize> = const { Cell::new(0) };
        pub(super) static TAG_BUILDS: Cell<usize> = const { Cell::new(0) };
        pub(super) static TAG_ROWS: Cell<usize> = const { Cell::new(0) };
        pub(super) static ANNOTATIONS: Cell<usize> = const { Cell::new(0) };
        pub(super) static LIST_CHECKS: Cell<usize> = const { Cell::new(0) };
        pub(super) static CHECKS: Cell<usize> = const { Cell::new(0) };
    }

    #[test]
    fn normalized_paths_and_generated_suffixes_never_alias_real_choices() -> Result<()> {
        let groups = [
            json!({"id":"team","name":"Work"}),
            json!({"id":"spare","name":"Ungrouped"}),
            json!({"id":"deleted","name":"Work","deleted":true}),
        ];
        let lists = [
            json!({"id":"a","name":"Café Plan","group_id":"team"}),
            json!({"id":"b","name":"Cafe\u{301}\u{feff} Plan","group_id":"deleted"}),
            json!({"id":"c","name":"Work / Café Plan"}),
            json!({"id":"d","name":"Work / Café Plan · a"}),
            json!({"id":"e","name":"Unassigned","group_id":"spare"}),
            json!({"id":"f","name":"未归属清单"}),
            json!({"id":"inbox","name":"Inbox"}),
            json!({"id":"abcdef01-a","name":"Inbox"}),
            json!({"id":"abcdef01-b","name":"Inbox"}),
        ];
        let dir = Directory::build(&lists, &groups)?;
        let q = &dir.qualifiers;
        assert_eq!(
            q["a"]["en"],
            json!({"label":"Work / Café Plan · a·","group_id":"team"})
        );
        assert_eq!(q["b"]["en"]["group_id"], Value::Null);
        assert_eq!(
            q["e"],
            json!({"en":{"label":"Ungrouped · spare / Unassigned","group_id":"spare"}})
        );
        assert_eq!(
            q["f"],
            json!({"zh-CN":{"label":"无分组 / 未归属清单","group_id":null}})
        );
        assert!(!q.contains_key("d"));
        for (lang, reserved) in [("en", "Unassigned"), ("zh-CN", "未归属清单")] {
            let mut shown = HashSet::from([reserved.to_string()]);
            for (id, name) in &dir.names {
                let default = if id == "inbox" && lang == "zh-CN" {
                    "收集箱"
                } else {
                    name
                };
                let label = q
                    .get(id)
                    .and_then(|v| v[lang]["label"].as_str())
                    .unwrap_or(default);
                assert!(shown.insert(key(label)), "ambiguous {lang} label for {id}");
            }
        }
        Ok(())
    }

    #[test]
    fn one_directory_serves_repeated_reads_until_a_committed_change() -> Result<()> {
        let dir = tempdir()?;
        let mut ws = Workspace::open(dir.path())?;
        let group = ws.command("create_group", json!({"name":"Work"}))?;
        let list = ws.command(
            "create_list",
            json!({"name":"Project","group_id":group["id"]}),
        )?;
        let task = ws.command(
            "save_task",
            json!({"task":{"title":"Check","list_id":list["id"]}}),
        )?;
        let request = json!({"id":task["id"],"include_list":true,"include_list_revision":true});
        let plain = json!({"lang":"en","items":{list["id"].as_str().unwrap():{"name":"Project"}}});
        BUILDS.set(0);
        ws.command("workspace_meta", json!({}))?;
        for invalid in [
            json!({"id":task["id"],"include_list_revision":true}),
            json!({"id":task["id"],"include_list":true,"include_list_revision":"true"}),
        ] {
            assert_eq!(
                ws.command("get_task", invalid).unwrap_err().to_string(),
                "invalid_field: include_list_revision"
            );
        }
        for n in 0..16 {
            ws.command(
                "update_task",
                json!({"id":task["id"],"notes":n.to_string()}),
            )?;
            ws.check_list_labels("add_step", &request, &plain)?;
            let detail = ws.command("get_task", request.clone())?;
            assert!(detail["active_list"].get("qualifiers").is_none());
            let meta = ws.command("workspace_meta", json!({}))?;
            assert_eq!(detail["active_list"]["observed_at"], meta["revision"]);
        }
        ws.command("create_tag", json!({"name":"Project"}))?;
        ws.conn.execute_batch("CREATE TEMP TRIGGER fail_write BEFORE INSERT ON object WHEN NEW.kind='list' BEGIN SELECT RAISE(ABORT,'test rollback'); END;")?;
        let twin = json!({"name":"Project"});
        let result = ws.command("create_list", twin.clone());
        assert!(result.unwrap_err().to_string().contains("test rollback"));
        ws.conn.execute_batch("DROP TRIGGER fail_write;")?;
        ws.check_list_labels("add_step", &request, &plain)?;
        assert_eq!(BUILDS.get(), 1);
        let twin = ws.command("create_list", twin)?;
        assert_eq!(
            ws.check_list_labels("add_step", &request, &plain)
                .unwrap_err()
                .to_string(),
            "stale_version"
        );
        let detail = ws.command("get_task", request.clone())?;
        let current = &detail["active_list"];
        assert_eq!(current["qualifiers"]["en"]["label"], "Work / Project");
        assert_eq!(current["version"], list["version"]);
        let qualified = json!({"lang":"en","items":{list["id"].as_str().unwrap():{"name":"Project","qualifier":current["qualifiers"]["en"]}}});
        ws.check_list_labels("add_step", &request, &qualified)?;
        assert_eq!(BUILDS.get(), 2);
        let other = tempdir()?;
        let mut peer = Workspace::open(other.path())?;
        peer.list_directory()?;
        let prior = BUILDS.get();
        peer.join_workspace(&ws.workspace_id()?, &ws.sync_snapshot()?)?;
        peer.check_list_labels("add_step", &request, &qualified)?;
        assert_eq!(BUILDS.get(), prior + 1);
        peer.command("rename_group", json!({"id":group["id"],"name":"Home"}))?;
        let sync = peer.sync_snapshot()?;
        ws.sync_merge(&sync)?;
        assert_eq!(
            ws.check_list_labels("add_step", &request, &qualified)
                .unwrap_err()
                .to_string(),
            "stale_version"
        );
        assert_eq!(
            ws.command("get_task", request.clone())?["active_list"]["qualifiers"]["en"]["label"],
            "Home / Project"
        );
        ws.sync_merge(&sync)?;
        ws.command("workspace_meta", json!({}))?;
        assert_eq!(BUILDS.get(), prior + 2);
        ws.command("delete_list", json!({"id":twin["id"]}))?;
        ws.check_list_labels("add_step", &request, &plain)?;
        assert_eq!(BUILDS.get(), prior + 3);
        assert!(
            ws.command("list_lists", json!({}))?["lists"]
                .as_array()
                .unwrap()
                .iter()
                .all(|list| list.get("qualifiers").is_none())
        );
        Ok(())
    }
    #[test]
    fn tags_and_groups_follow_commits_instead_of_attempts_or_receipts() -> Result<()> {
        let root = tempdir()?;
        let mut ws = Workspace::open(root.path())?;
        let tag = ws.command("create_tag", json!({"name":"Café One"}))?;
        let id = tag["id"].as_str().unwrap();
        let group = ws.command("create_group", json!({"name":"Ungrouped"}))?;
        let gid = group["id"].as_str().unwrap();
        let request = json!({"id":gid,"expected_version":group["version"]});
        let original = json!({id:{"name":tag["name"],"label":tag["name"]}});
        let meta = ws.command("workspace_meta", json!({}))?;
        let label = format!("Ungrouped · {}", &gid[..8]);
        assert_eq!(meta["category_labels"]["groups"]["en"][gid], label);
        assert!(meta["category_labels"]["groups"]["zh-CN"][gid].is_null());
        let expected = json!({"lang":"en","items":{gid:{"name":"Ungrouped","label":label}}});
        ws.check_catalog_target("delete_group", &request, Some(&expected))?;
        assert!(
            ws.check_catalog_target("delete_group", &request, None)
                .is_err()
        );
        for key in ["name", "label"] {
            let mut wrong = expected.clone();
            wrong["items"][gid][key] = json!("stale");
            assert_eq!(
                ws.check_catalog_target("delete_group", &request, Some(&wrong))
                    .unwrap_err()
                    .to_string(),
                "stale_version"
            );
        }
        ws.verify_tag_labels(&original)?;
        let builds = TAG_BUILDS.get();
        ws.conn.execute_batch("CREATE TEMP TRIGGER fail_tag BEFORE INSERT ON object WHEN NEW.kind='tag' BEGIN SELECT RAISE(ABORT,'rollback tag'); END;")?;
        let insert = json!({"task":{"title":"A"},"new_tags":[{"name":"Cafe\u{301}  One"}]});
        assert!(
            ws.command("save_task", insert.clone())
                .unwrap_err()
                .to_string()
                .contains("rollback tag")
        );
        ws.conn.execute_batch("DROP TRIGGER fail_tag;")?;
        assert_eq!(ws.command("workspace_meta", json!({}))?, meta);
        ws.command("create_list", json!({"name":"Unrelated"}))?;
        ws.verify_tag_labels(&original)?;
        assert_eq!(TAG_BUILDS.get(), builds);
        let task = ws.command("save_task", insert)?;
        assert_eq!(
            ws.verify_tag_labels(&original).unwrap_err().to_string(),
            "stale_version"
        );
        assert_eq!(TAG_BUILDS.get(), builds + 1);
        let short = format!("Café One · {}", &id[..8]);
        let current = json!({id:{"name":tag["name"],"label":short}});
        ws.verify_tag_labels(&current)?;
        let meta = ws.command("workspace_meta", json!({}))?;
        assert_eq!(meta["category_labels"]["tags"][id], short);
        assert_eq!(ws.command("list_tags", json!({}))?["tags"], meta["tags"]);
        assert_eq!(ws.command("snapshot", json!({}))?["tags"], meta["tags"]);

        let peer_dir = tempdir()?;
        let mut peer = Workspace::open(peer_dir.path())?;
        peer.command("workspace_meta", json!({}))?;
        let backup = root.path().join("verified.lcb");
        ws.command("backup", json!({"path":backup}))?;
        peer.command("restore_backup", json!({"path":backup}))?;
        peer.verify_tag_labels(&current)?;
        peer.command("delete_tag", json!({"id":task["tag_ids"][0]}))?;
        let bytes = peer.sync_snapshot()?;
        let before_merge = TAG_BUILDS.get();
        ws.sync_merge(&bytes)?;
        ws.verify_tag_labels(&original)?;
        ws.sync_merge(&bytes)?;
        assert!(ws.command("workspace_meta", json!({}))?["category_labels"]["tags"][id].is_null());
        assert_eq!(TAG_BUILDS.get(), before_merge + 1);
        assert_eq!(
            ws.verify_tag_labels(&current).unwrap_err().to_string(),
            "stale_version"
        );
        assert_eq!(
            ws.command("get_task", json!({"id":task["id"]}))?["tag_ids"],
            json!([])
        );
        Ok(())
    }

    #[test]
    fn display_and_write_checks_expand_directories_once_per_snapshot() -> Result<()> {
        for (list_count, task_count, tag_count) in [(8, 40, 8), (100, 500, 100), (100, 500, 500)] {
            let root = tempdir()?;
            let mut ws = Workspace::open(root.path())?;
            let mut lists = Vec::new();
            for n in 0..list_count {
                lists.push(ws.command("create_list", json!({"name":format!("Project {}",n/2)}))?);
            }
            let new_tags = (0..tag_count)
                .map(|n| json!({"name":format!("Pair {}",n/2)}))
                .collect::<Vec<_>>();
            let seed = ws.command(
                "save_task",
                json!({"task":{"title":"Seed","list_id":lists[0]["id"]},"new_tags":new_tags}),
            )?;
            let others = (1..task_count)
                .map(|n| json!({"title":format!("Task {n}"), "list_id":lists[n%list_count]["id"]}))
                .collect::<Vec<_>>();
            for chunk in others.chunks(50) {
                ws.command("create_tasks", json!({"tasks":chunk}))?;
            }
            for counter in [
                &BUILDS,
                &TAG_BUILDS,
                &TAG_ROWS,
                &CHECKS,
                &ANNOTATIONS,
                &LIST_CHECKS,
            ] {
                counter.set(0);
            }
            let first = ws.command("workspace_meta", json!({}))?;
            let mut expected = json!({});
            for tag in first["tags"].as_array().unwrap() {
                let id = tag["id"].as_str().unwrap();
                expected[id] =
                    json!({"name":tag["name"],"label":first["category_labels"]["tags"][id]});
            }
            assert_eq!(expected.as_object().unwrap().len(), tag_count);
            let rows = ws.command("search_tasks", json!({"view":"all"}))?;
            let tasks = rows["tasks"].as_array().unwrap();
            assert_eq!(tasks.len(), task_count);
            for row in tasks {
                let args = json!({"id":row["id"],"include_list":true});
                let detail = ws.command("get_task", args.clone())?;
                let list = &detail["active_list"];
                let label = &list["qualifiers"]["en"];
                assert_eq!(label.get("group_id"), Some(&Value::Null));
                let key = list["id"].as_str().unwrap();
                let basis =
                    json!({"lang":"en","items":{key:{"name":list["name"],"qualifier":label}}});
                ws.check_list_labels("check_task_selection", &args, &basis)?;
            }
            ws.verify_tag_labels(&expected)?;
            ws.command(
                "update_task",
                json!({"id":seed["id"],"notes":"No directory change"}),
            )?;
            ws.verify_tag_labels(&expected)?;
            let warm = ws.command("workspace_meta", json!({}))?;
            assert_eq!(warm["category_labels"], first["category_labels"]);
            assert_eq!((BUILDS.get(), TAG_BUILDS.get()), (1, 1));
            assert_eq!((TAG_ROWS.get(), CHECKS.get()), (tag_count, 2 * tag_count));
            assert_eq!(ANNOTATIONS.get(), (list_count + 1) * 2 + task_count);
            assert_eq!(LIST_CHECKS.get(), task_count);
            println!(
                "lists={list_count} tasks={task_count} tags={tag_count} builds={}/{} tag_rows={} tag_checks={} annotations={} list_checks={}",
                BUILDS.get(),
                TAG_BUILDS.get(),
                TAG_ROWS.get(),
                CHECKS.get(),
                ANNOTATIONS.get(),
                LIST_CHECKS.get()
            );
        }
        Ok(())
    }
}
