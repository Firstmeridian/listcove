//! Shared predicates for desktop lists, the calendar, scoped exports and MCP.
use anyhow::{Context, Result, bail, ensure};
use chrono::{DateTime, NaiveDate, Utc};
use chrono_tz::Tz;
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashSet;

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Query {
    view: Option<String>,
    list_ids: Vec<String>,
    tag_ids: Vec<String>,
    tag_mode: Option<String>,
    state: Option<String>,
    text: String,
    dimension: Option<String>,
    from: Option<NaiveDate>,
    to: Option<NaiveDate>,
    undated: bool,
    today: Option<NaiveDate>,
    timezone: Option<String>,
    sort: Option<String>,
    offset: Option<usize>,
    limit: Option<usize>,
}

fn date(value: &Value) -> Option<NaiveDate> {
    value.as_str()?.parse().ok()
}

pub fn due_date(task: &Value, timezone: Tz) -> Option<NaiveDate> {
    date(&task["due"]["date"]).or_else(|| {
        let at = DateTime::parse_from_rfc3339(task["due"]["at"].as_str()?).ok()?;
        Some(at.with_timezone(&timezone).date_naive())
    })
}

pub fn search(tasks: &[Value], input: &Value) -> Result<Vec<Value>> {
    search_with(tasks, input, |task, _| task.clone())
}

pub(crate) fn matches_task(task: &Value, input: &Value) -> Result<bool> {
    Ok(!search_with(std::slice::from_ref(task), input, |_, _| Value::Null)?.is_empty())
}

// Only search results need this projection. Never put a query's local day
// into the shared task, export document, or MCP task schema.
pub(crate) fn search_for_display(tasks: &[Value], input: &Value) -> Result<Vec<Value>> {
    search_with(tasks, input, |task, day| {
        let mut row = task.clone();
        if task["due"]["at"].is_string() {
            row["due_day"] = serde_json::json!(day);
        }
        row
    })
}

fn search_with(
    tasks: &[Value],
    input: &Value,
    project: impl Fn(&Value, Option<NaiveDate>) -> Value,
) -> Result<Vec<Value>> {
    let q: Query = serde_json::from_value(input.clone()).context("invalid query")?;
    let zone: Tz = q
        .timezone
        .as_deref()
        .unwrap_or("UTC")
        .parse()
        .context("invalid timezone")?;
    let today = q
        .today
        .unwrap_or_else(|| Utc::now().with_timezone(&zone).date_naive());
    let view = q.view.as_deref().unwrap_or("all");
    ensure!(
        matches!(
            view,
            "all" | "important" | "today" | "planned" | "trash" | "unassigned"
        ),
        "invalid view"
    );
    let state = q.state.as_deref().unwrap_or("all");
    ensure!(
        matches!(state, "open" | "completed" | "all"),
        "invalid state"
    );
    let dimension = q.dimension.as_deref().unwrap_or("planned");
    ensure!(
        matches!(dimension, "planned" | "due"),
        "invalid date dimension"
    );
    ensure!(
        !matches!((q.from,q.to),(Some(f),Some(t)) if f>t),
        "inverted date interval"
    );
    let any = match q.tag_mode.as_deref().unwrap_or("any") {
        "any" => true,
        "all" => false,
        _ => bail!("invalid tag_mode"),
    };
    let sort = q.sort.as_deref().unwrap_or("created");
    ensure!(matches!(sort, "created" | "due" | "manual"), "invalid sort");
    let list_ids: HashSet<_> = q.list_ids.iter().map(String::as_str).collect();
    let tag_ids: HashSet<_> = q.tag_ids.iter().map(String::as_str).collect();
    let text = q.text.trim().to_lowercase();
    let mut matches = Vec::new();
    for task in tasks {
        let is_deleted = task["deleted"] == true;
        if is_deleted != (view == "trash") || (state != "all" && task["state"] != state) {
            continue;
        }
        if !list_ids.is_empty()
            && (task["unassigned"] == true
                || !list_ids.contains(task["list_id"].as_str().unwrap_or("")))
        {
            continue;
        }
        let planned = date(&task["planned_date"]);
        let due = due_date(task, zone);
        let active = task["state"] == "open";
        let view_matches = match view {
            "today" => active && (planned == Some(today) || due.is_some_and(|d| d <= today)),
            "planned" => active && (planned.is_some() || due.is_some()),
            "important" => active && task["priority"] == "important",
            "unassigned" => task["unassigned"] == true || task["list_id"] == "unassigned",
            _ => true,
        };
        if !view_matches {
            continue;
        }
        let day = if dimension == "due" { due } else { planned };
        if q.undated && day.is_some()
            || q.from.is_some_and(|f| day.is_none_or(|d| d < f))
            || q.to.is_some_and(|t| day.is_none_or(|d| d > t))
        {
            continue;
        }
        if !tag_ids.is_empty() {
            let membership = task["tag_ids"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str);
            let count = membership.filter(|id| tag_ids.contains(id)).count();
            if (any && count == 0) || (!any && count != tag_ids.len()) {
                continue;
            }
        }
        if !text.is_empty()
            && !["title", "notes"].iter().any(|k| {
                task[*k]
                    .as_str()
                    .unwrap_or("")
                    .to_lowercase()
                    .contains(&text)
            })
        {
            continue;
        }
        matches.push((task, due));
    }
    // Compute civil dates once per task. The caller overlays the shared manual order.
    matches.sort_by(|(a, ad), (b, bd)| {
        let order = if sort == "due" {
            (ad.is_none(), ad).cmp(&(bd.is_none(), bd))
        } else {
            std::cmp::Ordering::Equal
        };
        order
            .then_with(|| a["created_at"].as_str().cmp(&b["created_at"].as_str()))
            .then_with(|| a["id"].as_str().cmp(&b["id"].as_str()))
    });
    Ok(matches
        .into_iter()
        .map(|(t, day)| project(t, day))
        .collect())
}
