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

fn key(name: &str) -> String {
    // Match the browser's NFC and collapsed ECMAScript whitespace.
    ComposingNormalizer::new_nfc()
        .normalize(name)
        .split(|c: char| c == '\u{feff}' || c != '\u{85}' && c.is_whitespace())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn duplicates<'a>(keys: impl Iterator<Item = &'a str>) -> HashSet<&'a str> {
    let mut seen = HashSet::new();
    keys.filter(|k| !seen.insert(*k)).collect()
}

// Use directory order to break collisions, including names deliberately
// equal to a generated path or to a path with a short ID suffix.
fn distinguish(names: &mut Names, reserved: Option<&str>) {
    let keys: Vec<_> = names.values().map(|n| key(n)).collect();
    let mut repeated = duplicates(keys.iter().map(String::as_str));
    if let Some(label) = reserved {
        repeated.insert(label);
    }
    if repeated.is_empty() {
        return;
    }
    let mut used: HashSet<_> = keys.iter().cloned().collect();
    for ((id, name), normalized) in names.iter_mut().zip(&keys) {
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
        if used.contains(&key(&label)) {
            label = format!("{name} · {id}");
        }
        while !used.insert(key(&label)) {
            label.push('·');
        }
        *name = label;
    }
}

#[derive(Default)]
pub(super) struct Directory {
    names: Names,
    groups: HashMap<&'static str, Names>,
    // Only store additional facts for lists that actually need them.
    qualifiers: HashMap<String, Value>,
}

impl Directory {
    pub(super) fn build(lists: &[Value], groups: &[Value]) -> Result<Self> {
        #[cfg(test)]
        tests::BUILDS.set(tests::BUILDS.get() + 1);
        let live = |row: &&Value| row["deleted"] != true;
        let mut directory = Directory::default();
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
        let keys: Vec<_> = directory.names.values().map(|n| key(n)).collect();
        for (lang, inbox, unassigned, ungrouped) in [
            ("zh-CN", "收集箱", "未归属清单", "无分组"),
            ("en", "Inbox", "Unassigned", "Ungrouped"),
        ] {
            // A group can also be the explicitly selected destination of a
            // new list, even when no existing list needs a qualified name.
            let group_labels = directory.groups.entry(lang).or_default();
            for row in groups.iter().filter(live) {
                group_labels.insert(string(row, "id")?.into(), string(row, "name")?.into());
            }
            distinguish(group_labels, Some(ungrouped));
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
                    .filter(|gid| group_labels.contains_key(*gid));
                let prefix = parent.map_or(ungrouped, |gid| group_labels[gid].as_str());
                *label = format!("{prefix} / {label}");
                qualified.insert(id.clone(), parent);
            }
            distinguish(&mut labels, None);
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
    pub(super) fn annotate(&self, row: &mut Value) {
        if let Some(info) = row["id"].as_str().and_then(|id| self.qualifiers.get(id)) {
            row["qualifiers"] = info.clone();
        }
    }
}

impl Workspace {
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
                "resolve_category" if input["field"] == "group_id" => id(input, "candidate")?,
                _ => anyhow::bail!("invalid_field: expected_lists"),
            };
            let label = directory.groups[lang].get(dest).context("not_found")?;
            ensure!(
                group["id"] == dest && group["label"] == *label,
                "stale_version"
            );
        }
        for (id, item) in items {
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
            && item["qualifier"].is_null()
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

    thread_local!(pub(super) static BUILDS: Cell<usize> = const { Cell::new(0) });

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
}
