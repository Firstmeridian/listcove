use anyhow::Result;
use listcove_core::Workspace;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs, io, path::Path};
use tempfile::TempDir;

fn new_workspace() -> Result<(TempDir, Workspace)> {
    let dir = TempDir::new()?;
    let ws = Workspace::open(dir.path())?;
    Ok((dir, ws))
}

fn add(ws: &mut Workspace, task: &Value, path: &Path, bytes: &[u8]) -> Result<()> {
    fs::write(path, bytes)?;
    ws.command("add_attachment", json!({"id":task["id"],"path":path}))?;
    fs::remove_file(path)?;
    Ok(())
}

#[test]
fn full_backup_restores_an_existing_workspace_larger_than_one_legacy_frame() -> Result<()> {
    const SIZE: usize = 16 * 1024 * 1024;
    let tmp = TempDir::new()?;
    let (old_root, mut source) = new_workspace()?;
    let task = source.command("save_task", json!({"task":{"title":"Attachments"}}))?;
    source.command("add_step", json!({"id":task["id"],"title":"Review files"}))?;
    let mut originals = BTreeMap::new();
    for i in 1..=9u8 {
        let bytes = vec![i; SIZE];
        let name = format!("source-{i}.bin");
        originals.insert(name.clone(), format!("{:x}", Sha256::digest(&bytes)));
        add(&mut source, &task, &tmp.path().join(name), &bytes)?;
        if i == 1 {
            // Two selected files with different names can share one content object.
            originals.insert("copy.bin".to_owned(), originals["source-1.bin"].clone());
            add(&mut source, &task, &tmp.path().join("copy.bin"), &bytes)?;
        }
    }
    drop(source);
    let mut source = Workspace::open(old_root.path())?;
    let mut legacy = Vec::new();
    let err = source.write_legacy_snapshot(&mut legacy).unwrap_err();
    assert!(err.to_string().contains("snapshot size_limit"));
    assert!(legacy.is_empty());
    let identity = source.workspace_id()?;
    let before = source.command("get_task", json!({"id":task["id"]}))?;
    let history = source.command("history", json!({"id":task["id"]}))?;
    let path = tmp.path().join("large.lcb");
    let file = json!({"path":path});
    let saved = source.command("backup", file.clone())?;
    let length = fs::metadata(&path)?.len();
    assert_eq!(saved["bytes"], length);
    assert!((9 * SIZE as u64..10 * SIZE as u64).contains(&length));
    let mut sha = Sha256::new();
    io::copy(&mut fs::File::open(&path)?, &mut sha)?;
    assert_eq!(saved["sha256"], format!("{:x}", sha.finalize()));
    let preview = Workspace::preview_backup(&path, || false)?;
    assert_eq!(preview["bytes"], length);
    assert_eq!(preview["sha256"], saved["sha256"]);
    assert_eq!(preview["declared_workspace_id"], identity);
    let (dest, mut restored) = new_workspace()?;
    restored.command(
        "restore_backup",
        json!({"path":path, "expected_backup_sha256":preview["sha256"]}),
    )?;
    drop(restored);
    let mut restored = Workspace::open(dest.path())?;
    assert_eq!(restored.workspace_id()?, identity);
    let row = restored.command("get_task", json!({"id":task["id"]}))?;
    assert_eq!(row, before);
    assert_eq!(
        restored.command("history", json!({"id":task["id"]}))?,
        history
    );
    for meta in row["attachments"].as_array().unwrap() {
        let contents = restored
            .attachment_bytes(task["id"].as_str().unwrap(), meta["id"].as_str().unwrap())?;
        assert_eq!(contents.len(), SIZE);
        assert_eq!(
            format!("{:x}", Sha256::digest(contents)),
            originals[meta["name"].as_str().unwrap()]
        );
    }
    println!("full backup bytes={length}, distinct blobs=9, verified restored references=10");
    Ok(())
}

#[test]
fn incomplete_archives_or_commit_failure_preserve_the_workspace_and_its_existing_file() -> Result<()>
{
    let tmp = TempDir::new()?;
    let (_source_root, mut source) = new_workspace()?;
    let task = source.command("save_task", json!({"task":{"title":"Two files"}}))?;
    for bytes in [b"first".as_slice(), b"second"] {
        add(&mut source, &task, &tmp.path().join("real.bin"), bytes)?;
    }
    let mut bytes = Vec::new();
    source.write_sync_archive(&mut bytes)?;
    let wid = source.workspace_id()?;
    let (dest, mut ws) = new_workspace()?;
    let original_id = ws.workspace_id()?;
    let heads = ws.sync_heads()?;

    let dir = dest.path().join("attachments");
    fs::create_dir_all(&dir)?;
    let retained = dir.join(format!("{:x}", Sha256::digest(b"first")));
    fs::write(&retained, b"first")?;
    let check_untouched = |ws: &Workspace| -> Result<()> {
        assert_eq!(ws.workspace_id()?, original_id);
        assert_eq!(ws.sync_heads()?, heads);
        assert_eq!(fs::read_dir(&dir)?.count(), 1);
        assert_eq!(fs::read(&retained)?, b"first");
        Ok(())
    };
    // V1 also stages one verified blob at a time. The last manifest entry
    // fails after the first previously absent blob has been written.
    let mut legacy: Value = serde_json::from_slice(&source.sync_snapshot()?)?;
    let last_hash = legacy["files"]
        .as_object()
        .unwrap()
        .keys()
        .max()
        .unwrap()
        .clone();
    assert_eq!(last_hash, format!("{:x}", Sha256::digest(b"first")));
    legacy["files"][&last_hash] = json!("AAAAAAAA");
    assert!(
        ws.join_workspace(&wid, &serde_json::to_vec(&legacy)?)
            .is_err()
    );
    check_untouched(&ws)?;
    // Check late failures after at least the first file was consumed. Trailing
    // bytes arrive after both files have been validated and provisionally saved.
    let mut corrupt = bytes.clone();
    *corrupt.last_mut().unwrap() ^= 1;
    let mut trailing = bytes.clone();
    trailing.push(0);
    let mut oversized_native = bytes.clone();
    let native_len = 10 + 1 + wid.len() + 32;
    oversized_native[native_len..native_len + 8].copy_from_slice(&u64::MAX.to_be_bytes());
    let selected = tmp.path().join("confirmed.lcb");
    for (invalid, reason) in [
        (corrupt.as_slice(), "attachment_digest_mismatch"),
        (&trailing, "trailing archive data"),
        (&bytes[..bytes.len() - 1], "truncated_attachment"),
        (
            &oversized_native,
            "native document exceeds SQLite storage limit",
        ),
    ] {
        assert!(ws.join_sync_archive(&wid, &mut &invalid[..]).is_err());
        check_untouched(&ws)?;
        // A matching aggregate digest cannot replace native validation.
        fs::write(&selected, invalid)?;
        let checked = json!({"path":selected,"expected_backup_sha256":format!("{:x}",Sha256::digest(invalid))});
        let err = ws.command("restore_backup", checked).unwrap_err();
        assert!(err.to_string().contains(reason), "{err}");
        check_untouched(&ws)?;
        ws.require_fresh()?;
    }
    ws.connection().execute_batch("CREATE TEMP TRIGGER fail_save BEFORE INSERT ON native BEGIN SELECT RAISE(ABORT,'injected disk failure'); END;")?;
    assert!(ws.join_sync_archive(&wid, &mut bytes.as_slice()).is_err());
    check_untouched(&ws)?;
    fs::write(&selected, &bytes)?;
    let command =
        json!({"path":selected,"expected_backup_sha256":format!("{:x}", Sha256::digest(&bytes))});
    let err = ws.command("restore_backup", command).unwrap_err();
    assert!(err.to_string().contains("injected disk failure"), "{err}");
    check_untouched(&ws)?;
    ws.require_fresh()?;
    ws.connection().execute_batch("DROP TRIGGER fail_save")?;
    ws.join_sync_archive(&wid, &mut bytes.as_slice())?;
    assert_eq!(ws.sync_heads()?, source.sync_heads()?);
    assert_eq!(fs::read_dir(dir)?.count(), 2);
    Ok(())
}

#[test]
fn small_backups_still_use_v1_json_and_old_v1_backups_restore() -> Result<()> {
    let tmp = TempDir::new()?;
    let (_root, mut source) = new_workspace()?;
    let task = source.command("save_task", json!({"task":{"title":"Old archive"}}))?;
    let path = tmp.path().join("small.lcb");
    source.command("backup", json!({"path":path}))?;
    let bytes = fs::read(&path)?;
    let json: Value = serde_json::from_slice(&bytes)?;
    assert_eq!(json["version"], 1);
    assert_eq!(source.sync_snapshot()?, bytes);
    // V1 was a JSON object. Alternate ordering and whitespace from a previous
    // serializer are valid as well.
    fs::write(&path, serde_json::to_vec_pretty(&json)?)?;
    let (_fresh, mut dest) = new_workspace()?;
    dest.command("restore_backup", json!({"path":path}))?;
    assert_eq!(dest.command("get_task", json!({"id":task["id"]}))?, task);
    Ok(())
}

#[test]
fn confirmation_tracks_the_whole_v1_file_and_a_denial_leaves_a_real_restore() -> Result<()> {
    let tmp = TempDir::new()?;
    let (_source_root, mut source) = new_workspace()?;
    let list = source.command("create_list", json!({"name":"Reading"}))?;
    let tag = source.command("create_tag", json!({"name":"Local"}))?;
    let task = source.command(
        "save_task",
        json!({
            "task":{"title":"A","list_id":list["id"],"tag_ids":[tag["id"]]}
        }),
    )?;
    let id = &task["id"];
    add(&mut source, &task, &tmp.path().join("story.txt"), b"story")?;
    let row = source.command("get_task", json!({"id":id}))?;
    let history = source.command("history", json!({"id":id}))?;
    let mut a = source.sync_snapshot()?;
    source.command("update_task", json!({"id":id,"title":"B"}))?;
    let mut b = source.sync_snapshot()?;
    let original_len = a.len();
    let size = a.len().max(b.len()) + 1;
    a.resize(size, b' ');
    b.resize(size, b' ');
    let path = tmp.path().join("review.lcb");
    let mtime = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_770_000_000);
    let place = |bytes: &[u8]| -> Result<()> {
        fs::write(&path, bytes)?;
        fs::File::options()
            .write(true)
            .open(&path)?
            .set_modified(mtime)?;
        Ok(())
    };
    place(&a)?;
    let original = fs::metadata(&path)?;
    let request = json!({"path":path,"expected_backup_sha256":format!("{:x}", Sha256::digest(&a))});
    let (dest, mut ws) = new_workspace()?;
    let before = ws.command("workspace_meta", json!({}))?;
    let mut alternate = a.clone();
    alternate[size - 1] = b'\n';
    for replacement in [b, alternate] {
        place(&replacement)?;
        let metadata = fs::metadata(&path)?;
        assert_eq!(original.modified()?, metadata.modified()?);
        assert_eq!(original.len(), metadata.len());
        assert_eq!(
            ws.command("restore_backup", request.clone())
                .unwrap_err()
                .to_string(),
            "backup_changed"
        );
        assert_eq!(ws.command("workspace_meta", json!({}))?, before);
        assert!(!dest.path().join("attachments").exists());
    }
    fs::write(&path, &a)?;
    let result = ws.command("restore_backup", request)?;
    assert_eq!(result["writer_id"], before["writer_id"]);
    assert_ne!(ws.writer_id(), source.writer_id());
    drop(ws);
    let mut ws = Workspace::open(dest.path())?;
    assert_eq!(ws.workspace_id()?, source.workspace_id()?);
    assert_eq!(ws.command("get_task", json!({"id":id}))?, row);
    assert_eq!(ws.command("history", json!({"id":id}))?, history);
    assert_eq!(
        ws.attachment_bytes(
            id.as_str().unwrap(),
            row["attachments"][0]["id"].as_str().unwrap()
        )?,
        b"story"
    );
    assert_eq!(ws.sync_snapshot()?, a[..original_len]);
    Ok(())
}

#[test]
fn a_full_sqlite_database_rolls_back_a_confirmed_restore_before_retry() -> Result<()> {
    use listcove_core::rusqlite::{Error, ErrorCode};

    let tmp = TempDir::new()?;
    let (_root, mut source) = new_workspace()?;
    // Even if compressed native bytes fit, projecting the note needs new pages.
    let task = source.command(
        "save_task",
        json!({"task":{"title":"Projection","notes":"n".repeat(128 * 1024)}}),
    )?;
    add(&mut source, &task, &tmp.path().join("file"), b"staged")?;
    let selected = tmp.path().join("selected.lcb");
    let saved = source.command("backup", json!({"path":selected}))?;
    let request = json!({"path":selected, "expected_backup_sha256":saved["sha256"]});

    let (dest, mut ws) = new_workspace()?;
    let before = ws.command("workspace_meta", json!({}))?;
    let pages: u32 = ws
        .connection()
        .query_row("PRAGMA page_count", [], |row| row.get(0))?;
    ws.connection()
        .execute_batch(&format!("PRAGMA max_page_count={pages}"))?;
    let err = ws.command("restore_backup", request.clone()).unwrap_err();
    assert_eq!(
        err.downcast_ref::<Error>()
            .and_then(Error::sqlite_error_code),
        Some(ErrorCode::DiskFull),
        "{err:#}"
    );
    assert_eq!(ws.command("workspace_meta", json!({}))?, before);
    assert!(!dest.path().join("attachments").exists());
    drop(ws);

    // Reopen removes the connection-local limit. The one-time initialization
    // slot must still exist in the database, and no old receipt may claim it.
    let mut ws = Workspace::open(dest.path())?;
    ws.require_fresh()?;
    assert_eq!(ws.command("workspace_meta", json!({}))?, before);
    ws.command("restore_backup", request)?;
    assert_eq!(ws.sync_heads()?, source.sync_heads()?);
    assert_eq!(
        fs::read(
            dest.path()
                .join("attachments")
                .join(format!("{:x}", Sha256::digest(b"staged")))
        )?,
        b"staged"
    );
    Ok(())
}
