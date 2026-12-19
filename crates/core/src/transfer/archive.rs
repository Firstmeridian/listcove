//! A v2 archive has one native document followed by its distinct attachments,
//! in digest order. The receiving host stages files until the SQLite commit.
use super::*;
use base64::write::EncoderWriter;
use rusqlite::{blob::Blob, limits::Limit};
use sha2::{Digest, Sha256};
use std::io::{self, BufRead, BufReader};

const MAGIC: &[u8; 10] = b"ListCove\0\x02";

struct HashedWriter<'a> {
    inner: &'a mut dyn Write,
    hash: Sha256,
}

impl<'a> HashedWriter<'a> {
    fn new(inner: &'a mut dyn Write) -> Self {
        Self {
            inner,
            hash: Sha256::new(),
        }
    }
}

impl Write for HashedWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.hash.update(&buf[..n]);
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

struct Snapshot<'a> {
    ws: &'a Workspace,
    workspace: String,
    heads: String,
    native: Blob<'a>,
    files: BTreeMap<String, Value>,
}

impl<'a> Snapshot<'a> {
    fn new(ws: &'a Workspace) -> Result<Self> {
        Ok(Self {
            ws,
            workspace: ws.workspace_id()?,
            heads: ws.sync_heads()?,
            native: ws
                .conn
                .blob_open(rusqlite::MAIN_DB, "native", "blob", 1, true)?,
            files: referenced_files(&ws.doc)?,
        })
    }

    // The empty JSON envelope accounts for quoted metadata and punctuation.
    // File keys are validated, lowercase 64-digit hex. No payload is read.
    fn legacy_size(&self) -> Result<u64> {
        let blank = Bundle {
            format: "listcove-native".into(),
            version: 1,
            workspace_id: self.workspace.clone(),
            heads: self.heads.clone(),
            native: String::new(),
            sha256: "0".repeat(64),
            files: BTreeMap::new(),
        };
        let mut size =
            serde_json::to_vec(&blank)?.len() as u64 + (self.native.len() as u64).div_ceil(3) * 4;
        for (i, meta) in self.files.values().enumerate() {
            size += 64 + 5 + u64::from(i != 0) + meta["size"].as_u64().unwrap().div_ceil(3) * 4;
        }
        Ok(size)
    }

    fn write_native(&mut self, out: &mut dyn Write) -> Result<[u8; 32]> {
        let mut hashed = HashedWriter::new(out);
        let length = self.native.len();
        ensure!(
            io::copy(&mut self.native, &mut hashed)? == length as u64,
            "native_length_mismatch"
        );
        Ok(hashed.hash.finalize().into())
    }

    fn write_v1(mut self, out: &mut dyn Write) -> Result<()> {
        write!(
            out,
            "{{\"format\":\"listcove-native\",\"version\":1,\"workspace_id\":{},\"heads\":{},\"native\":\"",
            serde_json::to_string(&self.workspace)?,
            serde_json::to_string(&self.heads)?
        )?;
        let mut encoded = EncoderWriter::new(&mut *out, &STANDARD);
        let sha = self.write_native(&mut encoded)?;
        encoded.finish()?;
        drop(encoded);
        write!(
            out,
            "\",\"sha256\":\"{:x}\",\"files\":{{",
            sha2::digest::Output::<Sha256>::from(sha)
        )?;
        for (i, (hash, meta)) in self.files.iter().enumerate() {
            if i != 0 {
                out.write_all(b",")?;
            }
            write!(out, "\"{hash}\":\"")?;
            let mut encoded = EncoderWriter::new(&mut *out, &STANDARD);
            encoded.write_all(&self.ws.blob(meta)?)?;
            encoded.finish()?.write_all(b"\"")?;
        }
        out.write_all(b"}}")?;
        Ok(())
    }

    fn write_v2(mut self, out: &mut dyn Write) -> Result<()> {
        out.write_all(MAGIC)?;
        out.write_all(&[u8::try_from(self.workspace.len())?])?;
        out.write_all(self.workspace.as_bytes())?;
        out.write_all(&Sha256::digest(self.heads.as_bytes()))?;
        out.write_all(&(self.native.len() as u64).to_be_bytes())?;
        let sha = self.write_native(out)?;
        out.write_all(&sha)?;
        out.write_all(&(self.files.len() as u64).to_be_bytes())?;
        for (hash, meta) in &self.files {
            let bytes = self.ws.blob(meta)?;
            out.write_all(hash.as_bytes())?;
            out.write_all(&(bytes.len() as u64).to_be_bytes())?;
            out.write_all(&bytes)?;
        }
        Ok(())
    }
}

fn fixed<const N: usize>(input: &mut dyn Read) -> Result<[u8; N]> {
    let mut value = [0; N];
    input.read_exact(&mut value)?;
    Ok(value)
}

impl Workspace {
    pub fn write_sync_archive(&self, out: &mut dyn Write) -> Result<()> {
        Snapshot::new(self)?.write_v2(out)
    }
    pub fn write_legacy_snapshot(&self, out: &mut dyn Write) -> Result<()> {
        let snapshot = Snapshot::new(self)?;
        ensure!(
            snapshot.legacy_size()? <= MAX_ENVELOPE as u64,
            "snapshot size_limit: upgrade the peer for streamed sync"
        );
        snapshot.write_v1(out)
    }
    pub fn sync_snapshot(&self) -> Result<Vec<u8>> {
        let mut bytes = Vec::new();
        self.write_legacy_snapshot(&mut bytes)?;
        Ok(bytes)
    }
    pub(super) fn write_backup(&self, out: &mut dyn Write) -> Result<String> {
        let snapshot = Snapshot::new(self)?;
        let mut hashed = HashedWriter::new(out);
        if snapshot.legacy_size()? <= MAX_ENVELOPE as u64 {
            snapshot.write_v1(&mut hashed)?;
        } else {
            snapshot.write_v2(&mut hashed)?;
        }
        Ok(format!("{:x}", hashed.hash.finalize()))
    }

    pub(super) fn read_archive(
        &self,
        input: &mut dyn Read,
        workspace: Option<&str>,
        batch: &mut BlobBatch,
    ) -> Result<AutoCommit> {
        let mut input = BufReader::new(input);
        if input.fill_buf()?.first() != MAGIC.first() {
            let mut bytes = Vec::new();
            input
                .take(MAX_ENVELOPE as u64 + 1)
                .read_to_end(&mut bytes)?;
            return self.unpack(&bytes, workspace, batch);
        }
        ensure!(
            &fixed::<10>(&mut input)? == MAGIC,
            "incompatible backup format"
        );
        let mut id = vec![0; fixed::<1>(&mut input)?[0] as usize];
        input.read_exact(&mut id)?;
        let id = std::str::from_utf8(&id)?;
        Uuid::parse_str(id)?;
        self.check_archive_workspace(id, workspace)?;
        let expected_heads = fixed::<32>(&mut input)?;
        let native_size = u64::from_be_bytes(fixed(&mut input)?);
        let native_limit = self.conn.limit(Limit::SQLITE_LIMIT_LENGTH)? as u64;
        ensure!(
            native_size <= native_limit,
            "native document exceeds SQLite storage limit"
        );

        // Automerge loads its native history from contiguous bytes. Allocate as
        // data arrives, independently of attachment count or declared length.
        let mut doc = {
            let mut raw = Vec::new();
            let mut writer = HashedWriter::new(&mut raw);
            ensure!(
                io::copy(&mut input.by_ref().take(native_size), &mut writer)? == native_size,
                "truncated_native_document"
            );
            ensure!(
                writer.hash.finalize()[..] == fixed::<32>(&mut input)?,
                "native_digest_mismatch"
            );
            AutoCommit::load(&raw)?
        };
        check_native(&doc)?;
        ensure!(
            read(&doc, "workspace")? == Some(json!(id))
                && Sha256::digest(heads(&mut doc).as_bytes())[..] == expected_heads,
            "snapshot_manifest_mismatch"
        );
        let refs = referenced_files(&doc)?;
        ensure!(
            u64::from_be_bytes(fixed(&mut input)?) == refs.len() as u64,
            "attachment_count_mismatch"
        );
        for (hash, meta) in refs {
            ensure!(
                fixed::<64>(&mut input).with_context(|| format!("missing_attachment: {hash}"))?[..]
                    == *hash.as_bytes(),
                "attachment_manifest_mismatch: expected {hash}"
            );
            let size = u64::from_be_bytes(
                fixed(&mut input).with_context(|| format!("truncated_attachment: {hash}"))?,
            );
            ensure!(meta["size"] == size, "attachment_size_mismatch: {hash}");
            // referenced_files has validated the per-file limit before this allocation.
            let mut data = vec![0; size as usize];
            input
                .read_exact(&mut data)
                .with_context(|| format!("truncated_attachment: {hash}"))?;
            ensure!(digest(&data) == hash, "attachment_digest_mismatch: {hash}");
            self.store_verified_blob(&hash, &data, batch)?;
        }
        ensure!(input.fill_buf()?.is_empty(), "trailing archive data");
        Ok(doc)
    }
}
