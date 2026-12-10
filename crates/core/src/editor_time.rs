//! Minute-resolution controls use the same zone rules as task queries.
//! These projections are local to the editor and never enter the document.
use crate::model::{keys, string};
use anyhow::{Context, Result, bail};
use chrono::{DateTime, LocalResult, NaiveDateTime, Offset, SecondsFormat, TimeZone, Utc};
use chrono_tz::Tz;
use serde_json::{Value, json};

const MINUTE: &str = "%Y-%m-%dT%H:%M";

fn clock(local: DateTime<Tz>, ambiguous: bool) -> Value {
    json!({
        "local": local.format(MINUTE).to_string(),
        "offset": local.offset().fix().to_string(),
        "ambiguous": ambiguous,
    })
}

pub(crate) fn project(task: &Value, timezone: &str) -> Result<Value> {
    let zone = timezone.parse::<Tz>().context("invalid timezone")?;
    let mut times = json!({"timezone": timezone});
    for field in ["due", "reminder"] {
        if let Some(at) = task[field]["at"].as_str() {
            let local = DateTime::parse_from_rfc3339(at)?.with_timezone(&zone);
            let ambiguous = matches!(
                zone.from_local_datetime(&local.naive_local()),
                LocalResult::Ambiguous(..)
            );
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
    let zone = timezone.parse::<Tz>().context("invalid timezone")?;
    let wall = NaiveDateTime::parse_from_str(string(input, "local")?, MINUTE)?;
    let candidates = zone.from_local_datetime(&wall);
    let local = match candidates {
        LocalResult::None => bail!("invalid_local_time"),
        LocalResult::Single(at) => at,
        LocalResult::Ambiguous(first, second) => {
            if input["offset"] == second.offset().fix().to_string() {
                second
            } else {
                first
            }
        }
    };
    Ok(json!({
        "clock": clock(local, matches!(candidates, LocalResult::Ambiguous(..))),
        "intent": {
            "at": local.with_timezone(&Utc).to_rfc3339_opts(SecondsFormat::Millis, true),
            "timezone": timezone,
        }
    }))
}
