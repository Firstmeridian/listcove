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
    let (dest, mut restored) = new_workspace()?;
    restored.command("restore_backup", file)?;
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
    for invalid in [
        corrupt.as_slice(),
        &trailing,
        &bytes[..bytes.len() - 1],
        &oversized_native,
    ] {
        assert!(ws.join_sync_archive(&wid, &mut &invalid[..]).is_err());
        check_untouched(&ws)?;
    }
    ws.connection().execute_batch("CREATE TEMP TRIGGER fail_save BEFORE INSERT ON native BEGIN SELECT RAISE(ABORT,'injected disk failure'); END;")?;
    assert!(ws.join_sync_archive(&wid, &mut bytes.as_slice()).is_err());
    check_untouched(&ws)?;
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
