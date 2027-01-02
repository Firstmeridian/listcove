use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
mod archive;

pub(crate) const MAX_ATTACHMENT: usize = 16 * 1024 * 1024;
const MAX_ENVELOPE: usize = 128 * 1024 * 1024;
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Bundle {
    format: String,
    version: u8,
    workspace_id: String,
    heads: String,
    native: String,
    sha256: String,
    files: BTreeMap<String, String>,
}

pub(crate) fn clean_name(name: &str) -> Result<()> {
    ensure!(
        !name.trim().is_empty()
            && name.len() <= 255
            && name != "."
            && name != ".."
            && !name.contains(['/', '\\', ':'])
            && !name.chars().any(char::is_control),
        "invalid_attachment_name"
    );
    Ok(())
}
fn read_bounded(path: &Path, limit: usize) -> Result<Vec<u8>> {
    let file = File::open(path)?;
    ensure!(file.metadata()?.is_file(), "expected_regular_file");
    let mut data = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut data)?;
    ensure!(data.len() <= limit, "size_limit");
    Ok(data)
}
fn valid_digest(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}
pub(crate) fn validate_attachment(meta: &Value) -> Result<(&str, usize)> {
    clean_name(string(meta, "name")?)?;
    let hash = string(meta, "sha256")?;
    ensure!(valid_digest(hash), "invalid attachment digest");
    let size = meta["size"].as_u64().context("attachment size")?;
    ensure!(size <= MAX_ATTACHMENT as u64, "attachment size_limit");
    Ok((hash, size as usize))
}
// Read references from the native snapshot. Projection damage must never
// turn a backup with missing bytes into a successful backup.
fn referenced_files(doc: &AutoCommit) -> Result<BTreeMap<String, Value>> {
    let mut refs = BTreeMap::<String, Value>::new();
    for item in doc.map_range(ROOT, "o|task|".to_owned().."o|task}".to_owned()) {
        let field = item.key.rsplit('|').next().unwrap_or("");
        if !field.starts_with("attachment.") {
            continue;
        }
        for (raw, _) in doc.get_all(ROOT, item.key.as_ref())? {
            let a: Value =
                serde_json::from_str(raw.as_str().context("invalid attachment register")?)?;
            if a.is_null() {
                continue;
            }
            let (hash, _) = validate_attachment(&a)?;
            if let Some(existing) = refs.get(hash) {
                ensure!(
                    existing["size"] == a["size"],
                    "inconsistent attachment {hash}"
                );
            } else {
                refs.insert(hash.to_owned(), a);
            }
        }
    }
    Ok(refs)
}

#[cfg(test)]
#[test]
fn native_manifest_includes_nonwinning_attachment_candidates() -> Result<()> {
    let mut root = AutoCommit::new();
    let mut other = root.fork();
    let first = json!({"name":"first.bin","sha256":digest(b"first"),"size":5});
    let second = json!({"name":"second.bin","sha256":digest(b"second"),"size":6});
    let member = "attachment.shared";
    field(&mut root, "task", "task1", member, &first)?;
    field(&mut other, "task", "task1", member, &second)?;
    root.merge(&mut other)?;
    assert_eq!(
        root.get_all(ROOT, "o|task|task1|attachment.shared")?.len(),
        2
    );
    let files = referenced_files(&root)?;
    assert_eq!(files.len(), 2);
    assert_eq!(files[&digest(b"first")], first);
    assert_eq!(files[&digest(b"second")], second);
    // An observed removal clears both candidates. The durable history still
    // contains the edits, and the current snapshot no longer references them.
    field(&mut root, "task", "task1", member, &Value::Null)?;
    assert!(referenced_files(&root)?.is_empty());
    Ok(())
}
/// Tracks only newly allocated content-addressed files until SQLite commits.
/// The single writer prevents another command acquiring one during rollback.
#[derive(Default)]
pub(crate) struct BlobBatch {
    files: Vec<PathBuf>,
    created_dir: Option<PathBuf>,
}
impl BlobBatch {
    pub fn committed(mut self) {
        self.files.clear();
        self.created_dir = None;
    }
}
impl Drop for BlobBatch {
    fn drop(&mut self) {
        for path in &self.files {
            let _ = fs::remove_file(path);
        }
        // Remove only a directory we created and only if it is still empty.
        if let Some(dir) = &self.created_dir {
            let _ = fs::remove_dir(dir);
        }
    }
}
impl Workspace {
    fn attachment_ref(&self, task_id: &str, attachment_id: &str) -> Result<Value> {
        valid_id(task_id)?;
        valid_id(attachment_id)?;
        read(
            &self.doc,
            &format!("o|task|{task_id}|attachment.{attachment_id}"),
        )?
        .filter(Value::is_object)
        .context("attachment_not_found")
    }
    pub fn attachment_bytes(&self, task_id: &str, attachment_id: &str) -> Result<Vec<u8>> {
        self.reviewed_attachment_bytes(task_id, attachment_id, None)
    }
    pub fn reviewed_attachment_bytes(
        &self,
        task_id: &str,
        attachment_id: &str,
        expected: Option<&Value>,
    ) -> Result<Vec<u8>> {
        let meta = self.attachment_ref(task_id, attachment_id)?;
        // Saving a copy depends on this file and task, not on other edits
        // such as a new note. Check before reading bytes or opening output.
        if let Some(target) = expected {
            let task = self.task_in_view(
                &json!({
                    "id":task_id,
                    "expected_list_name":target.get("list_name").context("missing list name")?
                }),
                false,
            )?;
            ensure!(
                target["title"] == task["title"]
                    && target["list_id"] == task["list_id"]
                    && target["deleted"] == task["deleted"]
                    && target["name"] == meta["name"]
                    && target["sha256"] == meta["sha256"],
                "stale_version"
            );
        }
        self.blob(&meta)
    }
    pub(crate) fn blob(&self, meta: &Value) -> Result<Vec<u8>> {
        let (hash, size) = validate_attachment(meta)?;
        let bytes =
            read_bounded(&self.root.join("attachments").join(hash), size).with_context(|| {
                format!("missing or oversized attachment {} ({hash})", meta["name"])
            })?;
        ensure!(
            bytes.len() == size && digest(&bytes) == hash,
            "attachment_digest_mismatch: {hash}"
        );
        Ok(bytes)
    }
    pub(crate) fn store_verified_blob(
        &self,
        hash: &str,
        data: &[u8],
        batch: &mut BlobBatch,
    ) -> Result<()> {
        let dir = self.root.join("attachments");
        match fs::create_dir(&dir) {
            Ok(()) => batch.created_dir = Some(dir.clone()),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.into()),
        }
        let dst = dir.join(hash);
        if dst.try_exists()? {
            let saved = read_bounded(&dst, data.len())?;
            ensure!(saved == data, "stored_attachment_corrupt");
        } else {
            let mut tmp = tempfile::NamedTempFile::new_in(&dir)?;
            tmp.write_all(data)?;
            tmp.as_file().sync_all()?;
            tmp.persist_noclobber(&dst)?;
            batch.files.push(dst);
            #[cfg(unix)]
            File::open(&dir)?.sync_all()?;
        }
        Ok(())
    }
    pub(crate) fn edit_attachment(
        &self,
        e: &mut Edit,
        op: &str,
        v: &Value,
        batch: &mut BlobBatch,
    ) -> Result<Value> {
        let tid = id(v, "id")?;
        let row = e.require("task", tid)?;
        commands::check_version(v, &row)?;
        let (aid, meta) = if op == "add_attachment" {
            e.check_extension(v, &row, &["path"])?;
            let path = Path::new(string(v, "path")?);
            let name = path
                .file_name()
                .and_then(|s| s.to_str())
                .context("invalid attachment filename")?;
            clean_name(name)?;
            let bytes = read_bounded(path, MAX_ATTACHMENT)?;
            let hash = digest(&bytes);
            self.store_verified_blob(&hash, &bytes, batch)?;
            (uid(), json!({"name":name,"size":bytes.len(),"sha256":hash}))
        } else {
            e.check_extension(v, &row, &["attachment_id"])?;
            let aid = id(v, "attachment_id")?;
            ensure!(
                row["attachments"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|a| a["id"] == aid),
                "attachment_not_found"
            );
            (aid.to_owned(), Value::Null)
        };
        let k = format!("attachment.{aid}");
        field(e.doc, "task", tid, &k, &meta)?;
        e.add_event(tid, op, json!({k:meta}))?;
        e.result("task", tid)
    }
    fn check_archive_workspace(&self, incoming: &str, expected: Option<&str>) -> Result<()> {
        if let Some(expected) = expected {
            ensure!(expected == incoming, "wrong_workspace");
        } else {
            ensure!(
                self.workspace_id()? != incoming,
                "restore_requires_fresh_workspace"
            );
        }
        Ok(())
    }
    fn unpack(
        &self,
        bytes: &[u8],
        expected_workspace: Option<&str>,
        batch: &mut BlobBatch,
    ) -> Result<AutoCommit> {
        ensure!(bytes.len() <= MAX_ENVELOPE, "snapshot size_limit");
        let mut bundle: Bundle = serde_json::from_slice(bytes)?;
        ensure!(
            bundle.format == "listcove-native" && bundle.version == 1,
            "incompatible backup format"
        );
        self.check_archive_workspace(&bundle.workspace_id, expected_workspace)?;
        let mut doc = {
            let raw = STANDARD.decode(std::mem::take(&mut bundle.native))?;
            ensure!(digest(&raw) == bundle.sha256, "native_digest_mismatch");
            AutoCommit::load(&raw)?
        };
        check_native(&doc)?;
        ensure!(
            read(&doc, "workspace")? == Some(json!(bundle.workspace_id))
                && heads(&mut doc) == bundle.heads,
            "snapshot_manifest_mismatch"
        );
        let expected = referenced_files(&doc)?;
        if let Some(hash) = bundle
            .files
            .keys()
            .find(|hash| !expected.contains_key(*hash))
        {
            anyhow::bail!("unreferenced attachment: {hash}");
        }
        for (hash, meta) in expected {
            let size = meta["size"].as_u64().unwrap() as usize;
            let encoded = bundle
                .files
                .remove(&hash)
                .with_context(|| format!("missing_attachment: {hash}"))?;
            ensure!(
                encoded.len() == size.div_ceil(3) * 4,
                "attachment_size_mismatch: {hash}"
            );
            let data = STANDARD.decode(encoded)?;
            ensure!(
                data.len() == size && digest(&data) == hash,
                "attachment_digest_mismatch: {hash}"
            );
            self.store_verified_blob(&hash, &data, batch)?;
        }
        Ok(doc)
    }
    pub fn sync_merge(&mut self, mut bytes: &[u8]) -> Result<()> {
        self.merge_sync_archive(&mut bytes)
    }
    pub fn merge_sync_archive(&mut self, input: &mut dyn Read) -> Result<()> {
        let mut batch = BlobBatch::default();
        let mut received = self.read_archive(input, Some(&self.workspace_id()?), &mut batch)?;
        let mut next = self.doc.clone();
        let old = heads(&mut next);
        next.merge(&mut received)?;
        check_native(&next)?;
        if heads(&mut next) == old {
            batch.committed();
            return Ok(());
        }
        let tx = self.conn.transaction()?;
        persist(&tx, &mut next, None)?;
        tx.commit()?;
        batch.committed();
        self.directory_labels.take();
        self.tag_labels.take();
        self.doc = next;
        Ok(())
    }
    pub fn join_workspace(&mut self, workspace_id: &str, mut bytes: &[u8]) -> Result<()> {
        self.join_sync_archive(workspace_id, &mut bytes)
    }
    pub fn join_sync_archive(&mut self, workspace_id: &str, input: &mut dyn Read) -> Result<()> {
        if self.workspace_id()? == workspace_id {
            return self.merge_sync_archive(input);
        }
        self.require_fresh()?;
        let mut batch = BlobBatch::default();
        let doc = self.read_archive(input, Some(workspace_id), &mut batch)?;
        self.adopt(doc)?;
        batch.committed();
        Ok(())
    }
    /// Preview and final adoption must both check the local initialization slot.
    pub fn require_fresh(&self) -> Result<()> {
        ensure!(
            self.doc.stats().num_changes == 1
                && all_ids(&self.doc)? == BTreeSet::from([("list".to_owned(), "inbox".to_owned())])
                && self.conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM pending_workspace_adoption WHERE origin=?)",
                    [self.workspace_id()?],
                    |r| r.get::<_, bool>(0)
                )?,
            "restore_requires_fresh_workspace"
        );
        Ok(())
    }
    fn adopt(&mut self, mut doc: AutoCommit) -> Result<()> {
        let origin = self.workspace_id()?;
        doc.set_actor(actor(&self.writer)?);
        let tx = self.conn.transaction()?;
        ensure!(
            tx.execute(
                "DELETE FROM pending_workspace_adoption WHERE origin=?",
                [&origin]
            )? == 1,
            "restore_requires_fresh_workspace"
        );
        tx.execute("DELETE FROM pending_import", [])?;
        tx.execute("DELETE FROM command_receipt", [])?;
        persist(&tx, &mut doc, None)?;
        tx.commit()?;
        self.directory_labels.take();
        self.tag_labels.take();
        self.doc = doc;
        Ok(())
    }
    pub(crate) fn file_command(&mut self, op: &str, v: &Value) -> Result<Value> {
        match op {
            "backup" => {
                keys(v, &["path"])?;
                let dest = Path::new(string(v, "path")?);
                ensure!(
                    !dest.try_exists()?,
                    "cannot create backup (choose a new filename)"
                );
                let parent = dest
                    .parent()
                    .filter(|p| !p.as_os_str().is_empty())
                    .unwrap_or(Path::new("."));
                let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
                let sha = self.write_backup(tmp.as_file_mut())?;
                let bytes = tmp.as_file().metadata()?.len();
                tmp.as_file().sync_all()?;
                tmp.persist_noclobber(dest)
                    .context("cannot create backup (choose a new filename)")?;
                #[cfg(unix)]
                File::open(parent)?.sync_all()?;
                Ok(json!({"bytes":bytes,"sha256":sha,"path":dest}))
            }
            "restore_backup" => {
                keys(v, &["path", "expected_backup_sha256"])?;
                self.require_fresh()?;
                let expected = v
                    .get("expected_backup_sha256")
                    .map(|_| string(v, "expected_backup_sha256"))
                    .transpose()?;
                ensure!(
                    expected.is_none_or(valid_digest),
                    "invalid_field: expected_backup_sha256"
                );
                let mut source = archive::open_backup(Path::new(string(v, "path")?))?;
                self.restore_archive(&mut source, expected)
            }
            _ => {
                keys(v, &["id", "attachment_id"])?;
                let a = self.attachment_ref(id(v, "id")?, id(v, "attachment_id")?)?;
                Ok(json!({"name":a["name"],"bytes_base64":STANDARD.encode(self.blob(&a)?)}))
            }
        }
    }
}
