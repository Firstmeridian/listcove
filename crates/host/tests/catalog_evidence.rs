use anyhow::Result;
use listcove_core::Workspace;
use listcove_host::desktop_command;
use serde_json::{Value, json};
use tempfile::tempdir;

fn observe(db: &mut Workspace, task: &Value, patch: &Value) -> Result<Value> {
    let current = db.command(
        "get_task",
        json!({"id":task,"include_list":true,"include_list_revision":true}),
    )?;
    let list = &current["active_list"];
    let id = list["id"].as_str().unwrap();
    let mut item = json!({"name":list["name"]});
    if let Some(qualifier) = list["qualifiers"].get("en") {
        item["qualifier"] = qualifier.clone();
    }
    let mut request = json!({
        "id":task, "expected_version":current["version"],"expected_list_version":list["version"],
        "expected_workspace_id":db.workspace_id()?, "expected_writer_id":db.writer_id(),
        "expected_lists":{"lang":"en","items":{id:item},"observed_at":list["observed_at"]}
    });
    request
        .as_object_mut()
        .unwrap()
        .extend(patch.as_object().unwrap().clone());
    Ok(request)
}

fn moved_list(op: &str) -> Result<()> {
    for mode in ["unique", "named group", "explicit ungrouped", "suffix"] {
        let root = tempdir()?;
        let path = root.path().join("workspace");
        let mut db = Workspace::open(&path)?;
        let parent = db.command("create_group", json!({"name":"Work"}))?;
        let from = db.command("create_group", json!({"name":"First"}))?;
        let to = db.command("create_group", json!({"name":"Second"}))?;
        let grouped = db.command(
            "create_list",
            json!({"name":"Plan","group_id":parent["id"]}),
        )?;
        let ungrouped = db.command("create_list", json!({"name":"Plan"}))?;
        let list = match mode {
            "named group" => grouped,
            "explicit ungrouped" => ungrouped,
            _ => db.command(
                "create_list",
                json!({
                    "name":if mode=="unique" {"Unique"}else{"Work / Plan"},"group_id":from["id"]
                }),
            )?,
        };
        let task = db.command(
            "save_task",
            json!({"task":{"title":"Report","list_id":list["id"]}}),
        )?["id"]
            .clone();
        let file = root.path().join("bytes.txt");
        std::fs::write(&file, b"abc")?;
        let rule = json!({"frequency":"daily","start":"2027-01-01","timezone":"UTC"});
        let patch = match op {
            "add_step" => json!({"title":"Check"}),
            "set_step" | "remove_step" | "resolve_step" => {
                let step = db.command("add_step", json!({"id":task,"title":"Check"}))?["steps"][0]
                    ["id"]
                    .clone();
                let mut patch = json!({"step_id":step});
                if op == "set_step" {
                    patch["completed"] = json!(true)
                }
                if op == "resolve_step" {
                    let other = tempdir()?;
                    let mut peer = Workspace::open(other.path())?;
                    peer.join_workspace(&db.workspace_id()?, &db.sync_snapshot()?)?;
                    peer.command("remove_step", json!({"id":task,"step_id":step}))?;
                    db.command(
                        "set_step",
                        json!({"id":task,"step_id":step,"completed":true}),
                    )?;
                    db.sync_merge(&peer.sync_snapshot()?)?;
                    patch["candidate"] = json!({"title":"Check","completed":true});
                }
                patch
            }
            "add_attachment" => json!({"path":file}),
            "remove_attachment" => {
                let added = db.command("add_attachment", json!({"id":task,"path":file}))?;
                json!({"attachment_id":added["attachments"][0]["id"]})
            }
            "set_recurrence" => rule.clone(),
            "generate_occurrences" => {
                db.command(
                    "set_recurrence",
                    json!({"id":task,"frequency":"daily","start":rule["start"],"timezone":"UTC"}),
                )?;
                json!({"through":rule["start"]})
            }
            _ => unreachable!(),
        };
        let old = observe(&mut db, &task, &patch)?;
        let qualifier = &old["expected_lists"]["items"][list["id"].as_str().unwrap()]["qualifier"];
        match mode {
            "unique" => assert!(qualifier.is_null()),
            "named group" => assert_eq!(qualifier["group_id"], parent["id"]),
            "explicit ungrouped" => assert_eq!(qualifier.get("group_id"), Some(&Value::Null)),
            _ => assert_eq!(
                qualifier,
                &json!({"label":format!("Work / Plan · {}",&list["id"].as_str().unwrap()[..8])})
            ),
        }
        db.command("rename_list", json!({"id":list["id"],"group_id":to["id"]}))?;
        let current = observe(&mut db, &task, &patch)?;
        assert_eq!(old["expected_version"], current["expected_version"]);
        assert_ne!(
            old["expected_list_version"],
            current["expected_list_version"]
        );
        let heads = db.sync_heads()?;
        let submit = |db: &mut Workspace, args| desktop_command(db, &path, op, args);
        let receipt = if matches!(mode, "named group" | "explicit ungrouped") {
            assert_ne!(
                old["expected_lists"]["items"],
                current["expected_lists"]["items"]
            );
            assert_eq!(
                submit(&mut db, old).unwrap_err().to_string(),
                "stale_version"
            );
            assert_eq!(db.sync_heads()?, heads);
            assert_eq!(observe(&mut db, &task, &patch)?, current);
            submit(&mut db, current)?
        } else {
            assert_eq!(
                old["expected_lists"]["items"],
                current["expected_lists"]["items"]
            );
            submit(&mut db, old)?
        };
        assert_ne!(db.sync_heads()?, heads);
        drop(db);
        let mut db = Workspace::open(&path)?;
        let stored = db.command("get_task", json!({"id":task}))?;
        assert_eq!(stored["list_id"], list["id"]);
        match op {
            "add_step" | "set_step" | "resolve_step" => {
                let steps = stored["steps"].as_array().unwrap();
                assert_eq!(steps.len(), 1);
                assert_eq!(steps[0]["title"], "Check");
                assert_eq!(steps[0]["completed"], op != "add_step");
                assert_eq!(stored["conflicts"], json!({}));
            }
            "remove_step" => assert_eq!(stored["steps"], json!([])),
            "add_attachment" => {
                assert_eq!(stored["attachments"].as_array().unwrap().len(), 1);
                let bytes = db.command(
                    "read_attachment",
                    json!({"id":task,"attachment_id":stored["attachments"][0]["id"]}),
                )?;
                assert_eq!(bytes["bytes_base64"], "YWJj");
            }
            "remove_attachment" => assert_eq!(stored["attachments"], json!([])),
            "set_recurrence" => assert_eq!(stored["recurrence"]["start"], rule["start"]),
            "generate_occurrences" => {
                assert_eq!(receipt["ids"].as_array().unwrap().len(), 1);
                let instance = db.command("get_task", json!({"id":receipt["ids"][0]}))?;
                assert_eq!(instance["list_id"], list["id"]);
                let next = observe(&mut db, &task, &patch)?;
                assert_eq!(submit(&mut db, next)?["ids"], json!([]));
            }
            _ => unreachable!(),
        }
    }
    Ok(())
}

#[test]
fn moving_a_short_code_only_list_keeps_independent_operations_valid() {
    let mut failures = vec![];
    for op in [
        "add_step",
        "set_step",
        "remove_step",
        "resolve_step",
        "add_attachment",
        "remove_attachment",
        "set_recurrence",
        "generate_occurrences",
    ] {
        if let Err(e) = moved_list(op) {
            failures.push((op, e.to_string()));
        }
    }
    assert!(failures.is_empty(), "{failures:?}");
}
