//! Date-only RFC 5545 subset. The original civil date names an occurrence.
//! Invalid dates are skipped (never clamped). A revision starts on its explicit
//! start date and leaves previously materialized instances and their edits intact.
use super::*;
use chrono::{Datelike, Duration, NaiveDate};

pub(crate) fn validate(v: &Value) -> Result<Value> {
    let frequency = string(v, "frequency")?;
    ensure!(
        matches!(frequency, "daily" | "weekly" | "monthly" | "yearly"),
        "unsupported_frequency"
    );
    let start = day(string(v, "start")?)?;
    let zone = string(v, "timezone")?;
    zone::data(zone)?;
    let interval = match v.get("interval") {
        None => 1,
        Some(i) => i.as_u64().context("invalid interval")?,
    };
    ensure!((1..=365).contains(&interval), "invalid interval");
    if !v["until"].is_null() {
        ensure!(day(string(v, "until")?)? >= start, "invalid until");
    }
    Ok(
        json!({"frequency":frequency,"start":start,"timezone":zone,"interval":interval,"until":v["until"]}),
    )
}

fn cursor_key(series: &str, rule: &Value) -> Result<String> {
    Ok(format!("r|{series}|{}", digest(&serde_json::to_vec(rule)?)))
}

// A checkpoint describes coverage of the current rule. It cannot identify
// which device generated an occurrence or whether it still exists.
pub(crate) fn progress(doc: &AutoCommit, row: &Value) -> Result<Option<NaiveDate>> {
    let rule = &row["recurrence"];
    covered_through(doc, &cursor_key(id(row, "id")?, rule)?, rule)
}

fn covered_through(doc: &AutoCommit, key: &str, rule: &Value) -> Result<Option<NaiveDate>> {
    let mut through = None;
    for (value, _) in doc.get_all(ROOT, key)? {
        let checkpoint: Value =
            serde_json::from_str(value.as_str().context("invalid recurrence cursor")?)?;
        if &checkpoint["rule"] == rule {
            through = through.max(Some(day(string(&checkpoint, "through")?)?));
        }
    }
    Ok(through)
}

// A change to the end date alone leaves all covered original dates valid.
// Keep the existing cursor format so older workspaces and peers can use it.
fn carry_coverage(doc: &mut AutoCommit, series: &str, old: &Value, new: &Value) -> Result<()> {
    let mut same_end = new.clone();
    same_end["until"] = old["until"].clone();
    if old == new || old != &same_end {
        return Ok(());
    }
    if let Some(through) = covered_through(doc, &cursor_key(series, old)?, old)? {
        let key = cursor_key(series, new)?;
        if covered_through(doc, &key, new)? < Some(through) {
            put(doc, &key, &json!({"rule":new,"through":through}))?;
        }
    }
    Ok(())
}

pub(crate) fn run(e: &mut Edit, op: &str, v: &Value) -> Result<Value> {
    let series = id(v, "id")?;
    let row = e.require("task", series)?;
    commands::check_version(v, &row)?;
    ensure!(row["series_id"].is_null(), "occurrence_cannot_be_series");
    if op == "set_recurrence" {
        e.check_extension(
            v,
            &row,
            &["frequency", "start", "timezone", "until", "interval"],
        )?;
        let rule = validate(v)?;
        carry_coverage(e.doc, series, &row["recurrence"], &rule)?;
        choose_field(e.doc, "task", series, &row, "recurrence", &rule)?;
        e.add_event(series, op, json!({"recurrence":rule}))?;
        return e.result("task", series);
    }
    keys(
        v,
        &["id", "through", "expected_version", "expected_list_version"],
    )?;
    ensure!(
        row["conflicts"]["recurrence"].is_null(),
        "resolve_recurrence_conflict"
    );
    // Neither renames nor tombstones change the template version. Validate
    // the list once before generating anything or advancing coverage.
    e.check_task_list(v, &row, Some("recurrence_list_unavailable"))?;
    let rule = &row["recurrence"];
    let start = day(string(rule, "start")?)?;
    let mut until = day(string(v, "through")?)?;
    if !rule["until"].is_null() {
        until = until.min(day(string(rule, "until")?)?);
    }
    let frequency = string(rule, "frequency")?;
    let interval = rule["interval"].as_u64().context("invalid interval")? as i64;
    ensure!((1..=365).contains(&interval), "invalid interval");
    let cursor_key = cursor_key(series, rule)?;
    let through = covered_through(e.doc, &cursor_key, rule)?;
    if through.is_some_and(|d| d >= until) || start > until {
        return Ok(json!({"ids":[]}));
    }
    let first = through
        .and_then(|day| day.succ_opt())
        .unwrap_or(start)
        .max(start);
    let periods = |date: NaiveDate| -> Result<i64> {
        Ok(match frequency {
            "daily" => (date - start).num_days(),
            "weekly" => (date - start).num_weeks(),
            "monthly" => {
                i64::from(date.year() - start.year()) * 12 + i64::from(date.month())
                    - i64::from(start.month())
            }
            "yearly" => i64::from(date.year() - start.year()),
            _ => anyhow::bail!("unknown recurrence"),
        })
    };
    let mut ids = Vec::new();
    let mut missing = Vec::new();
    for n in periods(first)? / interval..=periods(until)? / interval {
        let index: i64 = n * interval;
        let next = match frequency {
            "daily" => start.checked_add_signed(Duration::days(index)),
            "weekly" => start.checked_add_signed(Duration::weeks(index)),
            "monthly" => {
                let m = start.year() as i64 * 12 + start.month0() as i64 + index;
                let y = m.div_euclid(12) as i32;
                let m = m.rem_euclid(12) as u32 + 1;
                NaiveDate::from_ymd_opt(y, m, start.day())
            }
            "yearly" => {
                let y = start.year() as i64 + index;
                NaiveDate::from_ymd_opt(y as i32, start.month(), start.day())
            }
            _ => anyhow::bail!("unknown recurrence"),
        };
        let Some(date) = next else { continue };
        if date > until {
            break;
        }
        if date < first {
            continue;
        }
        let tid = format!("r-{series}-{date}");
        let key = format!("o|task|{tid}|base");
        if e.doc.get(ROOT, key.as_str())?.is_none() {
            ensure!(
                missing.len() < 500,
                "maximum 500 occurrences per generation"
            );
            missing.push((ids.len(), date));
        }
        ids.push(tid);
    }
    let tag_ids = e.active_tags(&row["tag_ids"])?;
    let initial_tags = json!(tag_ids);
    for (index, date) in missing {
        let tid = &ids[index];
        let mut base = json!({"series_id":series,"original_date":date,"planned_date":date,"due":null,"reminder":null,"created_at":row["created_at"],"updated_at":e.at,"state":"open","completed_at":null});
        for k in ["title", "notes", "priority", "list_id"] {
            base[k] = row[k].clone();
        }
        field(e.doc, "task", tid, "base", &base)?;
        for tag in &tag_ids {
            field(e.doc, "task", tid, &format!("tag.{tag}"), &json!(uid()))?;
        }
        base["tag_ids"] = initial_tags.clone();
        e.add_initial_event(tid, "generate_occurrence", base)?;
    }
    put(e.doc, &cursor_key, &json!({"rule":rule,"through":until}))?;
    e.touch("task", series);
    Ok(json!({"ids":ids}))
}
