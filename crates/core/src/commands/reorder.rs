//! Check only what identified each endpoint. Date and time aren't part of
//! an otherwise recognizable title. For a tie, use the displayed short ID.
use crate::{
    list_labels::key,
    model::*,
    query,
    row_identity::{Group, identify, schedule},
    zone,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Map, Value};
use std::collections::HashMap;

type Object = Map<String, Value>;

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
            group.push((id, schedule(task, day, time)));
        }
        Ok(())
    }

    pub(super) fn check(self) -> Result<()> {
        // Both endpoint IDs have already been found in the submitted order.
        for group in self.groups.into_values() {
            identify(group, |id, actual| {
                if let Some(expected) = self.expected.get(id) {
                    ensure!(&actual == expected, "stale_version");
                }
                Ok(())
            })?;
        }
        Ok(())
    }
}
