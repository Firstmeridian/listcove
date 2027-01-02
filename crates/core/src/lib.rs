//! The sole writer owns the native document and its local SQLite projections.
mod commands;
mod editor_time;
mod exchange;
mod history;
mod list_labels;
mod model;
pub mod query;
mod recurrence;
mod row_identity;
mod transfer;
mod zone;

use anyhow::{Context, Result, ensure};
use automerge::{ActorId, AutoCommit, ROOT, ReadDoc};
use fs2::FileExt;
use model::*;
pub use rusqlite;
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    path::{Path, PathBuf},
    time::Duration,
};
use uuid::Uuid;

const PROJECTION_VERSION: i64 = 2;
const SCHEMA:&str="
CREATE TABLE IF NOT EXISTS native(singleton INTEGER PRIMARY KEY CHECK(singleton=1), blob BLOB NOT NULL, heads TEXT NOT NULL, projection_heads TEXT NOT NULL, projection_version INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS local_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1), writer TEXT NOT NULL, author TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pending_workspace_adoption(origin TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS object(kind TEXT NOT NULL,id TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(kind,id));
CREATE TABLE IF NOT EXISTS activity(id TEXT PRIMARY KEY,task_id TEXT NOT NULL,body TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS activity_task ON activity(task_id);
CREATE TABLE IF NOT EXISTS conflict(kind TEXT NOT NULL,id TEXT NOT NULL,field TEXT NOT NULL,candidates TEXT NOT NULL,PRIMARY KEY(kind,id,field));
CREATE TABLE IF NOT EXISTS pending_import(singleton INTEGER PRIMARY KEY CHECK(singleton=1), workspace TEXT NOT NULL, writer TEXT NOT NULL, job TEXT NOT NULL, digest TEXT NOT NULL, created INTEGER NOT NULL, fingerprint TEXT);
CREATE TABLE IF NOT EXISTS command_receipt(client TEXT NOT NULL,op TEXT NOT NULL,key TEXT NOT NULL,input TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(client,op,key));";

// Match the partial projection index installed after the workspace opens.
const LIVE_LIST_COUNT: &str = "
    SELECT count(*) FROM object
     WHERE kind='task' AND json_extract(body,'$.deleted')=0
       AND json_extract(body,'$.list_id')=?";

// Read the clicked task, its current list and its effective tags together.
// CROSS JOIN keeps the task's tag IDs on the outside of the loop so each
// membership uses the (kind,id) index instead of scanning the whole catalog.
const TASK_IN_VIEW: &str = "
    SELECT t.body,
           (SELECT json_group_array(j.value ORDER BY j.key)
              FROM json_each(t.body, '$.tag_ids') j
              CROSS JOIN object g ON g.kind='tag' AND g.id=j.value
             WHERE json_extract(g.body, '$.deleted')=0),
           l.id,
           CASE WHEN ?2 THEN json_extract(l.body, '$.name') END,
           CASE WHEN ?3 THEN json_extract(l.body, '$.version') END
      FROM object t
      LEFT JOIN object l ON l.kind='list' AND l.id=json_extract(t.body, '$.list_id')
                        AND json_extract(l.body, '$.deleted')=0
     WHERE t.kind='task' AND t.id=?1";

pub struct Workspace {
    conn: Connection,
    doc: AutoCommit,
    root: PathBuf,
    writer: String,
    author: String,
    directory_labels: std::cell::OnceCell<list_labels::Directory>,
    tag_labels: std::cell::OnceCell<list_labels::TagDirectory>,
    row_index: std::cell::RefCell<Option<row_identity::Index>>,
    _lock: File,
}

struct NewReceipt<'a> {
    client: &'a str,
    key: &'a str,
    fingerprint: String,
    source_digest: Option<&'a str>,
}

impl NewReceipt<'_> {
    fn bind_import(&self, conn: &Connection) -> Result<()> {
        if let Some(source) = self.source_digest {
            conn.execute(
                "UPDATE pending_import SET fingerprint=? WHERE job=? AND digest=? AND fingerprint IS NULL",
                params![self.fingerprint,self.key,source],
            )?;
        }
        Ok(())
    }
}
fn heads(d: &mut AutoCommit) -> String {
    let mut h: Vec<_> = d.get_heads().iter().map(ToString::to_string).collect();
    h.sort();
    h.join(",")
}
fn actor(writer: &str) -> Result<ActorId> {
    Ok(ActorId::from(
        Uuid::parse_str(writer)?.as_bytes().as_slice(),
    ))
}

// V1 allowed a previously adopted empty document to be replaced again. Only
// migrate a fresh local origin with no evidence of another workspace's grants.
fn legacy_fresh_origin(
    tx: &Transaction,
    root: &Path,
    doc: &AutoCommit,
    writer: &str,
    wid: &str,
) -> Result<bool> {
    let owner = actor(writer)?;
    if doc.stats().num_changes != 1
        || !matches!(doc.get(ROOT, "workspace")?, Some((_, automerge::ObjId::Id(_, id, _))) if id == owner)
    {
        return Ok(false);
    }
    for table in ["mcp_client", "mcp_log", "reminder_pref", "reminder_sent"] {
        if tx.table_exists(None, table)?
            && tx.query_row(
                &format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE workspace<>?)"),
                [wid],
                |r| r.get::<_, bool>(0),
            )?
        {
            return Ok(false);
        }
    }
    match File::open(root.join("device/peers.json")) {
        Ok(file) => {
            // Unrecognized or unreadable trust state cannot establish freshness.
            let settings: Option<Value> = serde_json::from_reader(file).ok();
            Ok(settings
                .as_ref()
                .and_then(|v| v["peers"].as_object())
                .is_some_and(|peers| {
                    peers
                        .values()
                        .all(|peer| peer["workspace"].as_str() == Some(wid))
                }))
        }
        Err(e) => Ok(e.kind() == std::io::ErrorKind::NotFound),
    }
}
fn write_projection(tx: &Transaction, kind: &str, id: &str, row: &Value) -> Result<()> {
    tx.execute(
        "INSERT OR REPLACE INTO object VALUES(?,?,?)",
        params![kind, id, row.to_string()],
    )?;
    tx.execute("DELETE FROM conflict WHERE kind=? AND id=?", (kind, id))?;
    for (k, c) in row["conflicts"].as_object().context("invalid conflicts")? {
        tx.execute(
            "INSERT INTO conflict VALUES(?,?,?,?)",
            params![kind, id, k, c.to_string()],
        )?;
    }
    Ok(())
}
fn index_event(tx: &Transaction, e: &Value) -> Result<()> {
    tx.execute(
        "INSERT OR REPLACE INTO activity VALUES(?,?,?)",
        params![id(e, "id")?, id(e, "task_id")?, e.to_string()],
    )?;
    Ok(())
}
struct ProjectionUpdates {
    objects: BTreeSet<(String, String)>,
    events: Vec<Value>,
    finished: BTreeMap<(String, String), Value>,
}
fn persist(
    tx: &Transaction,
    d: &mut AutoCommit,
    updates: Option<&ProjectionUpdates>,
) -> Result<()> {
    let all;
    let ids = if let Some(delta) = updates {
        for e in &delta.events {
            index_event(tx, e)?;
        }
        &delta.objects
    } else {
        tx.execute_batch("DELETE FROM object; DELETE FROM activity; DELETE FROM conflict;")?;
        all = all_ids(d)?;
        for item in d.map_range(ROOT, "h|".to_owned().."i".to_owned()) {
            let event = read(d, item.key.as_ref())?.context("missing event")?;
            ensure!(
                item.key == format!("h|{}|{}", id(&event, "task_id")?, id(&event, "id")?),
                "incompatible activity key"
            );
            chrono::DateTime::parse_from_rfc3339(string(&event, "at")?)?;
            ensure!(
                event["fields"].is_object()
                    && event["op"].is_string()
                    && event["author"].is_string(),
                "incompatible activity"
            );
            index_event(tx, &event)?;
        }
        &all
    };
    for key in ids {
        let (kind, id) = key;
        if let Some(row) = updates.and_then(|delta| delta.finished.get(key)) {
            write_projection(tx, kind, id, row)?;
        } else {
            let row = project(d, kind, id)?;
            if updates.is_none() {
                validate_row(kind, &row)?;
            }
            write_projection(tx, kind, id, &row)?;
        }
    }
    let h = heads(d);
    tx.execute(
        "INSERT OR REPLACE INTO native VALUES(1,?1,?2,?2,?3)",
        params![d.save(), h, PROJECTION_VERSION],
    )?;
    Ok(())
}
impl Workspace {
    pub fn open(root: &Path) -> Result<Self> {
        let directory = std::path::absolute(root)?;
        let root = directory.as_path();
        fs::create_dir_all(root)?;
        let lock = File::options()
            .write(true)
            .create(true)
            .truncate(false)
            .open(root.join("core.lock"))?;
        lock.try_lock_exclusive().context("workspace_in_use")?;
        let mut conn = Connection::open(root.join("workspace.sqlite3"))?;
        let ver: String = conn.query_row("SELECT sqlite_version()", [], |r| r.get(0))?;
        ensure!(ver == "3.54.1", "incompatible SQLite {ver}");
        let storage: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
        ensure!(
            (0..=2).contains(&storage),
            "incompatible storage version {storage}"
        );
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;",
        )?;
        let tx = conn.transaction()?;
        tx.execute_batch(SCHEMA)?;
        let identities: Option<(String, String)> = tx
            .query_row(
                "SELECT writer,author FROM local_identity WHERE singleton=1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let (writer, author) = if let Some(v) = identities {
            v
        } else {
            let ids = (uid(), uid());
            tx.execute("INSERT INTO local_identity VALUES(1,?,?)", (&ids.0, &ids.1))?;
            ids
        };
        let loaded:Option<(Vec<u8>,String,String,i64)>=tx.query_row("SELECT blob,heads,projection_heads,projection_version FROM native WHERE singleton=1",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional()?;
        let doc = if let Some((bytes, stored, projection, version)) = loaded {
            let mut d = AutoCommit::load(&bytes)
                .context("native_load_failed; original retained")?
                .with_actor(actor(&writer)?);
            check_native(&d)?;
            let actual = heads(&mut d);
            if actual != stored || actual != projection || version != PROJECTION_VERSION {
                persist(&tx, &mut d, None)?;
            }
            d
        } else {
            ensure!(storage == 0, "missing_native_document");
            let mut d = AutoCommit::new().with_actor(actor(&writer)?);
            put(&mut d, "workspace", &json!(uid()))?;
            put(&mut d, "schema", &json!(1))?;
            field(
                &mut d,
                "list",
                "inbox",
                "base",
                &json!({"name":"Inbox","group_id":null}),
            )?;
            persist(&tx, &mut d, None)?;
            d
        };
        // Install after rebuilding a stale projection. A complete desktop
        // reorder checks only live members of this list, never all task bodies.
        tx.execute_batch(
            "CREATE INDEX IF NOT EXISTS live_tasks_by_list
             ON object(json_extract(body,'$.list_id'))
             WHERE kind='task' AND json_extract(body,'$.deleted')=0;",
        )?;
        if storage < 2 {
            let wid = read(&doc, "workspace")?.context("missing workspace")?;
            let wid = wid.as_str().context("workspace id")?;
            // Recreating SQLite inside an old device directory does not make
            // its retained TLS identity or peers a fresh installation.
            let eligible = if storage == 0 {
                ["device/device-key.json", "device/peers.json"]
                    .iter()
                    .all(|file| {
                        fs::symlink_metadata(root.join(file))
                            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
                    })
            } else {
                legacy_fresh_origin(&tx, root, &doc, &writer, wid)?
            };
            if eligible {
                tx.execute("INSERT INTO pending_workspace_adoption VALUES(?)", [wid])?;
            }
            tx.pragma_update(None, "user_version", 2)?;
        }
        tx.commit()?;
        Ok(Self {
            conn,
            doc,
            root: directory,
            writer,
            author,
            directory_labels: std::cell::OnceCell::new(),
            tag_labels: std::cell::OnceCell::new(),
            row_index: std::cell::RefCell::new(None),
            _lock: lock,
        })
    }
    pub fn connection(&self) -> &Connection {
        &self.conn
    }
    pub fn directory(&self) -> &Path {
        &self.root
    }
    pub fn writer_id(&self) -> &str {
        &self.writer
    }
    pub fn workspace_id(&self) -> Result<String> {
        Ok(read(&self.doc, "workspace")?
            .context("missing workspace")?
            .as_str()
            .context("workspace id")?
            .to_owned())
    }
    pub fn sync_heads(&self) -> Result<String> {
        Ok(self
            .conn
            .query_row("SELECT heads FROM native WHERE singleton=1", [], |r| {
                r.get(0)
            })?)
    }
    pub fn command_idempotent(
        &mut self,
        op: &str,
        input: Value,
        client_id: &str,
        key: &str,
    ) -> Result<Value> {
        self.command_idempotent_checked(op, input, client_id, key, |_, _| Ok(()))
    }

    /// The caller checks current access to the operation and its returned objects
    /// on every call. Mutation-only prerequisites apply when a new write is needed.
    pub fn command_idempotent_checked(
        &mut self,
        op: &str,
        input: Value,
        client_id: &str,
        key: &str,
        check_new_write: impl FnOnce(&Self, &Value) -> Result<()>,
    ) -> Result<Value> {
        self.idempotent(op, input, client_id, key, None, check_new_write)
    }

    /// The file reader verified this digest on the exact bytes it decoded.
    /// Bind the local recovery slot to the existing canonical receipt without
    /// including the file path or its raw digest in that request.
    pub fn import_from_file(&mut self, input: Value, source_digest: &str) -> Result<Value> {
        let key = string(&input, "job_id")?.to_owned();
        self.idempotent(
            "import_json",
            input,
            "ui/import",
            &key,
            Some(source_digest),
            |_, _| Ok(()),
        )
    }

    fn idempotent(
        &mut self,
        op: &str,
        mut input: Value,
        client_id: &str,
        key: &str,
        source_digest: Option<&str>,
        check_new_write: impl FnOnce(&Self, &Value) -> Result<()>,
    ) -> Result<Value> {
        // Match JSON Schema maxLength, which counts Unicode scalar values, not UTF-8 bytes.
        ensure!(
            !client_id.is_empty() && !key.is_empty() && key.chars().nth(256).is_none(),
            "invalid_idempotency_key"
        );
        input.sort_all_objects();
        let receipt = NewReceipt {
            client: client_id,
            key,
            fingerprint: digest(&serde_json::to_vec(&input)?),
            source_digest,
        };
        if let Some((saved, result)) = self
            .conn
            .query_row(
                "SELECT input,result FROM command_receipt WHERE client=? AND op=? AND key=?",
                (client_id, op, key),
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?
        {
            ensure!(saved == receipt.fingerprint, "idempotency_key_reused");
            receipt.bind_import(&self.conn)?;
            return Ok(serde_json::from_str(&result)?);
        }
        check_new_write(self, &input)?;
        self.change(op, input, Some(receipt))
    }
    fn rows(&self, kind: &str) -> Result<Vec<Value>> {
        let mut stmt = self
            .conn
            .prepare("SELECT body FROM object WHERE kind=? ORDER BY id")?;
        stmt.query_map([kind], |r| r.get::<_, String>(0))?
            .map(|x| Ok(serde_json::from_str(&x?)?))
            .collect()
    }
    // workspace_meta and these version pairs have the same ID order. Only
    // send the pairs when a search has overtaken a directory observation.
    // A task-only edit need not force a second read of the whole workspace.
    fn group_versions(&self) -> Result<Vec<(String, String)>> {
        let mut stmt = self.conn.prepare(
            "SELECT id,json_extract(body,'$.version') FROM object WHERE kind='group' ORDER BY id",
        )?;
        Ok(stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?)
    }
    fn tasks_with(&self, lists: &[Value], tags: &[Value]) -> Result<Vec<Value>> {
        Ok(Self::project_tasks(self.rows("task")?, lists, tags))
    }
    fn project_tasks(mut rows: Vec<Value>, lists: &[Value], tags: &[Value]) -> Vec<Value> {
        let active = |categories: &[Value]| {
            categories
                .iter()
                .filter(|v| v["deleted"] != true)
                .map(|v| v["id"].as_str().unwrap().to_owned())
                .collect::<BTreeSet<_>>()
        };
        let lists = active(lists);
        let tags = active(tags);
        for row in &mut rows {
            row["unassigned"] = json!(!lists.contains(row["list_id"].as_str().unwrap_or("")));
            if let Some(members) = row["tag_ids"].as_array_mut() {
                members.retain(|t| t.as_str().is_some_and(|s| tags.contains(s)));
            }
        }
        rows
    }
    fn task_in_view(&self, v: &Value, include_list: bool) -> Result<Value> {
        let expected_list = v.get("expected_list_name");
        let read_list = include_list || expected_list.is_some();
        let (body, tags, list_id, list_name, list_version) = self
            .conn
            .query_row(TASK_IN_VIEW, (id(v, "id")?, read_list, include_list), |r| {
                let list_id: Option<String> = r.get(2)?;
                let list_name: Option<String> = r.get(3)?;
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    list_id,
                    list_name,
                    r.get::<_, Option<String>>(4)?,
                ))
            })
            .optional()?
            .context("not_found")?;
        if let Some(expected) = expected_list {
            ensure!(
                match &list_name {
                    Some(name) => expected == name,
                    None => expected.is_null(),
                },
                "stale_version"
            );
        }
        let mut task: Value = serde_json::from_str(&body)?;
        if list_id.is_none() {
            task["unassigned"] = json!(true);
        }
        if include_list {
            task["active_list"] = match list_id {
                Some(id) => {
                    let mut active = json!({"id":id,"name":list_name,"version":list_version});
                    self.list_directory()?.annotate(&mut active);
                    active
                }
                None => Value::Null,
            };
        }
        task["tag_ids"] = serde_json::from_str(&tags)?;
        // Check the clicked row against its original view in this
        // same read. Unrelated edits need not invalidate the click.
        if let Some(filter) = v.get("expected_query") {
            ensure!(query::matches_task(&task, filter)?, "task_left_query");
        }
        Ok(task)
    }

    pub fn command(&mut self, op: &str, mut v: Value) -> Result<Value> {
        match op {
            "save_task" if v.get("idempotency_key").is_some() => {
                let key = v
                    .as_object_mut()
                    .unwrap()
                    .remove("idempotency_key")
                    .unwrap();
                self.command_idempotent(
                    op,
                    v,
                    "ui/save",
                    key.as_str().context("invalid idempotency_key")?,
                )
            }
            "workspace_meta" => {
                let mut lists = self.rows("list")?;
                let groups = self.rows("group")?;
                if self.directory_labels.get().is_none() {
                    let index = list_labels::Directory::build(&lists, &groups)?;
                    self.directory_labels.get_or_init(|| index);
                }
                let index = self.list_directory()?;
                for list in &mut lists {
                    index.annotate(list);
                }
                let tags = self.rows("tag")?;
                let mut result = json!({"workspace_id":self.workspace_id()?,"writer_id":self.writer,"revision":self.sync_heads()?,"lists":lists,"groups":groups,"tags":tags,"views":self.rows("view")?});
                if let Some(labels) = self.category_labels(index, &tags)? {
                    result["category_labels"] = labels;
                }
                Ok(result)
            }
            "snapshot" => {
                let lists = self.rows("list")?;
                let tags = self.rows("tag")?;
                let tasks = self.tasks_with(&lists, &tags)?;
                Ok(
                    json!({"workspace_id":self.workspace_id()?,"writer_id":self.writer,"tasks":tasks,"lists":lists,"groups":self.rows("group")?,"tags":tags,"views":self.rows("view")?}),
                )
            }
            "list_lists" | "list_tags" => {
                let key = &op[5..];
                let rows: Vec<_> = self
                    .rows(&key[..key.len() - 1])?
                    .into_iter()
                    .filter(|r| r["deleted"] != true)
                    .collect();
                Ok(json!({key:rows}))
            }
            "set_task_completed" | "update_task" | "restore_task"
                if v.get("expected_query").is_some() =>
            {
                // Removing a list or tag can change membership without advancing
                // the task version. Keep both checks inside this single write host
                // command, then use the ordinary version-checked mutation.
                ensure!(v.get("expected_version").is_some(), "missing task version");
                self.task_in_view(&v, false)?;
                let fields = v.as_object_mut().unwrap();
                fields.remove("expected_query");
                fields.remove("expected_list_name");
                self.change(op, v, None)
            }
            "get_task" | "check_task_selection" => {
                let include_list = match v.get("include_list") {
                    Some(flag) if op == "get_task" => {
                        flag.as_bool().context("invalid_field: include_list")?
                    }
                    _ => false,
                };
                let list_revision = match v.get("include_list_revision") {
                    None => false,
                    Some(flag) if include_list => flag
                        .as_bool()
                        .context("invalid_field: include_list_revision")?,
                    _ => anyhow::bail!("invalid_field: include_list_revision"),
                };
                let mut task = self.task_in_view(&v, include_list)?;
                // A detail can overtake its directory. Pair the list version
                // with the heads read under this same workspace lock.
                if list_revision && task["active_list"].is_object() {
                    task["active_list"]["observed_at"] = self.sync_heads()?.into();
                }
                if list_revision && task["recurrence"].is_object() {
                    task["generated_through"] = json!(recurrence::progress(&self.doc, &task)?);
                }
                if op == "check_task_selection" {
                    ensure!(
                        v.get("expected_query").is_some() && v.get("expected_version").is_some(),
                        "missing selection context"
                    );
                    commands::check_version(&v, &task)?;
                    return Ok(Value::Null);
                }
                if let Some(zone) = v.get("timezone") {
                    task["editor_times"] =
                        editor_time::project(&task, zone.as_str().context("invalid timezone")?)?;
                }
                Ok(task)
            }
            "resolve_editor_time" => editor_time::resolve(&v),
            "desktop_clock" => editor_time::desktop_clock(&v),
            "list_timezones" => Ok(json!(zone::names().collect::<Vec<_>>())),
            "search_tasks" => {
                let revision = v
                    .as_object_mut()
                    .and_then(|q| q.remove("expected_revision"));
                let calendar = v.as_object_mut().and_then(|q| q.remove("calendar_lang"));
                let lang = calendar.as_ref().and_then(Value::as_str);
                ensure!(
                    calendar.is_none() || (revision.is_some() && lang.is_some()),
                    "invalid calendar query"
                );
                let lists = self.rows("list")?;
                let tags = self.rows("tag")?;
                let current = revision.as_ref().map(|_| self.sync_heads()).transpose()?;
                let mut rows = {
                    let tasks = self.tasks_with(&lists, &tags)?;
                    let matches = query::matching(&tasks, &v)?;
                    if let Some(heads) = &current {
                        self.remember_rows(&v, &matches.rows, heads, lang)?;
                    }
                    matches.for_display()
                };
                if lang.is_some() {
                    self.attach_calendar_hints(&mut rows)?;
                }
                let manual = (v["sort"] == "manual"
                    && v["list_ids"].as_array().is_some_and(|a| a.len() == 1))
                .then(|| v["list_ids"][0].as_str().context("list_id"))
                .transpose()?;
                if let Some(list) = manual
                    && let Some(order) = read(&self.doc, &format!("o|view|{list}|order"))?
                {
                    let ranked: BTreeMap<_, _> = strings(&order)?
                        .into_iter()
                        .enumerate()
                        .map(|(n, k)| (k, n))
                        .collect();
                    rows.sort_by_key(|r| {
                        ranked
                            .get(r["id"].as_str().unwrap())
                            .copied()
                            .unwrap_or(usize::MAX)
                    });
                }
                let total = rows.len();
                let offset = v["offset"].as_u64().unwrap_or(0) as usize;
                let limit = v["limit"].as_u64().unwrap_or(total as u64) as usize;
                let mut result = json!({"tasks":rows.into_iter().skip(offset).take(limit).collect::<Vec<_>>(),"total":total});
                if let (Some(revision), Some(current)) = (revision, current)
                    && revision != current
                {
                    fn versions(rows: &[Value]) -> Vec<(&Value, &Value)> {
                        rows.iter()
                            .map(|row| (&row["id"], &row["version"]))
                            .collect()
                    }
                    result["directory_versions"] = json!({
                        "lists": versions(&lists), "tags": versions(&tags),
                        "groups": self.group_versions()?,
                    });
                    if let Some(list) = manual {
                        let version: Option<String> = self.conn.query_row(
                            "SELECT json_extract(body,'$.version') FROM object WHERE kind='view' AND id=?",
                            [list], |row| row.get(0),
                        ).optional()?;
                        result["directory_versions"]["manual"] = json!([list, version]);
                    }
                }
                Ok(result)
            }
            "history" => {
                let task = id(&v, "id")?;
                // The sole host owns this command throughout both indexed reads.
                // Bind recovery to the task version read alongside the events.
                let version: String = self
                    .conn
                    .query_row(
                        "SELECT json_extract(body,'$.version') FROM object
                         WHERE kind='task' AND id=?",
                        [task],
                        |r| r.get(0),
                    )
                    .optional()?
                    .context("not_found")?;
                let mut stmt = self.conn.prepare(
                    "SELECT body FROM activity WHERE task_id=?
                     ORDER BY json_extract(body,'$.at') DESC,id DESC",
                )?;
                let mut rows = stmt
                    .query_map([task], |r| r.get::<_, String>(0))?
                    .map(|x| Ok(serde_json::from_str::<Value>(&x?)?))
                    .collect::<Result<Vec<_>>>()?;
                history::complete(&self.doc, task, &mut rows)?;
                Ok(json!({"events":rows,"task_version":version}))
            }
            "export_json" | "preview_export" => self.export_json(&v, op == "preview_export"),
            "preview_import" => self.preview_import(&v["document"]),
            "import_json" => {
                let job = string(&v, "job_id")?.to_owned();
                self.command_idempotent(op, v, "ui/import", &job)
            }
            "backup" | "restore_backup" | "read_attachment" => self.file_command(op, &v),
            _ => self.change(op, v, None),
        }
    }
    fn change(&mut self, op: &str, input: Value, receipt: Option<NewReceipt<'_>>) -> Result<Value> {
        if op == "reorder" && input.get("expected_titles").is_some() {
            // The desktop supplies a complete, unfiltered order. The domain
            // edit below checks every ID is unique, live and in this list.
            // Equal cardinality then proves no member joined or returned
            // since the gesture, even if the view version did not change.
            let live: i64 = self
                .conn
                .prepare_cached(LIVE_LIST_COUNT)?
                .query_row([id(&input, "list_id")?], |r| r.get(0))?;
            ensure!(
                input["order"].as_array().context("invalid order")?.len() == usize::try_from(live)?,
                "stale_version"
            );
        }
        let mut batch = transfer::BlobBatch::default();
        let mut d = self.doc.clone();
        let mut edit = Edit::new(
            &mut d,
            &self.author,
            receipt.as_ref().map_or("desktop", |r| r.client),
        );
        let result = match op {
            "set_recurrence" | "generate_occurrences" => recurrence::run(&mut edit, op, &input)?,
            "add_attachment" | "remove_attachment" => {
                self.edit_attachment(&mut edit, op, &input, &mut batch)?
            }
            "import_json" => self.import_document(&mut edit, &input["document"], &mut batch)?,
            _ => commands::run(&mut edit, op, &input)?,
        };
        let delta = ProjectionUpdates {
            objects: edit.touched,
            events: edit.events,
            finished: edit.finished,
        };
        let tx = self.conn.transaction()?;
        if !delta.objects.is_empty() {
            persist(&tx, &mut d, Some(&delta))?;
        }
        if let Some(receipt) = receipt {
            receipt.bind_import(&tx)?;
            tx.execute(
                "INSERT INTO command_receipt VALUES(?,?,?,?,?)",
                params![
                    receipt.client,
                    op,
                    receipt.key,
                    receipt.fingerprint,
                    result.to_string()
                ],
            )?;
        }
        tx.commit()?;
        batch.committed();
        if delta
            .objects
            .iter()
            .any(|(kind, _)| matches!(kind.as_str(), "list" | "group"))
        {
            self.directory_labels.take();
        }
        if delta.objects.iter().any(|(kind, _)| kind == "tag") {
            self.tag_labels.take();
        }
        self.doc = d;
        Ok(result)
    }
}
fn check_native(d: &AutoCommit) -> Result<()> {
    ensure!(
        read(d, "schema")? == Some(json!(1)) && d.get_all(ROOT, "schema")?.len() == 1,
        "incompatible native version"
    );
    let wid = read(d, "workspace")?.context("missing_workspace")?;
    Uuid::parse_str(wid.as_str().context("workspace id")?)?;
    ensure!(
        d.get_all(ROOT, "workspace")?.len() == 1,
        "incompatible workspace roots"
    );
    Ok(())
}

#[test]
fn reviewed_order_count_does_not_scan_unrelated_tasks() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut ws = Workspace::open(root.path())?;
    let other = ws.command("create_list", json!({"name":"Other"}))?["id"].clone();
    let mut costs = Vec::new();
    for (add, list, expected) in [
        (10, json!("inbox"), 10),
        (90, other.clone(), 10),
        (400, other, 10),
        (90, json!("inbox"), 100),
    ] {
        for tasks in vec![json!({"list_id":list,"title":"Review"}); add].chunks(50) {
            ws.command("create_tasks", json!({"tasks":tasks}))?;
        }
        let mut query = ws.connection().prepare(LIVE_LIST_COUNT)?;
        let live: i64 = query.query_row(["inbox"], |r| r.get(0))?;
        assert_eq!(live, expected);
        costs.push(query.get_status(rusqlite::StatementStatus::VmStep));
    }
    println!("Membership VM steps for 10/10, 10/100, 10/500, 100/590: {costs:?}");
    assert_eq!(costs[0], costs[1]);
    assert_eq!(costs[0], costs[2]);
    assert!(costs[3] > costs[0]);
    Ok(())
}
