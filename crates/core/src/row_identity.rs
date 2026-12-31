//! The row the user saw is a property of its full query, including peers.
//! Neither the proof nor this one-view index is part of the shared document.
use crate::{
    Workspace,
    list_labels::key,
    model::{id, string},
    query,
};
use anyhow::{Context, Result, ensure};
use chrono::{NaiveDate, NaiveTime};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub(crate) type Group<'a> = Vec<(&'a str, Value)>;

pub(crate) fn schedule(task: &Value, day: Option<NaiveDate>, time: Option<NaiveTime>) -> Value {
    json!({
        "planned_date": task["planned_date"],
        "due_day": day,
        "due_minute": time.map(query::display_minute),
    })
}

fn suffix(id: &str) -> &str {
    // Valid task IDs are ASCII.
    &id[id.len().saturating_sub(8)..]
}

// A single pass per topic for a full view, or just the two reviewed topics
// when reordering. Only equal displayed schedules compete for short IDs.
pub(crate) fn identify(
    group: Group<'_>,
    mut visit: impl FnMut(&str, Value) -> Result<()>,
) -> Result<()> {
    if let [(id, _)] = group.as_slice() {
        return visit(id, Value::Null);
    }
    let mut dates = HashMap::<Value, Vec<&str>>::new();
    for (id, date) in group {
        dates.entry(date).or_default().push(id);
    }
    for (date, peers) in dates {
        if let [id] = peers.as_slice() {
            visit(id, date)?;
        } else {
            let mut seen = HashSet::new();
            let repeated: HashSet<_> = peers
                .iter()
                .map(|id| suffix(id))
                .filter(|s| !seen.insert(*s))
                .collect();
            for id in peers {
                let short = suffix(id);
                let code = if repeated.contains(short) { id } else { short };
                visit(id, json!({"code":format!("#{code}")}))?;
            }
        }
    }
    Ok(())
}

pub(super) struct Index {
    revision: String,
    filter: Value,
    rows: HashMap<String, Value>,
}

impl Index {
    fn build(revision: String, filter: &Value, rows: &[query::Matched<'_>]) -> Result<Self> {
        #[cfg(test)]
        {
            tests::BUILDS.set(tests::BUILDS.get() + 1);
            tests::ROWS.set(tests::ROWS.get() + rows.len());
        }
        let mut groups = HashMap::<_, Vec<_>>::new();
        for entry @ (row, _, _) in rows {
            let list = if row["unassigned"] == true {
                None
            } else {
                Some(string(row, "list_id")?)
            };
            groups
                .entry((list, key(string(row, "title")?)))
                .or_default()
                .push(entry);
        }
        let mut identities = HashMap::with_capacity(rows.len());
        for topic in groups.into_values() {
            if let [(row, _, _)] = topic.as_slice() {
                identities.insert(id(row, "id")?.to_owned(), Value::Null);
                continue;
            }
            let mut group = Group::with_capacity(topic.len());
            for (row, day, time) in topic {
                group.push((id(row, "id")?, schedule(row, *day, *time)));
            }
            identify(group, |id, identity| {
                identities.insert(id.to_owned(), identity);
                Ok(())
            })?;
        }
        Ok(Self {
            revision,
            filter: filter.clone(),
            rows: identities,
        })
    }

    fn matches(&self, revision: &str, filter: &Value) -> bool {
        self.revision == revision && self.filter == *filter
    }

    fn check(&self, target: &str, expected: &Value) -> Result<()> {
        #[cfg(test)]
        tests::CHECKS.set(tests::CHECKS.get() + 1);
        let actual = self.rows.get(target).context("task_left_query")?;
        ensure!(actual == expected, "stale_version");
        Ok(())
    }
}

fn reusable(filter: &Value) -> bool {
    // A relative day without an explicit civil date can advance without a write.
    filter["view"] != "today" || !filter["today"].is_null()
}

impl Workspace {
    pub(super) fn remember_rows(
        &self,
        filter: &Value,
        rows: &[query::Matched<'_>],
        revision: &str,
    ) -> Result<()> {
        if reusable(filter)
            && !self
                .row_index
                .borrow()
                .as_ref()
                .is_some_and(|i| i.matches(revision, filter))
        {
            self.row_index
                .replace(Some(Index::build(revision.to_owned(), filter, rows)?));
        }
        Ok(())
    }

    /// Called under the desktop writer lock, alongside the ordinary query,
    /// list and task-version checks. A newer revision requires
    /// fresh facts, but does not itself invalidate the user's decision.
    pub fn check_row_identity(&self, input: &Value, expected: &Value) -> Result<()> {
        let target = id(input, "id")?;
        let filter = &input["expected_query"];
        ensure!(filter.is_object(), "invalid_field: expected_query");
        let revision = self.sync_heads()?;
        if let Some(index) = self.row_index.borrow().as_ref()
            && index.matches(&revision, filter)
        {
            return index.check(target, expected);
        }
        #[cfg(test)]
        tests::RELOADS.set(tests::RELOADS.get() + 1);
        let tasks = self.tasks_with(&self.rows("list")?, &self.rows("tag")?)?;
        let matches = query::matching(&tasks, filter)?;
        let index = Index::build(revision, filter, &matches.rows)?;
        let result = index.check(target, expected);
        if reusable(filter) {
            self.row_index.replace(Some(index));
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use tempfile::tempdir;

    thread_local! {
        pub(super) static BUILDS: Cell<usize> = const { Cell::new(0) };
        pub(super) static ROWS: Cell<usize> = const { Cell::new(0) };
        pub(super) static RELOADS: Cell<usize> = const { Cell::new(0) };
        pub(super) static CHECKS: Cell<usize> = const { Cell::new(0) };
    }

    #[test]
    fn repeated_suffixes_expand_only_among_equal_dates() -> Result<()> {
        let date = json!({"planned_date":"2027-01-01","due_day":null,"due_minute":null});
        let mut identities = json!({});
        identify(
            vec![
                ("a-12345678", date.clone()),
                ("b-12345678", date.clone()),
                ("b-87654321", date.clone()),
                (
                    "c-87654321",
                    json!({"planned_date":"2027-01-02","due_day":null,"due_minute":null}),
                ),
            ],
            |id, identity| {
                identities[id] = identity;
                Ok(())
            },
        )?;
        assert_eq!(
            identities,
            json!({
                "a-12345678":{"code":"#a-12345678"}, "b-12345678":{"code":"#b-12345678"},
                "b-87654321":{"code":"#87654321"},
                "c-87654321":{"planned_date":"2027-01-02","due_day":null,"due_minute":null}
            })
        );
        Ok(())
    }

    #[test]
    fn one_index_per_view_and_revision_including_rollbacks() -> Result<()> {
        for count in [10, 100, 500] {
            let root = tempdir()?;
            let mut db = Workspace::open(root.path())?;
            let tasks = (0..count)
                .map(|n| json!({"title":format!("Item {n}")}))
                .collect::<Vec<_>>();
            for chunk in tasks.chunks(50) {
                db.command("create_tasks", json!({"tasks":chunk}))?;
            }
            for counter in [&BUILDS, &ROWS, &RELOADS, &CHECKS] {
                counter.set(0)
            }
            let filter = json!({"view":"all","timezone":"UTC"});
            let mut search = filter.clone();
            search["expected_revision"] = db.sync_heads()?.into();
            let first = db.command("search_tasks", search.clone())?;
            let rows = first["tasks"].as_array().unwrap();
            assert_eq!(rows.len(), count);
            let check = |db: &Workspace| -> Result<()> {
                for task in rows {
                    db.check_row_identity(
                        &json!({"id":task["id"],"expected_query":filter}),
                        &Value::Null,
                    )?;
                }
                Ok(())
            };
            check(&db)?;
            assert_eq!(db.command("search_tasks", search.clone())?, first);
            check(&db)?;
            assert_eq!(
                (BUILDS.get(), ROWS.get(), RELOADS.get(), CHECKS.get()),
                (1, count, 0, count * 2)
            );

            let edit = json!({"id":rows[0]["id"],"notes":"Unrelated"});
            db.conn.execute_batch("CREATE TEMP TRIGGER fail_row BEFORE INSERT ON object WHEN NEW.kind='task' BEGIN SELECT RAISE(ABORT,'rollback row'); END;")?;
            assert!(
                db.command("update_task", edit.clone())
                    .unwrap_err()
                    .to_string()
                    .contains("rollback row")
            );
            db.conn.execute_batch("DROP TRIGGER fail_row")?;
            check(&db)?;
            assert_eq!((BUILDS.get(), RELOADS.get()), (1, 0));

            db.command("update_task", edit)?;
            check(&db)?;
            db.command("search_tasks", search)?;
            check(&db)?;
            assert_eq!(
                (BUILDS.get(), ROWS.get(), RELOADS.get(), CHECKS.get()),
                (2, count * 2, 1, count * 5)
            );
            println!(
                "tasks={count} version_count=2 builds={} indexed_rows={} full_reloads={} lookups={}",
                BUILDS.get(),
                ROWS.get(),
                RELOADS.get(),
                CHECKS.get()
            );
        }
        Ok(())
    }
}
