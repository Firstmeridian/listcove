//! One bundled IANA release on every platform. Validation checks only the
//! name. Queries decode the requested TZif record once for all their rows.
use anyhow::{Context, Result};
use chrono::{DateTime, Datelike, FixedOffset, NaiveDateTime, Timelike};
use tz::datetime::FoundDateTimeKind;

pub(crate) fn names() -> impl Iterator<Item = &'static str> {
    jiff_tzdb::available().filter(|&name| name != "Factory")
}

pub(crate) fn data(name: &str) -> Result<&'static [u8]> {
    // Keep the case-sensitive names accepted by earlier workspaces.
    jiff_tzdb::get(name)
        .filter(|(canonical, _)| *canonical == name && name != "Factory")
        .map(|(_, bytes)| bytes)
        .context("invalid timezone")
}

pub(crate) fn load(name: &str) -> Result<tz::TimeZone> {
    Ok(tz::TimeZone::from_tz_data(data(name)?)?)
}

fn offset(seconds: i32) -> Result<FixedOffset> {
    FixedOffset::east_opt(seconds).context("invalid UTC offset")
}

pub(crate) fn local(
    zone: &tz::TimeZone,
    at: DateTime<FixedOffset>,
) -> Result<DateTime<FixedOffset>> {
    let kind = zone.find_local_time_type(at.timestamp())?;
    Ok(at.with_timezone(&offset(kind.ut_offset())?))
}

// Skipped times have bounding instants in TZif, neither is a valid choice.
// Repeated local minutes are returned in chronological order.
pub(crate) fn candidates(zone: &tz::TimeZone, wall: NaiveDateTime) -> Result<Vec<FixedOffset>> {
    let matches = tz::DateTime::find(
        wall.year(),
        wall.month() as u8,
        wall.day() as u8,
        wall.hour() as u8,
        wall.minute() as u8,
        0,
        0,
        zone.as_ref(),
    )?;
    matches
        .into_inner()
        .into_iter()
        .filter_map(|item| match item {
            FoundDateTimeKind::Normal(time) => Some(offset(time.local_time_type().ut_offset())),
            FoundDateTimeKind::Skipped { .. } => None,
        })
        .collect()
}
