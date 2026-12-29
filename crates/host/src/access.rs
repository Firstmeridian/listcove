use crate::schema::{READ, TOOLS, WRITE};
use anyhow::{Context, Result, bail, ensure};
use listcove_core::Workspace;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use uuid::Uuid;

pub fn init(db: &Connection) -> Result<()> {
    // Replacements can be retried after restart. Keep one local revision
    // per edited client, without changing the existing client row format.
    db.execute_batch("CREATE TABLE IF NOT EXISTS mcp_client(
        id TEXT PRIMARY KEY,workspace TEXT NOT NULL,name TEXT NOT NULL,token_hash TEXT NOT NULL UNIQUE,
        tools TEXT NOT NULL,lists TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS mcp_grant_revision(
        client TEXT PRIMARY KEY, revision INTEGER NOT NULL) WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS advance_grant_revision AFTER UPDATE OF tools,lists ON mcp_client
        BEGIN
            INSERT INTO mcp_grant_revision(client,revision) VALUES(NEW.id,1)
            ON CONFLICT(client) DO UPDATE SET revision=revision+1;
        END;
        CREATE TRIGGER IF NOT EXISTS forget_grant_revision AFTER DELETE ON mcp_client
        BEGIN
            DELETE FROM mcp_grant_revision WHERE client=OLD.id;
        END;
        CREATE TABLE IF NOT EXISTS mcp_issuance(
        workspace TEXT NOT NULL,request TEXT NOT NULL,digest TEXT NOT NULL,client TEXT NOT NULL,
        PRIMARY KEY(workspace,request)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS mcp_log(seq INTEGER PRIMARY KEY,workspace TEXT NOT NULL,at TEXT NOT NULL,
        client TEXT NOT NULL,tool TEXT NOT NULL,result TEXT NOT NULL,objects TEXT NOT NULL);")?;
    Ok(())
}
#[derive(Serialize, Deserialize)]
struct Client {
    id: String,
    name: String,
    tools: Vec<String>,
    list_ids: Option<Vec<String>>,
}
#[derive(Serialize)]
struct Grant {
    #[serde(flatten)]
    client: Client,
    revision: i64,
}
fn expected_revision(input: &Value) -> Result<i64> {
    // A pending pre-upgrade request can only target an unedited grant.
    input.get("revision").map_or(Ok(0), |v| {
        v.as_i64()
            .filter(|n| *n >= 0)
            .context("invalid grant revision")
    })
}
impl Client {
    fn grants(&self, tool: &str) -> bool {
        READ.contains(&tool) || self.tools.iter().any(|t| t == tool)
    }
    fn list(&self, id: &str) -> bool {
        self.list_ids
            .as_ref()
            .is_none_or(|ids| ids.iter().any(|s| s == id))
    }
}
fn decode(row: &rusqlite::Row) -> rusqlite::Result<Client> {
    let tools: String = row.get(2)?;
    let lists: String = row.get(3)?;
    let invalid =
        |e| rusqlite::Error::FromSqlConversionFailure(2, rusqlite::types::Type::Text, Box::new(e));
    Ok(Client {
        id: row.get(0)?,
        name: row.get(1)?,
        tools: serde_json::from_str(&tools).map_err(invalid)?,
        list_ids: serde_json::from_str(&lists).map_err(invalid)?,
    })
}
fn hash(token: &str) -> String {
    format!("{:x}", Sha256::digest(token.as_bytes()))
}

// A credential can only be returned at issuance. Keep a non-secret, local
// receipt for the workspace lifetime, even when that client is later revoked.
fn issue(ws: &Workspace, wid: &str, args: &Value, executable: &std::path::Path) -> Result<Value> {
    let name = args["name"].as_str().unwrap_or("").trim();
    ensure!(!name.is_empty() && name.len() <= 256, "invalid client name");
    let workspace = ws
        .directory()
        .to_str()
        .context("workspace path is not UTF-8")?;
    let executable = executable
        .to_str()
        .context("executable path is not UTF-8")?;
    let tx = ws.connection().unchecked_transaction()?;
    let id = Uuid::new_v4().to_string();
    // Older local callers create a new client per call. The desktop always
    // supplies both the workspace and a random key, including replacements.
    if let Some(key) = args.get("request_id") {
        let key = key.as_str().context("invalid request ID")?;
        ensure!(
            args["expected_workspace_id"] == wid && Uuid::try_parse(key).is_ok(),
            "invalid issuance request"
        );
        let digest = hash(&args.to_string());
        let receipt = tx
            .query_row(
                "SELECT digest,client FROM mcp_issuance WHERE workspace=? AND request=?",
                [wid, key],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?;
        if let Some((prior, client)) = receipt {
            ensure!(prior == digest, "idempotency_key_reused");
            return Ok(json!({"id":client,"processed":true}));
        }
        if let Some(target) = args.get("replace") {
            // Replacing is only safe for this exact, still-default read-only
            // grant. A narrowed grant must never silently grow to all lists.
            let removed = tx.execute(
                "DELETE FROM mcp_client WHERE workspace=?1 AND name=?2 AND id=?3
                 AND tools='[]' AND lists='null'
                 AND COALESCE((SELECT revision FROM mcp_grant_revision WHERE client=?3),0)=?5
                 AND EXISTS
                 (SELECT 1 FROM mcp_issuance WHERE workspace=?1 AND client=?3 AND request=?4)",
                params![
                    wid,
                    name,
                    target["id"].as_str(),
                    target["request_id"].as_str(),
                    expected_revision(target)?
                ],
            )?;
            ensure!(removed == 1, "stale_issuance");
        }
        tx.execute(
            "INSERT INTO mcp_issuance(workspace,request,digest,client) VALUES(?,?,?,?)",
            params![wid, key, digest, id],
        )?;
    } else {
        ensure!(args.get("replace").is_none(), "missing request ID");
    }
    let token = format!("lc_{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    tx.execute(
        "INSERT INTO mcp_client VALUES(?,?,?,?,?,?)",
        params![id, wid, name, hash(&token), "[]", "null"],
    )?;
    tx.commit()?;
    Ok(json!({"id":id,"token":token,"executable":executable,"workspace":workspace}))
}

pub fn settings(ws: &mut Workspace, op: &str, mut args: Value) -> Result<Value> {
    crate::check_writer(ws.writer_id(), &args)?;
    // Keep the on-disk issuance digest compatible with outstanding requests.
    if let Some(fields) = args.as_object_mut() {
        fields.remove("expected_writer_id");
    }
    let wid = ws.workspace_id()?;
    if let Some(expected) = args.get("expected_workspace_id") {
        ensure!(expected == &wid, "workspace_changed");
    }
    let db = ws.connection();
    let path = std::env::current_exe()?;
    match op {
        "ai_state" => {
            let clients = db
                .prepare(
                    "SELECT id,name,tools,lists,COALESCE(revision,0) FROM mcp_client
                     LEFT JOIN mcp_grant_revision ON client=id WHERE workspace=? ORDER BY name,id",
                )?
                .query_map([&wid], |r| {
                    Ok(Grant {
                        client: decode(r)?,
                        revision: r.get(4)?,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let calls=db.prepare("SELECT at,client,tool,result,objects FROM mcp_log WHERE workspace=? ORDER BY seq DESC LIMIT 100")?.query_map([wid],|r| {
                let raw:String=r.get(4)?;
                Ok(json!({"at":r.get::<_,String>(0)?,"client":r.get::<_,String>(1)?,"tool":r.get::<_,String>(2)?,
                    "result":r.get::<_,String>(3)?,"object_ids":serde_json::from_str::<Value>(&raw).unwrap_or(Value::Null)}))
            })?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(
                json!({"clients":clients,"calls":calls,"tools":TOOLS.keys().collect::<Vec<_>>(),"executable":path}),
            )
        }
        "ai_create" => issue(ws, &wid, &args, &path),
        "ai_grant" => {
            let id = args["id"].as_str().context("missing client")?;
            let tools: Vec<String> = serde_json::from_value(args["tools"].clone())?;
            let lists: Option<Vec<String>> = serde_json::from_value(
                args.get("list_ids").context("missing list scope")?.clone(),
            )?;
            ensure!(
                tools
                    .iter()
                    .all(|s| WRITE.contains(&s.as_str()) || READ.contains(&s.as_str())),
                "unknown tool"
            );
            if let Some(ids) = &lists {
                ensure!(
                    !tools
                        .iter()
                        .any(|s| matches!(s.as_str(), "create_list" | "create_tag")),
                    "category creation requires workspace scope"
                );
                if let Some(evidence) = args.get("expected_lists") {
                    ws.check_list_labels(op, &args, evidence)
                        .context("stale_scope")?;
                }
                if let Some(expected) = args.get("expected_paths") {
                    // Validate the displayed destinations in grant order. A task
                    // edit elsewhere must not invalidate an unrelated grant.
                    let mut statement = db.prepare_cached(
                        "SELECT json_extract(l.body, '$.version'), json_extract(g.body, '$.version')
                        FROM json_each(?1) selected
                        JOIN object l ON l.kind='list' AND l.id=selected.value
                        LEFT JOIN object g ON g.kind='group' AND g.id=json_extract(l.body,'$.group_id')
                          AND json_extract(g.body,'$.deleted')=0
                        WHERE json_extract(l.body,'$.deleted')=0 ORDER BY selected.key"
                    )?;
                    let paths = statement
                        .query_map([serde_json::to_string(ids)?], |r| {
                            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
                        })?
                        .collect::<rusqlite::Result<Vec<_>>>()?;
                    ensure!(
                        paths.len() == ids.len() && expected == &json!(paths),
                        "stale_scope"
                    );
                } else {
                    ensure!(
                        active_lists(db, ids)?.len() == ids.len(),
                        "list unavailable"
                    );
                }
            }
            // A stale editor must not expand a grant a different view has
            // already narrowed, even when its values were changed back.
            let expected = args.get("expected");
            let previous = |key: &str| {
                expected
                    .map(|v| v.get(key).map(Value::to_string).context("invalid grant"))
                    .transpose()
            };
            let updated = db.execute(
                "UPDATE mcp_client SET tools=?1,lists=?2 WHERE workspace=?3 AND id=?4
                 AND (?5 IS NULL OR (tools=?5 AND lists=?6 AND
                      COALESCE((SELECT revision FROM mcp_grant_revision WHERE client=?4),0)=?7))",
                params![
                    json!(tools).to_string(),
                    json!(lists).to_string(),
                    wid,
                    id,
                    previous("tools")?,
                    previous("list_ids")?,
                    expected.map(expected_revision).transpose()?
                ],
            )?;
            if expected.is_some() && updated == 0 {
                bail!("stale_permissions");
            }
            ensure!(updated == 1, "client unavailable");
            Ok(json!({}))
        }
        "ai_revoke" => {
            ensure!(
                db.execute(
                    "DELETE FROM mcp_client WHERE workspace=? AND id=?",
                    params![wid, args["id"].as_str()]
                )? == 1,
                "client unavailable"
            );
            Ok(json!({}))
        }
        _ => bail!("unknown settings command"),
    }
}
fn active_lists(db: &Connection, ids: &[String]) -> Result<Vec<String>> {
    let mut stmt = db.prepare_cached(
        "SELECT l.id FROM json_each(?1) granted
         JOIN object l ON l.kind='list' AND l.id=granted.value
         WHERE json_extract(l.body,'$.deleted')=0",
    )?;
    let rows = stmt.query_map([serde_json::to_string(ids)?], |row| row.get(0))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}
fn check_task(ws: &Workspace, client: &Client, id: &str) -> Result<()> {
    let list_id: Option<String> = ws
        .connection()
        .query_row(
            "SELECT json_extract(body,'$.list_id') FROM object WHERE kind='task' AND id=?",
            [id],
            |row| row.get(0),
        )
        .optional()?;
    ensure!(
        list_id.as_deref().is_some_and(|list| client.list(list)),
        "object_unavailable"
    );
    Ok(())
}
fn scoped_tags(db: &Connection, lists: &[String]) -> Result<HashSet<String>> {
    let mut stmt = db.prepare(
        "SELECT DISTINCT tags.value FROM object o, json_each(o.body,'$.tag_ids') tags
        WHERE o.kind='task' AND json_extract(o.body,'$.deleted')=0
        AND json_extract(o.body,'$.list_id') IN (SELECT value FROM json_each(?))",
    )?;
    let rows = stmt.query_map([serde_json::to_string(lists)?], |r| r.get::<_, String>(0))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn check_new_tag_references(ws: &Workspace, client: &Client, args: &Value) -> Result<()> {
    let Some(lists) = &client.list_ids else {
        return Ok(());
    };
    let batch = args["tasks"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
        .map(|(index, task)| (Some(index), &task["tag_ids"]));
    let update = ["add_tags", "remove_tags"]
        .into_iter()
        .map(|field| (None, &args[field]));
    let mut groups = batch
        .chain(update)
        .filter_map(|(index, value)| Some((index, value.as_array()?)))
        .filter(|(_, ids)| !ids.is_empty())
        .peekable();
    if groups.peek().is_none() {
        return Ok(());
    }
    let allowed = scoped_tags(ws.connection(), lists)?;
    for (index, ids) in groups {
        if ids
            .iter()
            .any(|tag| !allowed.contains(tag.as_str().unwrap()))
        {
            if let Some(i) = index {
                bail!("object_unavailable /tasks/{i}/tag_ids");
            }
            bail!("object_unavailable");
        }
    }
    Ok(())
}
fn task_info(task: &mut Value, detail: bool) -> Value {
    let mut out = json!({});
    for field in [
        "id",
        "title",
        "list_id",
        "tag_ids",
        "state",
        "priority",
        "due",
        "planned_date",
        "version",
    ] {
        out[field] = task[field].take();
    }
    if detail {
        for field in [
            "notes",
            "reminder",
            "deleted",
            "created_at",
            "updated_at",
            "completed_at",
            "steps",
        ] {
            out[field] = task[field].take();
        }
    }
    out
}
fn pagination(args: &Value) -> (usize, usize) {
    // Schema validation accepts integral decimals and bounds both fields well
    // below the exact-integer range of f64 and the range of a 32-bit usize.
    let read = |key: &str, default| {
        args.get(key).map_or(default, |value| {
            value.as_f64().expect("validated pagination number") as usize
        })
    };
    (read("offset", 0), read("limit", 50))
}
fn invoke(ws: &mut Workspace, client: &Client, tool: &str, mut args: Value) -> Result<Value> {
    ensure!(client.grants(tool), "permission_denied");
    let def = TOOLS.get(tool).context("unknown_tool")?;
    if let Err(e) = def.validator.validate(&args) {
        bail!("invalid_input {}", e.instance_path);
    }
    let db = ws.connection();
    match tool {
        "list_lists" | "list_tags" => {
            let kind = if tool == "list_tags" { "tag" } else { "list" };
            let mut items = Vec::new();
            let tags = if kind == "tag" {
                client
                    .list_ids
                    .as_deref()
                    .map(|lists| scoped_tags(db, lists))
                    .transpose()?
            } else {
                None
            };
            let mut query=db.prepare("SELECT id,body FROM object WHERE kind=? AND json_extract(body,'$.deleted') IS NOT 1 ORDER BY id")?;
            let mut rows = query.query([kind])?;
            while let Some(row) = rows.next()? {
                let id: String = row.get(0)?;
                if (kind == "list" && client.list(&id))
                    || (kind == "tag" && tags.as_ref().is_none_or(|set| set.contains(&id)))
                {
                    let data: Value = serde_json::from_str(&row.get::<_, String>(1)?)?;
                    items.push(json!({"id":id,"name":data["name"]}));
                }
            }
            let (offset, limit) = pagination(&args);
            let total = items.len();
            let page: Vec<_> = items.into_iter().skip(offset).take(limit).collect();
            let key = if kind == "tag" { "tags" } else { "lists" };
            return Ok(json!({(key):page,"total":total}));
        }
        "search_tasks" => {
            if let Some(allowed) = &client.list_ids {
                let requested = args["list_ids"].as_array().filter(|a| !a.is_empty());
                let ids = allowed
                    .iter()
                    .filter(|id| requested.is_none_or(|r| r.iter().any(|x| x == id.as_str())))
                    .collect::<Vec<_>>();
                if ids.is_empty() {
                    return Ok(json!({"tasks":[],"total":0}));
                }
                args["list_ids"] = json!(ids);
            }
            let (offset, limit) = pagination(&args);
            args["offset"] = json!(offset);
            args["limit"] = json!(limit);
            let mut output = ws.command("search_tasks", args)?;
            if let Some(tasks) = output["tasks"].as_array_mut() {
                for t in tasks {
                    *t = task_info(t, false);
                }
            }
            return Ok(output);
        }
        "get_task" => {
            check_task(ws, client, args["id"].as_str().unwrap())?;
            return Ok(task_info(&mut ws.command("get_task", args)?, true));
        }
        "create_tasks" => {
            for (i, task) in args["tasks"].as_array().unwrap().iter().enumerate() {
                ensure!(
                    client.list(task["list_id"].as_str().unwrap()),
                    "object_unavailable /tasks/{i}/list_id"
                );
            }
        }
        "update_task" | "set_task_completed" => {
            check_task(ws, client, args["id"].as_str().unwrap())?;
            if let Some(dest) = args["list_id"].as_str() {
                ensure!(client.list(dest), "object_unavailable");
            }
        }
        "create_tag" | "create_list" => ensure!(client.list_ids.is_none(), "permission_denied"),
        _ => bail!("unknown_tool"),
    }
    let key = args
        .as_object_mut()
        .unwrap()
        .remove("idempotency_key")
        .unwrap();
    let result = ws.command_idempotent_checked(
        tool,
        args,
        &client.id,
        key.as_str().unwrap(),
        |ws, input| check_new_tag_references(ws, client, input),
    )?;
    let ids = if tool == "create_tasks" {
        result["tasks"]
            .as_array()
            .context("invalid_result")?
            .iter()
            .map(|t| t["id"].clone())
            .collect()
    } else {
        vec![result["id"].clone()]
    };
    if !matches!(tool, "create_tag" | "create_list") {
        for id in &ids {
            check_task(ws, client, id.as_str().context("invalid_result")?)?;
        }
    }
    Ok(json!({"object_ids":ids,"saved":"local"}))
}
pub fn mcp(ws: &mut Workspace, token: &str, method: &str, params: &Value) -> Result<Value> {
    let wid = ws.workspace_id()?;
    let mut client = ws
        .connection()
        .query_row(
            "SELECT id,name,tools,lists FROM mcp_client WHERE workspace=? AND token_hash=?",
            params![wid, hash(token)],
            decode,
        )
        .optional()?
        .context("credential_denied")?;
    if method == "tools/list" {
        return Ok(
            json!({"tools":TOOLS.iter().filter(|(k,_)|client.grants(k)).map(|(_,t)|&t.descriptor).collect::<Vec<_>>() }),
        );
    }
    ensure!(method == "tools/call", "method_not_found");
    // Deleting a list leaves its ID on unassigned tasks. Resolve the grant
    // once per call, including retries, against the current local projection.
    // An empty intersection grants no lists, unlike unrestricted None.
    if let Some(ids) = &mut client.list_ids {
        *ids = active_lists(ws.connection(), ids)?;
    }
    let tool = params["name"].as_str().unwrap_or("");
    let result = invoke(
        ws,
        &client,
        tool,
        params.get("arguments").cloned().unwrap_or(json!({})),
    );
    let error = result.as_ref().err().map(public_error);
    let ids = match &result {
        Ok(v) if v.get("object_ids").is_some() => v["object_ids"].clone(),
        Ok(v) if v.get("id").is_some() => json!([v["id"]]),
        Ok(v) => json!(
            ["tasks", "lists", "tags"]
                .iter()
                .filter_map(|k| v[*k].as_array())
                .flatten()
                .map(|e| &e["id"])
                .collect::<Vec<_>>()
        ),
        Err(_) => json!([]),
    };
    let status = error
        .as_ref()
        .and_then(|e| e["code"].as_str())
        .unwrap_or("ok");
    ws.connection().execute(
        "INSERT INTO mcp_log(workspace,at,client,tool,result,objects) VALUES(?,?,?,?,?,?)",
        params![
            wid,
            chrono::Utc::now().to_rfc3339(),
            client.id,
            if TOOLS.contains_key(tool) {
                tool
            } else {
                "unknown"
            },
            status,
            ids.to_string()
        ],
    )?;
    match result {
        Ok(r) => {
            let mut reply =
                json!({"content":[{"type":"text","text":r.to_string()}],"isError":false});
            reply["structuredContent"] = r;
            Ok(reply)
        }
        Err(_) => Ok(
            json!({"content":[{"type":"text","text":error.unwrap().to_string()}],"isError":true}),
        ),
    }
}

fn public_error(err: &anyhow::Error) -> Value {
    let mut detail = json!({"code":"command_rejected"});
    for cause in err.chain() {
        let raw = cause.to_string();
        if let Some(index) = raw
            .strip_prefix("item ")
            .and_then(|s| s.parse::<usize>().ok())
        {
            detail["item_index"] = json!(index);
        }
        if let Some(field) = raw.strip_prefix("invalid_field: ") {
            if field
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_')
            {
                detail["field"] = json!(field);
            }
            detail["code"] = json!("invalid_input");
        } else if raw.starts_with("invalid_input") || raw.starts_with("object_unavailable") {
            let (code, field) = raw.split_once(' ').unwrap_or((&raw, ""));
            detail["code"] = json!(code);
            if !field.is_empty() {
                detail["field"] = json!(field);
            }
        } else if raw.contains("permission_denied") {
            detail["code"] = json!("permission_denied");
        } else if raw.contains("idempotency_key_reused") {
            detail["code"] = json!("idempotency_conflict");
        } else if raw.contains("version") {
            detail["code"] = json!("version_conflict");
        }
    }
    detail
}
