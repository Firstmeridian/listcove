//! The row the user saw is a property of its full query, including peers.
//! Neither the proof nor this one-view index is part of the shared document.
mod calendar;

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
    calendar_lang: Option<String>,
    rows: HashMap<String, Value>,
}

impl Index {
    fn build(
        db: &Workspace,
        revision: String,
        filter: &Value,
        rows: &[query::Matched<'_>],
        calendar_lang: Option<&str>,
    ) -> Result<Self> {
        #[cfg(test)]
        {
            tests::BUILDS.set(tests::BUILDS.get() + 1);
            tests::ROWS.set(tests::ROWS.get() + rows.len());
        }
        let rows = if let Some(lang) = calendar_lang {
            calendar::identify(db, filter, rows, lang)?
        } else {
            Self::list_rows(rows)?
        };
        Ok(Self {
            revision,
            filter: filter.clone(),
            calendar_lang: calendar_lang.map(str::to_owned),
            rows,
        })
    }

    fn list_rows(rows: &[query::Matched<'_>]) -> Result<HashMap<String, Value>> {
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
        Ok(identities)
    }

    fn matches(&self, revision: &str, filter: &Value, lang: Option<&str>) -> bool {
        self.revision == revision && self.calendar_lang.as_deref() == lang && self.filter == *filter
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
        calendar_lang: Option<&str>,
    ) -> Result<()> {
        ensure!(
            calendar_lang.is_none() || reusable(filter),
            "invalid calendar query"
        );
        if reusable(filter)
            && !self
                .row_index
                .borrow()
                .as_ref()
                .is_some_and(|i| i.matches(revision, filter, calendar_lang))
        {
            self.row_index.replace(Some(Index::build(
                self,
                revision.to_owned(),
                filter,
                rows,
                calendar_lang,
            )?));
        }
        Ok(())
    }

    pub(super) fn attach_calendar_hints(&self, tasks: &mut [Value]) -> Result<()> {
        let index = self.row_index.borrow();
        let index = index.as_ref().context("missing calendar index")?;
        for task in tasks {
            let row = index
                .rows
                .get(id(task, "id")?)
                .context("missing calendar row")?;
            task["calendar_hint"] = row["hint"].clone();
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
        let calendar_lang = expected["calendar"].as_str();
        if calendar_lang.is_some() {
            calendar::check_day(filter, expected)?;
        }
        let revision = self.sync_heads()?;
        if let Some(index) = self.row_index.borrow().as_ref()
            && (index.matches(&revision, filter, calendar_lang)
                || calendar_lang.is_some()
                    && index.revision == revision
                    && index.calendar_lang.as_deref() == calendar_lang
                    && calendar::includes(&index.filter, filter))
        {
            return index.check(target, expected);
        }
        #[cfg(test)]
        tests::RELOADS.set(tests::RELOADS.get() + 1);
        let tasks = self.tasks_with(&self.rows("list")?, &self.rows("tag")?)?;
        let matches = query::matching(&tasks, filter)?;
        let index = Index::build(self, revision, filter, &matches.rows, calendar_lang)?;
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
    fn calendar_month_serves_every_day_once_but_never_another_filter() -> Result<()> {
        for count in [10, 100, 500] {
            let root = tempdir()?;
            let mut db = Workspace::open(root.path())?;
            // Namesakes share a day but never compete with another day's rows.
            let tasks = (0..count)
                .map(|n| json!({"title":"Trip","planned_date":format!("2027-01-{:02}",n%10 + 1)}))
                .collect::<Vec<_>>();
            for chunk in tasks.chunks(50) {
                db.command("create_tasks", json!({"tasks":chunk}))?;
            }
            for counter in [&BUILDS, &ROWS, &RELOADS, &CHECKS] {
                counter.set(0)
            }
            let base = json!({"view":"all","timezone":"UTC","dimension":"planned",
                "from":"2027-01-01","to":"2027-01-31"});
            let mut search = base.clone();
            search["calendar_lang"] = json!("en");
            search["expected_revision"] = json!(db.sync_heads()?);
            let result = db.command("search_tasks", search.clone())?;
            assert_eq!(db.command("search_tasks", search)?, result);
            let mut request = Value::Null;
            let mut evidence = Value::Null;
            for row in result["tasks"].as_array().unwrap() {
                let day = &row["planned_date"];
                let mut filter = base.clone();
                filter["from"] = day.clone();
                filter["to"] = day.clone();
                let hint = if count == 10 {
                    Value::Null
                } else {
                    json!(format!("Inbox · #{}", suffix(id(row, "id")?)))
                };
                assert_eq!(row["calendar_hint"], hint);
                request = json!({"id":row["id"],"expected_query":filter});
                evidence = json!({"calendar":"en","day":day,"minute":null,"hint":hint});
                db.check_row_identity(&request, &evidence)?;
            }
            assert_eq!(
                (BUILDS.get(), ROWS.get(), RELOADS.get(), CHECKS.get()),
                (1, count, 0, count)
            );
            request["expected_query"]["state"] = json!("completed");
            assert_eq!(
                db.check_row_identity(&request, &evidence)
                    .unwrap_err()
                    .to_string(),
                "task_left_query"
            );
            assert_eq!((BUILDS.get(), RELOADS.get()), (2, 1));
            println!(
                "calendar month, tasks={count}, builds=1, lookups={count}, reloads=0; changed filter reloads=1"
            );
        }
        Ok(())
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
