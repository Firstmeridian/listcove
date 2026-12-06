//! Test-only stdio transport for browser integration tests. Never bundled.
use anyhow::{Context, Result};
use listcove_core::Workspace;
use listcove_host::{access, local_command, reminders};
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Write},
    path::PathBuf,
};
fn main() -> Result<()> {
    let root = PathBuf::from(
        std::env::args_os()
            .nth(1)
            .context("isolated test workspace path required")?,
    );
    let mut ws = Workspace::open(&root)?;
    access::init(ws.connection())?;
    reminders::init(ws.connection())?;
    let mut stdout = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let request: Value = serde_json::from_str(&line?)?;
        let op = request["op"].as_str().context("missing op")?;
        let input = request["input"].clone();
        let result = match op {
            "reminder_state" => {
                reminders::state(ws.connection(), &ws.workspace_id()?, "unavailable")
            }
            "test_enable_local_reminders" => {
                let enabled = match input.get("enabled") {
                    Some(value) => value.as_bool().context("enabled must be a boolean")?,
                    None => true,
                };
                reminders::set(ws.connection(), &ws.workspace_id()?, enabled).map(|_| json!({}))
            }
            "test_delivery_receipt" => {
                let count: i64 = ws.connection().query_row(
                    "SELECT count(*) FROM reminder_sent WHERE workspace=? AND task=?",
                    [
                        ws.workspace_id()?,
                        input["id"].as_str().context("missing task ID")?.to_owned(),
                    ],
                    |r| r.get(0),
                )?;
                Ok(json!({"issued":count}))
            }
            _ if op.starts_with("ai_") => access::settings(&mut ws, op, input),
            _ => local_command(&mut ws, &root, op, input),
        };
        let reply = match result {
            Ok(v) => json!({"ok":v}),
            Err(e) => json!({"error":format!("{e:#}")}),
        };
        writeln!(stdout, "{reply}")?;
        stdout.flush()?;
    }
    Ok(())
}
