//! Date-only RFC 5545 subset. The original civil date names an occurrence.
//! Invalid dates are skipped (never clamped). A revision starts on its explicit
//! start date and leaves previously materialized instances and their edits intact.
use super::*;
use chrono::{Datelike, Duration, NaiveDate};
use chrono_tz::Tz;

pub(crate) fn validate(v: &Value) -> Result<Value> {
    let frequency = string(v, "frequency")?;
    ensure!(
        matches!(frequency, "daily" | "weekly" | "monthly" | "yearly"),
        "unsupported_frequency"
    );
    let start = day(string(v, "start")?)?;
    let zone = string(v, "timezone")?;
    zone.parse::<Tz>()?;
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
pub(crate) fn run(e: &mut Edit, op: &str, v: &Value) -> Result<Value> {
    let series = id(v, "id")?;
    let row = e.require("task", series)?;
    commands::check_version(v, &row)?;
    ensure!(row["series_id"].is_null(), "occurrence_cannot_be_series");
    if op == "set_recurrence" {
        keys(
            v,
            &[
                "id",
                "expected_version",
                "frequency",
                "start",
                "timezone",
                "until",
                "interval",
            ],
        )?;
        let rule = validate(v)?;
        field(e.doc, "task", series, "recurrence", &rule)?;
        e.add_event(series, op, json!({"recurrence":rule}))?;
        return e.result("task", series);
    }
    keys(v, &["id", "through", "expected_version"])?;
    ensure!(
        row["conflicts"]["recurrence"].is_null(),
        "resolve_recurrence_conflict"
    );
    let rule = &row["recurrence"];
    let start = day(string(rule, "start")?)?;
    let mut until = day(string(v, "through")?)?;
    if !rule["until"].is_null() {
        until = until.min(day(string(rule, "until")?)?);
    }
    let frequency = string(rule, "frequency")?;
    let interval = rule["interval"].as_u64().context("invalid interval")? as i64;
    ensure!((1..=365).contains(&interval), "invalid interval");
    let cursor_key = format!("r|{series}|{}", digest(&serde_json::to_vec(rule)?));
    let mut through = None;
    for (s, _) in e.doc.get_all(ROOT, cursor_key.as_str())? {
        let checkpoint: Value =
            serde_json::from_str(s.as_str().context("invalid recurrence cursor")?)?;
        if &checkpoint["rule"] == rule {
            let day = day(string(&checkpoint, "through")?)?;
            through = Some(through.map_or(day, |old: NaiveDate| old.max(day)));
        }
    }
    if through.is_some_and(|d| d >= until) || start > until {
        return Ok(json!({"ids":[]}));
    }
    let first = through
        .and_then(|day| day.succ_opt())
        .unwrap_or(start)
        .max(start);
    let periods = match frequency {
        "daily" => (first - start).num_days(),
        "weekly" => (first - start).num_weeks(),
        "monthly" => {
            i64::from(first.year() - start.year()) * 12 + i64::from(first.month())
                - i64::from(start.month())
        }
        "yearly" => i64::from(first.year() - start.year()),
        _ => anyhow::bail!("unknown recurrence"),
    };
    let mut ids = Vec::new();
    let mut n = periods / interval;
    let first_index = n;
    let tag_ids = strings(&row["tag_ids"])?;
    loop {
        ensure!(n - first_index <= 5000, "recurrence generation limit");
        let index: i64 = n * interval;
        let next = match frequency {
            "daily" => start.checked_add_signed(Duration::days(index)),
            "weekly" => start.checked_add_signed(Duration::weeks(index)),
            "monthly" => {
                let m = start.year() as i64 * 12 + start.month0() as i64 + index;
                let y = m.div_euclid(12) as i32;
                let m = m.rem_euclid(12) as u32 + 1;
                if (y, m) > (until.year(), until.month()) {
                    break;
                }
                NaiveDate::from_ymd_opt(y, m, start.day())
            }
            "yearly" => {
                let y = start.year() as i64 + index;
                if y > until.year() as i64 {
                    break;
                }
                NaiveDate::from_ymd_opt(y as i32, start.month(), start.day())
            }
            _ => anyhow::bail!("unknown recurrence"),
        };
        n += 1;
        let Some(date) = next else { continue };
        if date > until {
            break;
        }
        if date < first {
            continue;
        }
        ensure!(ids.len() < 500, "maximum 500 occurrences per generation");
        let tid = format!("r-{series}-{date}");
        let key = format!("o|task|{tid}|base");
        if read(e.doc, &key)?.is_none() {
            let mut base = json!({"series_id":series,"original_date":date,"planned_date":date,"due":null,"reminder":null,"created_at":row["created_at"],"updated_at":e.at,"state":"open","completed_at":null});
            for k in ["title", "notes", "priority", "list_id"] {
                base[k] = row[k].clone();
            }
            field(e.doc, "task", &tid, "base", &base)?;
            for tag in &tag_ids {
                field(e.doc, "task", &tid, &format!("tag.{tag}"), &json!(uid()))?;
            }
            e.add_event(&tid, "generate_occurrence", base)?;
        }
        ids.push(tid);
    }
    put(e.doc, &cursor_key, &json!({"rule":rule,"through":until}))?;
    e.touch("task", series);
    Ok(json!({"ids":ids}))
}
