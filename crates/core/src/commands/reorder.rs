//! Check only what identified each endpoint. Date and time aren't part of
//! an otherwise recognizable title. For a tie, use the displayed short ID.
use crate::{list_labels::key, model::*, query, zone};
use anyhow::{Context, Result, ensure};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

type Object = Map<String, Value>;
type Group<'a> = Vec<(&'a str, Value)>;

pub(super) struct Schedules<'a> {
    expected: &'a Object,
    timezone: tz::TimeZone,
    // At most two titles. Keep just local dates and IDs of their namesakes,
    // never a second copy of the order or another task projection.
    groups: HashMap<String, Group<'a>>,
}

impl<'a> Schedules<'a> {
    pub(super) fn new(input: &'a Value, titles: Option<&Object>) -> Result<Self> {
        keys(input, &["items", "timezone"])?;
        let expected = input["items"]
            .as_object()
            .context("invalid_field: expected_schedules")?;
        let titles = titles.context("invalid_field: expected_titles")?;
        ensure!(
            expected.len() == 2
                && titles.len() == 2
                && titles.keys().all(|id| expected.contains_key(id)),
            "invalid_field: expected_schedules"
        );
        let mut groups = HashMap::new();
        for name in titles.values() {
            groups.insert(
                key(name.as_str().context("invalid_field: expected_titles")?),
                Vec::new(),
            );
        }
        Ok(Self {
            expected,
            timezone: zone::load(string(input, "timezone")?)?,
            groups,
        })
    }

    // Called from the existing all-members pass, after its list and title checks.
    pub(super) fn observe(&mut self, id: &'a str, task: &Value) -> Result<()> {
        if let Some(group) = self.groups.get_mut(&key(string(task, "title")?)) {
            let (day, time) = query::deadline(task, &self.timezone)?;
            group.push((
                id,
                json!({
                    "planned_date": task["planned_date"],
                    "due_day":day,
                    "due_minute":time.map(query::display_minute),
                }),
            ));
        }
        Ok(())
    }

    pub(super) fn check(&self) -> Result<()> {
        // Both endpoint IDs have already been found in the submitted order.
        // Scan only their own topic, at most twice even if every title ties.
        for group in self.groups.values() {
            for (id, schedule) in group {
                if let Some(expected) = self.expected.get(*id) {
                    ensure!(matches_row(group, id, schedule, expected), "stale_version");
                }
            }
        }
        Ok(())
    }
}

fn suffix(id: &str) -> &str {
    // Valid task IDs are ASCII.
    &id[id.len().saturating_sub(8)..]
}

fn matches_row(group: &Group<'_>, id: &str, schedule: &Value, expected: &Value) -> bool {
    if group.len() == 1 {
        return expected.is_null();
    }
    let mut tied = false;
    for (other, when) in group {
        if *other != id && when == schedule {
            if suffix(other) == suffix(id) {
                return expected == &json!({"code":format!("#{id}")});
            }
            tied = true;
        }
    }
    if tied {
        return expected == &json!({"code":format!("#{}",suffix(id))});
    }
    expected == schedule
}
