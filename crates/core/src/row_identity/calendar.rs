//! The calendar shows a day, not the list row's full schedule. A month
//! read groups rows within each day so the displayed caption and the
//! subsequent command use exactly the same evidence, even after reload.
use super::suffix;
use crate::{
    Workspace,
    list_labels::key,
    model::{id, string},
    query,
};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub(super) fn check_day(filter: &Value, row: &Value) -> Result<()> {
    let day = string(row, "day")?;
    ensure!(
        if day == "undated" {
            filter["undated"] == true && filter.get("from").is_none() && filter.get("to").is_none()
        } else {
            filter["undated"] != true && filter["from"] == day && filter["to"] == day
        },
        "invalid_field: expected_query"
    );
    Ok(())
}

// Reuse a month result only for a single included day with every other
// condition unchanged. Undated rows already have an exact query match.
pub(super) fn includes(month: &Value, day: &Value) -> bool {
    let (Some(from), Some(to), Some(date)) = (
        month["from"].as_str(),
        month["to"].as_str(),
        day["from"].as_str(),
    ) else {
        return false;
    };
    let expected = day.as_object().unwrap();
    from <= date
        && date <= to
        && month.as_object().is_some_and(|fields| {
            fields.len() == expected.len()
                && fields.iter().all(|(key, value)| {
                    matches!(key.as_str(), "from" | "to") || expected.get(key) == Some(value)
                })
        })
}

pub(super) fn identify(
    db: &Workspace,
    filter: &Value,
    rows: &[query::Matched<'_>],
    lang: &str,
) -> Result<HashMap<String, Value>> {
    ensure!(
        matches!(lang, "en" | "zh-CN")
            && filter["view"] == "all"
            && matches!(filter["dimension"].as_str(), Some("planned" | "due"))
            && filter["timezone"].is_string()
            && filter.get("limit").is_none()
            && filter.get("offset").is_none(),
        "invalid calendar query"
    );
    let by_due = filter["dimension"] == "due";
    let mut topics = HashMap::<_, Vec<_>>::new();
    let mut identities = HashMap::with_capacity(rows.len());
    for (row, due_day, time) in rows {
        let id = id(row, "id")?;
        let day = if by_due {
            due_day.map(|date| date.to_string())
        } else {
            row["planned_date"].as_str().map(str::to_owned)
        }
        .unwrap_or_else(|| "undated".to_owned());
        let minute = if by_due {
            time.map(query::display_minute)
        } else {
            None
        };
        let mut title = key(string(row, "title")?);
        if let Some(at) = &minute {
            title.push_str(" · ");
            title.push_str(at);
        }
        identities.insert(
            id.to_owned(),
            json!({"calendar":lang,"day":day,"minute":minute,"hint":null}),
        );
        topics.entry((day, title)).or_default().push((id, *row));
    }

    // Reserve literal titles first. Only ambiguous topics need the full
    // list label. A literal such as "Visit · Inbox" must stay distinguishable.
    let mut used = HashSet::new();
    let mut extra = vec![];
    for ((day, title), peers) in topics {
        if peers.len() > 1 {
            let catalog = db.list_directory()?;
            let mut seen = HashSet::new();
            let mut repeated = HashSet::new();
            let mut suffixes = HashSet::new();
            let mut full = HashSet::new();
            let mut labels = vec![];
            for (id, task) in peers {
                let label = if task["unassigned"] == true {
                    if lang == "en" {
                        "Unassigned"
                    } else {
                        "未归属清单"
                    }
                } else {
                    catalog.list_label(string(task, "list_id")?, lang)?
                };
                if !seen.insert(label) {
                    repeated.insert(label);
                }
                if !suffixes.insert(suffix(id)) {
                    full.insert(suffix(id));
                }
                labels.push((id, label));
            }
            for (id, label) in labels {
                let mut hint = label.to_owned();
                if repeated.contains(label) {
                    hint.push_str(" · #");
                    hint.push_str(if full.contains(suffix(id)) {
                        id
                    } else {
                        suffix(id)
                    });
                }
                extra.push((id, day.clone(), title.clone(), hint));
            }
        }
        used.insert((day, title));
    }
    // A rebuilt one-day view may enumerate tasks in a different order.
    extra.sort_unstable_by_key(|(id, ..)| *id);
    for (id, day, title, mut hint) in extra {
        let caption = format!("{title} · {}", key(&hint));
        if !used.insert((day.clone(), caption)) {
            hint.push_str(" · ");
            hint.push_str(&id[..id.len().min(8)]);
            while !used.insert((day.clone(), format!("{title} · {}", key(&hint)))) {
                hint.push('·');
            }
        }
        identities.get_mut(id).unwrap()["hint"] = Value::String(hint);
    }
    Ok(identities)
}
