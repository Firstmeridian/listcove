use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};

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
pub(crate) fn validate_attachment(meta: &Value) -> Result<(&str, usize)> {
    clean_name(string(meta, "name")?)?;
    let hash = string(meta, "sha256")?;
    ensure!(
        hash.len() == 64
            && hash
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f')),
        "invalid attachment digest"
    );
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
/// Tracks only newly allocated content-addressed files until SQLite commits.
/// The single writer prevents another command acquiring one during rollback.
#[derive(Default)]
pub(crate) struct BlobBatch(Vec<PathBuf>);
impl BlobBatch {
    pub fn committed(mut self) {
        self.0.clear();
    }
}
impl Drop for BlobBatch {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = fs::remove_file(path);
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
        self.blob(&self.attachment_ref(task_id, attachment_id)?)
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
        fs::create_dir_all(&dir)?;
        let dst = dir.join(hash);
        if dst.try_exists()? {
            let saved = read_bounded(&dst, data.len())?;
            ensure!(saved == data, "stored_attachment_corrupt");
        } else {
            let mut tmp = tempfile::NamedTempFile::new_in(&dir)?;
            tmp.write_all(data)?;
            tmp.as_file().sync_all()?;
            tmp.persist_noclobber(&dst)?;
            batch.0.push(dst);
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
            keys(v, &["id", "path", "expected_version"])?;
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
            keys(v, &["id", "attachment_id", "expected_version"])?;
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
    pub fn sync_snapshot(&self) -> Result<Vec<u8>> {
        let native: Vec<u8> =
            self.conn
                .query_row("SELECT blob FROM native WHERE singleton=1", [], |r| {
                    r.get(0)
                })?;
        let mut files = BTreeMap::new();
        let mut estimate = native.len().div_ceil(3) * 4;
        ensure!(estimate < MAX_ENVELOPE, "snapshot size_limit");
        for (hash, meta) in referenced_files(&self.doc)? {
            let size = meta["size"].as_u64().unwrap() as usize;
            estimate += size.div_ceil(3) * 4 + hash.len() + 8;
            ensure!(estimate < MAX_ENVELOPE, "snapshot size_limit");
            files.insert(hash, STANDARD.encode(self.blob(&meta)?));
        }
        let bundle = Bundle {
            format: "listcove-native".into(),
            version: 1,
            workspace_id: self.workspace_id()?,
            heads: self.sync_heads()?,
            native: STANDARD.encode(&native),
            sha256: digest(&native),
            files,
        };
        let bytes = serde_json::to_vec(&bundle)?;
        ensure!(bytes.len() <= MAX_ENVELOPE, "snapshot size_limit");
        Ok(bytes)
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
        ensure!(
            expected_workspace.is_none_or(|id| id == bundle.workspace_id),
            "wrong_workspace"
        );
        let raw = STANDARD.decode(std::mem::take(&mut bundle.native))?;
        ensure!(digest(&raw) == bundle.sha256, "native_digest_mismatch");
        let mut doc = AutoCommit::load(&raw)?;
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
        let mut verified = Vec::new();
        for (hash, meta) in expected {
            let size = meta["size"].as_u64().unwrap() as usize;
            let data = STANDARD.decode(
                bundle
                    .files
                    .remove(&hash)
                    .with_context(|| format!("missing_attachment: {hash}"))?,
            )?;
            ensure!(
                data.len() == size && digest(&data) == hash,
                "attachment_digest_mismatch: {hash}"
            );
            verified.push((hash, data));
        }
        for (hash, data) in verified {
            self.store_verified_blob(&hash, &data, batch)?;
        }
        Ok(doc)
    }
    pub fn sync_merge(&mut self, bytes: &[u8]) -> Result<()> {
        let mut batch = BlobBatch::default();
        let mut received = self.unpack(bytes, Some(&self.workspace_id()?), &mut batch)?;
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
        self.doc = next;
        Ok(())
    }
    pub fn join_workspace(&mut self, workspace_id: &str, bytes: &[u8]) -> Result<()> {
        if self.workspace_id()? == workspace_id {
            return self.sync_merge(bytes);
        }
        self.require_fresh()?;
        let mut batch = BlobBatch::default();
        let doc = self.unpack(bytes, Some(workspace_id), &mut batch)?;
        self.adopt(doc)?;
        batch.committed();
        Ok(())
    }
    fn require_fresh(&self) -> Result<()> {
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
        let incoming = read(&doc, "workspace")?.context("missing workspace")?;
        ensure!(
            incoming.as_str() != Some(&origin),
            "restore_requires_fresh_workspace"
        );
        doc.set_actor(actor(&self.writer)?);
        let tx = self.conn.transaction()?;
        ensure!(
            tx.execute(
                "DELETE FROM pending_workspace_adoption WHERE origin=?",
                [&origin]
            )? == 1,
            "restore_requires_fresh_workspace"
        );
        tx.execute("DELETE FROM command_receipt", [])?;
        persist(&tx, &mut doc, None)?;
        tx.commit()?;
        self.doc = doc;
        Ok(())
    }
    pub(crate) fn file_command(&mut self, op: &str, v: &Value) -> Result<Value> {
        match op {
            "backup" => {
                keys(v, &["path"])?;
                let dest = Path::new(string(v, "path")?);
                let data = self.sync_snapshot()?;
                let parent = dest
                    .parent()
                    .filter(|p| !p.as_os_str().is_empty())
                    .unwrap_or(Path::new("."));
                let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
                tmp.write_all(&data)?;
                tmp.as_file().sync_all()?;
                tmp.persist_noclobber(dest)
                    .context("cannot create backup (choose a new filename)")?;
                #[cfg(unix)]
                File::open(parent)?.sync_all()?;
                Ok(json!({"bytes":data.len(),"sha256":digest(&data),"path":dest}))
            }
            "restore_backup" => {
                keys(v, &["path"])?;
                let bytes = read_bounded(Path::new(string(v, "path")?), MAX_ENVELOPE)?;
                self.require_fresh()?;
                let mut batch = BlobBatch::default();
                let doc = self.unpack(&bytes, None, &mut batch)?;
                self.adopt(doc)?;
                batch.committed();
                Ok(json!({"workspace_id":self.workspace_id()?,"writer_id":self.writer}))
            }
            _ => {
                keys(v, &["id", "attachment_id"])?;
                let a = self.attachment_ref(id(v, "id")?, id(v, "attachment_id")?)?;
                Ok(json!({"name":a["name"],"bytes_base64":STANDARD.encode(self.blob(&a)?)}))
            }
        }
    }
}
