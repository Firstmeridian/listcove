use anyhow::{Context, Result, bail, ensure};
use chrono::{DateTime, Utc};
use listcove_core::Workspace;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{Read, Write},
    path::Path,
};

pub fn outside_workspace(file: &Path, workspace: &Path) -> Result<()> {
    let parent = file.parent().context("select a file")?.canonicalize()?;
    let root = workspace.canonicalize()?;
    ensure!(
        !parent.starts_with(&root) && !file.canonicalize().is_ok_and(|p| p.starts_with(&root)),
        "choose a file outside the active workspace"
    );
    Ok(())
}
const MAX_JSON: u64 = 128 * 1024 * 1024;

fn snapshot(data: &[u8]) -> Result<Value> {
    // A v1 file after 125 copies has one more enclosing object than the
    // default JSON depth limit permits. Read its tasks separately, retaining
    // the parser's normal recursion limit on both parts.
    #[derive(serde::Deserialize)]
    struct LegacySnapshot<'a> {
        #[serde(borrow)]
        tasks: &'a serde_json::value::RawValue,
        #[serde(flatten)]
        rest: serde_json::Map<String, Value>,
    }
    match serde_json::from_slice(data) {
        Ok(doc) => Ok(doc),
        Err(error) => {
            let Ok(mut old) = serde_json::from_slice::<LegacySnapshot>(data) else {
                return Err(error.into());
            };
            let tasks = serde_json::from_str(old.tasks.get())?;
            old.rest.insert("tasks".to_owned(), tasks);
            Ok(Value::Object(old.rest))
        }
    }
}

fn write(
    path: &Path,
    body: impl FnOnce(&mut std::io::BufWriter<&File>) -> Result<()>,
    before_replace: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let dir = path.parent().context("output directory")?;
    let temp = tempfile::NamedTempFile::new_in(dir)?;
    {
        let mut writer = std::io::BufWriter::new(temp.as_file());
        body(&mut writer)?;
        writer.flush()?;
    }
    ensure!(
        temp.as_file().metadata()?.len() <= MAX_JSON,
        "export exceeds the 128 MiB interchange limit"
    );
    temp.as_file().sync_all()?;
    before_replace()?;
    temp.persist(path)?;
    #[cfg(unix)]
    File::open(dir)?.sync_all()?;
    Ok(())
}

// This is a local precondition, never a portable filter field. Fixed ranges
// can also carry a historical query.today, so they must not depend on now.
struct ExportDay {
    timezone: String,
    day: String,
}

impl ExportDay {
    fn take(input: &mut Value) -> Result<Option<Self>> {
        let Some(mode) = input
            .as_object_mut()
            .context("invalid_object")?
            .remove("automatic_day")
        else {
            // Legacy direct callers supply only a resolved query.
            return Ok(None);
        };
        ensure!(input["scope"] == "filter", "invalid export scope");
        let query = &input["query"];
        if !mode.as_bool().context("export_scope_changed")? {
            ensure!(query["view"] != "today", "export_scope_changed");
            return Ok(None);
        }
        let day = query["today"].as_str().context("export_scope_changed")?;
        ensure!(
            query["view"] == "today"
                || (query["from"] == day && query["to"] == day && query["undated"] != true),
            "export_scope_changed"
        );
        Ok(Some(Self {
            timezone: query["timezone"]
                .as_str()
                .context("export_scope_changed")?
                .to_owned(),
            day: day.to_owned(),
        }))
    }

    fn check(&self, ws: &mut Workspace, now: DateTime<Utc>) -> Result<()> {
        let clock = ws.command("desktop_clock", json!({"timezone":self.timezone,"at":now}))?;
        ensure!(clock["day"] == self.day, "export_scope_changed");
        Ok(())
    }
}

pub fn preview_export(
    ws: &mut Workspace,
    mut input: Value,
    mut now: impl FnMut() -> DateTime<Utc>,
) -> Result<Value> {
    let day = ExportDay::take(&mut input)?;
    if let Some(day) = &day {
        day.check(ws, now())?;
    }
    let mut report = ws.command("preview_export", input)?;
    if let Some(day) = day {
        day.check(ws, now())?;
        report["host_day"] = day.day.into();
    }
    Ok(report)
}

pub fn dispatch(ws: &mut Workspace, root: &Path, op: &str, input: Value) -> Result<Value> {
    dispatch_with_clock(ws, root, op, input, Utc::now)
}

pub fn dispatch_with_clock(
    ws: &mut Workspace,
    root: &Path,
    op: &str,
    mut input: Value,
    mut now: impl FnMut() -> DateTime<Utc>,
) -> Result<Value> {
    let path = input
        .as_object_mut()
        .context("expected an object")?
        .remove("path")
        .context("select a file")?;
    let destination = Path::new(path.as_str().context("invalid path")?);
    outside_workspace(destination, root)?;
    match op {
        "file_export" => {
            let expected = input
                .as_object_mut()
                .unwrap()
                .remove("expected_revision")
                .context("preview the export first")?;
            ensure!(
                expected == ws.sync_heads()?,
                "workspace changed since preview"
            );
            let day = ExportDay::take(&mut input)?;
            if let Some(day) = &day {
                ensure!(
                    input["expected_host_day"] == day.day,
                    "export_scope_changed"
                );
                input.as_object_mut().unwrap().remove("expected_host_day");
                day.check(ws, now())?;
            }
            let doc = ws.command("export_json", input)?;
            write(
                destination,
                |w| Ok(serde_json::to_writer_pretty(w, &doc)?),
                || {
                    // Materialising attachments and flushing can cross midnight.
                    if let Some(day) = &day {
                        day.check(ws, now())?;
                    }
                    Ok(())
                },
            )?;
            Ok(json!({"tasks":doc["tasks"].as_array().map(Vec::len)}))
        }
        "file_attachment" => {
            let id = input["id"].as_str().context("task id required")?;
            let attachment = input["attachment_id"]
                .as_str()
                .context("attachment id required")?;
            let bytes =
                ws.reviewed_attachment_bytes(id, attachment, input.get("expected_target"))?;
            write(destination, |w| Ok(w.write_all(&bytes)?), || Ok(()))?;
            Ok(json!({"size":bytes.len()}))
        }
        "file_preview" | "file_import" => {
            let mut data = Vec::new();
            let source = File::open(destination)?;
            ensure!(source.metadata()?.is_file(), "select a regular JSON file");
            source.take(MAX_JSON + 1).read_to_end(&mut data)?;
            ensure!(data.len() <= MAX_JSON as usize, "JSON exceeds 128 MiB");
            let digest = format!("{:x}", Sha256::digest(&data));
            if op == "file_import" {
                ensure!(input["digest"] == digest, "file changed since preview");
            }
            let mut request = json!({});
            request["document"] = snapshot(&data)?;
            if op == "file_preview" {
                let mut info = ws.command("preview_import", request)?;
                info["digest"] = json!(digest);
                Ok(info)
            } else {
                request["job_id"] = input["job_id"].take();
                ws.import_from_file(request, &digest)
            }
        }
        _ => bail!("unknown file operation"),
    }
}
pub fn stats(ws: &mut Workspace, args: Value) -> Result<Value> {
    ensure!(
        args.get("limit").is_none() && args.get("offset").is_none(),
        "statistics require a full range"
    );
    let tasks = ws.scoped_tasks(&args)?;
    let mut by_tag = std::collections::BTreeMap::<&str, usize>::new();
    for tag in tasks
        .iter()
        .flat_map(|t| t["tag_ids"].as_array().into_iter().flatten())
        .filter_map(Value::as_str)
    {
        *by_tag.entry(tag).or_default() += 1;
    }
    let completed = tasks.iter().filter(|t| t["state"] == "completed").count();
    let ids: Vec<_> = tasks.iter().map(|t| &t["id"]).collect();
    let history:i64=ws.connection().query_row("SELECT count(*) FROM activity WHERE task_id IN (SELECT value FROM json_each(?))
        AND json_extract(body,'$.op')='set_task_completed' AND json_extract(body,'$.fields.decision.state')='completed'",
        [serde_json::to_string(&ids)?],|r|r.get(0))?;
    Ok(
        json!({"total":tasks.len(),"completed":completed,"open":tasks.len()-completed,
        "important":tasks.iter().filter(|t|t["priority"]=="important").count(),"completion_actions":history,
        "by_tag":by_tag.into_iter().map(|(id,count)|json!({"id":id,"count":count})).collect::<Vec<_>>(),
        "timezone":args["timezone"].as_str().unwrap_or("UTC")}),
    )
}
