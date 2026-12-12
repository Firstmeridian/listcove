//! Minute-resolution controls use the same zone rules as task queries.
//! These projections are local to the editor and never enter the document.
use crate::model::{keys, string};
use crate::zone;
use anyhow::{Context, Result};
use chrono::{DateTime, FixedOffset, NaiveDateTime, SecondsFormat, TimeZone, Utc};
use serde_json::{Value, json};

const MINUTE: &str = "%Y-%m-%dT%H:%M";

// Resolve the desktop clock with the same rules as "today" and due dates.
// The supplied instant also lets a caller check a transition without
// changing the system clock.
pub(crate) fn desktop_clock(input: &Value) -> Result<Value> {
    keys(input, &["timezone", "at"])?;
    let zone = zone::load(string(input, "timezone")?)?;
    let at = DateTime::parse_from_rfc3339(string(input, "at")?)?;
    let local = zone::local(&zone, at)?;
    Ok(json!({"day":local.date_naive(),"offset":local.offset().to_string()}))
}

fn clock(local: DateTime<FixedOffset>, ambiguous: bool) -> Value {
    json!({
        "local": local.format(MINUTE).to_string(),
        "offset": local.offset().to_string(),
        "ambiguous": ambiguous,
    })
}

pub(crate) fn project(task: &Value, timezone: &str) -> Result<Value> {
    let zone = zone::load(timezone)?;
    let mut times = json!({"timezone": timezone});
    for field in ["due", "reminder"] {
        if let Some(at) = task[field]["at"].as_str() {
            let local = zone::local(&zone, DateTime::parse_from_rfc3339(at)?)?;
            let ambiguous = zone::candidates(&zone, local.naive_local())?.len() > 1;
            times[field] = clock(local, ambiguous);
        }
    }
    Ok(times)
}

// For a repeated hour retain the offset of the original instant when
// possible, otherwise use its first occurrence. Return the exact choice
// for both preview and submission without modifying the task.
pub(crate) fn resolve(input: &Value) -> Result<Value> {
    keys(input, &["timezone", "local", "offset"])?;
    let timezone = string(input, "timezone")?;
    let zone = zone::load(timezone)?;
    let wall = NaiveDateTime::parse_from_str(string(input, "local")?, MINUTE)?;
    let candidates = zone::candidates(&zone, wall)?;
    let offset = candidates
        .iter()
        .find(|o| input["offset"] == o.to_string())
        .or_else(|| candidates.first())
        .context("invalid_local_time")?;
    let local = offset
        .from_local_datetime(&wall)
        .single()
        .context("invalid_local_time")?;
    Ok(json!({
        "clock": clock(local, candidates.len() > 1),
        "intent": {
            "at": local.with_timezone(&Utc).to_rfc3339_opts(SecondsFormat::Millis, true),
            "timezone": timezone,
        }
    }))
}
