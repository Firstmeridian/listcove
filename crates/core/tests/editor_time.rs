use anyhow::Result;
use listcove_core::Workspace;
use serde_json::json;
use tempfile::TempDir;

#[test]
fn query_and_editor_share_one_civil_day_without_mutating_exports() -> Result<()> {
    let dir = TempDir::new()?;
    let mut ws = Workspace::open(dir.path())?;
    let due = json!({"at":"2016-12-31T23:59:60.123456789Z","timezone":"UTC"});
    let task = ws.command(
        "save_task",
        json!({"task":{"title":"year boundary","due":due}}),
    )?;
    let heads = ws.sync_heads()?;
    for (zone, day, local) in [
        ("UTC", "2016-12-31", "2016-12-31T23:59"),
        ("Asia/Kathmandu", "2017-01-01", "2017-01-01T05:44"),
        ("America/St_Johns", "2016-12-31", "2016-12-31T20:29"),
    ] {
        let query = json!({"dimension":"due","timezone":zone,"from":day,"to":day});
        let hit = ws.command("search_tasks", query.clone())?;
        assert_eq!(hit["total"], 1);
        assert_eq!(hit["tasks"][0]["due_day"], day);
        let detail = ws.command("get_task", json!({"id":task["id"],"timezone":zone}))?;
        assert_eq!(detail["editor_times"]["due"]["local"], local);
        let export = ws.command("export_json", json!({"scope":"filter","query":query}))?;
        let copy = &export["tasks"][0];
        assert_eq!(copy["id"], task["id"]);
        assert_eq!(copy["due"], due);
        assert!(copy.get("due_day").is_none() && copy.get("editor_times").is_none());
    }
    let stored = ws.command("get_task", json!({"id":task["id"]}))?;
    assert!(stored.get("due_day").is_none() && stored.get("editor_times").is_none());
    assert_eq!(stored["due"], due);
    assert_eq!(ws.sync_heads()?, heads);
    Ok(())
}

#[test]
fn resolve_half_hour_fold_and_reject_missing_local_times() -> Result<()> {
    let dir = TempDir::new()?;
    let mut ws = Workspace::open(dir.path())?;
    let heads = ws.sync_heads()?;
    let zone = "Australia/Lord_Howe";
    let mut input = json!({"timezone":zone,"local":"2026-04-05T01:45"});
    for (offset, utc) in [
        ("+11:00", "2026-04-04T14:45:00.000Z"),
        ("+10:30", "2026-04-04T15:15:00.000Z"),
    ] {
        let result = ws.command("resolve_editor_time", input.clone())?;
        assert_eq!(result["clock"]["ambiguous"], true);
        assert_eq!(result["clock"]["offset"], offset);
        assert_eq!(result["intent"], json!({"at":utc,"timezone":zone}));
        input["offset"] = json!("+10:30");
    }
    for (timezone, local) in [
        (zone, "2026-10-04T02:15"),
        ("Pacific/Apia", "2011-12-30T12:00"),
    ] {
        let error = ws
            .command(
                "resolve_editor_time",
                json!({"timezone":timezone,"local":local}),
            )
            .unwrap_err();
        assert_eq!(error.to_string(), "invalid_local_time");
    }
    assert_eq!(ws.sync_heads()?, heads);
    Ok(())
}

#[test]
fn bundled_clock_matches_updated_transitions_and_keeps_zone_names() -> Result<()> {
    let dir = TempDir::new()?;
    let mut ws = Workspace::open(dir.path())?;
    let before = ws.sync_heads()?;
    assert_eq!(jiff_tzdb::VERSION, "2026f");
    for (zone, instant, local, offset) in [
        (
            "Africa/Casablanca",
            "2026-09-20T00:59:00Z",
            "2026-09-20T01:59",
            "+01:00",
        ),
        (
            "Africa/Casablanca",
            "2026-09-20T01:00:00Z",
            "2026-09-20T01:00",
            "+00:00",
        ),
        (
            "Africa/El_Aaiun",
            "2026-11-30T23:30:00Z",
            "2026-11-30T23:30",
            "+00:00",
        ),
        (
            "America/Vancouver",
            "2026-12-13T07:30:00Z",
            "2026-12-13T00:30",
            "-07:00",
        ),
        ("Cuba", "2026-12-13T04:30:00Z", "2026-12-13T00:30", "-04:00"),
        (
            "Asia/Kathmandu",
            "2026-12-13T19:00:00Z",
            "2026-12-14T00:45",
            "+05:45",
        ),
    ] {
        let clock = ws.command("desktop_clock", json!({"timezone":zone, "at":instant}))?;
        assert_eq!(clock, json!({"day":&local[..10],"offset":offset}));
        let parsed = ws.command(
            "resolve_editor_time",
            json!({"timezone":zone,"local":local,"offset":offset}),
        )?;
        assert_eq!(parsed["intent"]["at"], instant.replace('Z', ".000Z"));
    }
    for invalid in ["Factory", "africa/casablanca", "Not/AZone"] {
        assert!(
            ws.command(
                "desktop_clock",
                json!({"timezone":invalid,"at":"2026-12-13T12:00:00Z"})
            )
            .is_err()
        );
    }
    assert_eq!(ws.sync_heads()?, before);
    Ok(())
}
