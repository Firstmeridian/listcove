use anyhow::Result;
use chrono::{DateTime, Utc};
use listcove_core::Workspace;
use listcove_host::files::{dispatch, dispatch_with_clock, preview_export};
use serde_json::{Value, json};
use std::fs;

fn at_midnight() -> impl FnMut() -> DateTime<Utc> {
    let mut clock = ["2027-01-01T04:59:59Z", "2027-01-01T05:00:00Z"].into_iter();
    move || clock.next().unwrap().parse().unwrap()
}

#[test]
fn automatic_day_must_match_on_preview_on_arrival_and_before_replacing_the_file() -> Result<()> {
    let before = "2027-01-01T04:59:59Z".parse()?;
    let after = "2027-01-01T05:00:00Z".parse()?;
    for today_view in [true, false] {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("workspace");
        let target = dir.path().join("copy.json");
        let mut ws = Workspace::open(&root)?;
        let tasks = ws.command(
            "create_tasks",
            json!({"tasks":[
                {"title":"Report","planned_date":"2026-12-31","notes":"December"},
                {"title":"Report","planned_date":"2027-01-01","notes":"January"}
            ]}),
        )?;
        let scope = |day: &str| {
            let mut q = json!({"today":day,"timezone":"America/New_York"});
            if today_view {
                q["view"] = json!("today");
            } else {
                q["view"] = json!("all");
                q["dimension"] = json!("planned");
                q["from"] = json!(day);
                q["to"] = json!(day);
            }
            json!({"scope":"filter","query":q,"automatic_day":true})
        };
        let request = scope("2026-12-31");
        let preview = preview_export(&mut ws, request.clone(), || before)?;
        assert_eq!(preview["host_day"], "2026-12-31");
        assert_eq!(preview["tasks"], 1);
        assert_eq!(preview["members"][0]["id"], tasks["tasks"][0]["id"]);
        let stale = |result: Result<Value>| {
            assert_eq!(result.unwrap_err().to_string(), "export_scope_changed")
        };
        stale(preview_export(&mut ws, request.clone(), || after));
        stale(preview_export(&mut ws, request.clone(), at_midnight()));
        let mut inconsistent = request.clone();
        if today_view {
            inconsistent["automatic_day"] = json!(false);
        } else {
            inconsistent["query"]["to"] = json!("2027-01-01");
        }
        stale(preview_export(&mut ws, inconsistent, || before));
        let saving = |mut q: Value, p: &Value| {
            q["path"] = json!(target);
            q["expected_revision"] = p["revision"].clone();
            q["expected_host_day"] = p["host_day"].clone();
            q
        };
        let input = saving(request, &preview);
        for proof in [None, Some(json!("2027-01-01")), Some(Value::Null)] {
            let mut invalid = input.clone();
            invalid.as_object_mut().unwrap().remove("expected_host_day");
            if let Some(day) = proof {
                invalid["expected_host_day"] = day;
            }
            stale(dispatch_with_clock(
                &mut ws,
                &root,
                "file_export",
                invalid,
                || before,
            ));
        }
        for exists in [false, true] {
            if exists {
                fs::write(&target, b"previous contents")?;
            }
            stale(dispatch_with_clock(
                &mut ws,
                &root,
                "file_export",
                input.clone(),
                || after,
            ));
            let late =
                dispatch_with_clock(&mut ws, &root, "file_export", input.clone(), at_midnight());
            assert_eq!(
                target.exists(),
                exists,
                "cross-midnight export created a file"
            );
            if exists {
                assert_eq!(fs::read(&target)?, b"previous contents");
            }
            stale(late);
            // A rejected post-flush replacement must discard its temporary file.
            assert_eq!(fs::read_dir(dir.path())?.count(), 1 + usize::from(exists));
            assert_eq!(ws.sync_heads()?, preview["revision"]);
        }
        let fresh = scope("2027-01-01");
        let next = preview_export(&mut ws, fresh.clone(), || after)?;
        assert_eq!(next["revision"], preview["revision"]);
        assert_eq!(next["host_day"], "2027-01-01");
        assert_eq!(next["members"][0]["id"], tasks["tasks"][1]["id"]);
        let result = dispatch_with_clock(
            &mut ws,
            &root,
            "file_export",
            saving(fresh.clone(), &next),
            || after,
        )?;
        let doc: Value = serde_json::from_slice(&fs::read(target)?)?;
        assert_eq!(result["tasks"], 1);
        assert_eq!(
            doc["scope"],
            json!({"scope":"filter","query":fresh["query"]})
        );
        assert_eq!(doc["tasks"][0]["notes"], "January");
        assert_eq!(doc["tasks"][0]["id"], next["members"][0]["id"]);
        assert_eq!(doc["tasks"].as_array().unwrap().len(), 1);
    }
    Ok(())
}

#[test]
fn fixed_scopes_ignore_midnight_but_require_the_reviewed_revision() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().join("workspace");
    let target = dir.path().join("fixed.json");
    let mut ws = Workspace::open(&root)?;
    let tasks = ws.command(
        "create_tasks",
        json!({"tasks":[
            {"title":"Dated","planned_date":"2026-12-31"},{"title":"Undated"}
        ]}),
    )?;
    for (index, mut query) in [
        (0, json!({"from":"2026-12-31","to":"2026-12-31"})),
        (0, json!({"from":"2026-11-01","to":"2027-02-12"})),
        (1, json!({"undated":true})),
    ] {
        query["today"] = json!("2026-12-31");
        query["timezone"] = json!("America/New_York");
        let scope = json!({"scope":"filter","query":query,"automatic_day":false});
        let clock = || panic!("a fixed filter must not consult the clock");
        let old = preview_export(&mut ws, scope.clone(), clock)?;
        assert!(old.get("host_day").is_none());
        let mut input = scope.clone();
        input["path"] = json!(target);
        input["expected_revision"] = old["revision"].clone();
        fs::write(&target, b"keep")?;
        ws.command(
            "create_tag",
            json!({"name":format!("Unrelated {}",old["revision"])}),
        )?;
        let heads = ws.sync_heads()?;
        let error =
            dispatch_with_clock(&mut ws, &root, "file_export", input.clone(), clock).unwrap_err();
        assert_eq!(error.to_string(), "workspace changed since preview");
        assert_eq!(fs::read(&target)?, b"keep");
        let new = preview_export(&mut ws, scope, clock)?;
        assert_eq!(old["members"], new["members"]);
        input["expected_revision"] = new["revision"].clone();
        dispatch_with_clock(&mut ws, &root, "file_export", input, clock)?;
        let file: Value = serde_json::from_slice(&fs::read(&target)?)?;
        assert_eq!(file["tasks"].as_array().unwrap().len(), 1);
        assert_eq!(file["tasks"][0]["id"], tasks["tasks"][index]["id"]);
        assert_eq!(file["scope"], json!({"scope":"filter","query":query}));
        assert_eq!(ws.sync_heads()?, heads);
    }
    Ok(())
}

#[test]
fn invalid_selection_and_changed_or_missing_files_never_overwrite_a_reviewed_export() -> Result<()>
{
    let dir = tempfile::tempdir()?;
    let root = dir.path().join("workspace");
    let target = dir.path().join("saved.json");
    let source = dir.path().join("attachment.bin");
    let mut ws = Workspace::open(&root)?;
    let first = ws.command(
        "save_task",
        json!({"task":{"title":"Original","notes":"Body"}}),
    )?;
    let id = &first["id"];
    fs::write(&source, b"red")?;
    let attached = ws.command("add_attachment", json!({"id":id,"path":source}))?;
    let scope = json!({"scope":"selected","ids":[id],"include_attachments":true});
    let original = ws.command("preview_export", scope.clone())?;
    let mut export = scope.clone();
    export["path"] = json!(target);
    export["expected_revision"] = original["revision"].clone();
    dispatch(&mut ws, &root, "file_export", export.clone())?;
    let prev = fs::read(&target)?;
    let doc: Value = serde_json::from_slice(&prev)?;
    let old_file = &attached["attachments"][0];
    assert_eq!(doc["files"][old_file["sha256"].as_str().unwrap()], "cmVk");
    let mut invalid = export.clone();
    invalid["ids"] = json!([id, "unknown"]);
    let error = dispatch(&mut ws, &root, "file_export", invalid).unwrap_err();
    assert_eq!(error.to_string(), "invalid_selection");
    assert_eq!(fs::read(&target)?, prev);
    let list = ws.command("create_list", json!({"name":"New list"}))?;
    ws.command(
        "update_task",
        json!({"id":id,"title":"Changed","list_id":list["id"]}),
    )?;
    ws.command(
        "remove_attachment",
        json!({"id":id,"attachment_id":old_file["id"]}),
    )?;
    fs::write(&source, b"new")?;
    ws.command("add_attachment", json!({"id":id,"path":source}))?;
    let error = dispatch(&mut ws, &root, "file_export", export.clone()).unwrap_err();
    assert_eq!(error.to_string(), "workspace changed since preview");
    assert_eq!(fs::read(&target)?, prev);
    let latest = ws.command("preview_export", scope.clone())?;
    let row = &latest["members"][0];
    assert_eq!(row["id"], *id);
    assert_eq!(row["title"], "Changed");
    assert_eq!(row["list_id"], list["id"]);
    let hash = row["attachments"][0]["sha256"].as_str().unwrap();
    let blob = root.join("attachments").join(hash);
    fs::remove_file(&blob)?;
    export["expected_revision"] = latest["revision"].clone();
    assert_eq!(ws.command("preview_export", scope.clone())?, latest);
    let error = dispatch(&mut ws, &root, "file_export", export.clone()).unwrap_err();
    assert!(
        error
            .to_string()
            .contains("missing or oversized attachment")
    );
    assert_eq!(fs::read(&target)?, prev);
    fs::write(blob, b"new")?;
    drop(ws);
    let mut ws = Workspace::open(&root)?;
    dispatch(&mut ws, &root, "file_export", export)?;
    let doc: Value = serde_json::from_slice(&fs::read(&target)?)?;
    assert_eq!(doc["scope"], scope);
    assert_eq!(doc["files"], json!({(hash):"bmV3"}));
    assert_eq!(doc["tasks"].as_array().unwrap().len(), 1);
    assert_eq!(doc["tasks"][0]["notes"], "Body");
    for key in ["id", "title", "list_id", "attachments"] {
        assert_eq!(doc["tasks"][0][key], row[key]);
    }
    assert_eq!(ws.sync_heads()?, latest["revision"]);
    Ok(())
}

#[test]
fn statistics_and_filtered_exports_share_live_categories_and_query_members() -> Result<()> {
    use listcove_host::files::stats;
    let dir = tempfile::tempdir()?;
    let mut ws = Workspace::open(dir.path())?;
    let list = ws.command("create_list", json!({"name":"List"}))?;
    let a = ws.command("create_tag", json!({"name":"A"}))?;
    let b = ws.command("create_tag", json!({"name":"B"}))?;
    let tasks = ws.command("create_tasks", json!({"tasks":[
        {"title":"Today","tag_ids":[a["id"],b["id"]],"planned_date":"2027-01-01"},
        {"title":"Other","list_id":list["id"],"tag_ids":[a["id"]]},
        {"title":"Trash","tag_ids":[b["id"]]},
        {"title":"Done","tag_ids":[b["id"]],"due":{"at":"2027-01-01T00:20:00Z","timezone":"UTC"}}
    ]}))?;
    let rows = &tasks["tasks"];
    ws.command("delete_task", json!({"id":rows[2]["id"]}))?;
    ws.command(
        "set_task_completed",
        json!({"id":rows[3]["id"],"completed":true}),
    )?;
    for (query, expected) in [
        (json!({}), vec![0, 1, 3]),
        (json!({"view":"trash"}), vec![2]),
        (
            json!({"tag_ids":[a["id"],b["id"]],"tag_mode":"all"}),
            vec![0],
        ),
        (json!({"list_ids":[list["id"]],"tag_ids":[b["id"]]}), vec![]),
        (
            json!({"dimension":"due","from":"2026-12-31","to":"2026-12-31","timezone":"America/New_York"}),
            vec![3],
        ),
        (
            json!({"list_ids":["inbox"],"sort":"manual","state":"open"}),
            vec![0],
        ),
    ] {
        let report = stats(&mut ws, query.clone())?;
        let args = json!({"scope":"filter","query":query,"include_deleted":true});
        let preview = ws.command("preview_export", args.clone())?;
        let file = ws.command("export_json", args)?;
        let wanted: std::collections::BTreeSet<_> = expected
            .iter()
            .map(|i| rows[*i]["id"].as_str().unwrap())
            .collect();
        assert_eq!(report["total"], wanted.len());
        assert_eq!(report["completed"], usize::from(expected.contains(&3)));
        assert_eq!(report["completion_actions"], report["completed"]);
        assert_eq!(report["total"], preview["tasks"]);
        for result in [&preview["members"], &file["tasks"]] {
            let data = result.as_array().unwrap();
            assert_eq!(data.len(), wanted.len());
            assert!(
                data.iter()
                    .all(|t| wanted.contains(t["id"].as_str().unwrap()))
            );
        }
    }
    ws.command("delete_tag", json!({"id":b["id"]}))?;
    ws.command("delete_list", json!({"id":list["id"]}))?;
    for (query, reason) in [
        (
            json!({"tag_ids":[a["id"],b["id"]],"tag_mode":"any"}),
            "tag_not_found",
        ),
        (json!({"list_ids":["inbox",list["id"]]}), "list_not_found"),
    ] {
        for result in [
            stats(&mut ws, query.clone()),
            ws.command("preview_export", json!({"scope":"filter","query":query})),
            ws.command("export_json", json!({"scope":"filter","query":query})),
        ] {
            assert_eq!(result.unwrap_err().to_string(), reason);
        }
        // Browsing still tolerates a stale category until the user removes it.
        ws.command("search_tasks", query)?;
    }
    for query in [json!({"offset":0}), json!({"limit":1})] {
        assert_eq!(
            stats(&mut ws, query).unwrap_err().to_string(),
            "statistics require a full range"
        );
    }
    Ok(())
}

#[test]
fn desktop_requires_a_declared_filter_clock_and_uses_only_host_time() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().join("workspace");
    let target = dir.path().join("copy.json");
    let mut ws = Workspace::open(&root)?;
    let mut scope = json!({
        "scope":"filter",
        "query":{"view":"today","today":"2026-12-31","timezone":"America/New_York"},
        "expected_workspace_id":ws.workspace_id()?,
        "expected_writer_id":ws.writer_id()
    });
    let before = "2027-01-01T04:59:59Z".parse()?;
    let after = "2027-01-01T05:00:00Z".parse()?;
    let mut submit = |op: &str, data: &Value, time| {
        listcove_host::desktop_command_with_clock(&mut ws, &root, op, data.clone(), || time)
    };
    let stale = |result: Result<Value>| {
        assert_eq!(result.unwrap_err().to_string(), "export_scope_changed");
    };
    stale(submit("preview_export", &scope, before));
    scope["automatic_day"] = true.into();
    let result = submit("preview_export", &scope, before)?;
    assert_eq!(result["host_day"], "2026-12-31");
    scope["expected_revision"] = result["revision"].clone();
    scope["path"] = json!(target);
    stale(submit("file_export", &scope, before));
    scope["expected_host_day"] = result["host_day"].clone();
    stale(submit("file_export", &scope, after));
    let mut missing = scope.clone();
    missing.as_object_mut().unwrap().remove("automatic_day");
    stale(submit("file_export", &missing, before));
    assert!(!target.exists());
    submit("file_export", &scope, before)?;
    let file: Value = serde_json::from_slice(&fs::read(&target)?)?;
    assert_eq!(
        file["scope"],
        json!({"scope":"filter","query":scope["query"]})
    );
    Ok(())
}
