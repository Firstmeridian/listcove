//! Task creation history uses the same semantic fields as restore_field.
//! Reading old events never writes to the replicated document.
use crate::model::*;
use anyhow::{Context, Result, ensure};
use automerge::{AutoCommit, ChangeHash, ROOT, ReadDoc};
use serde_json::{Value, json};
use std::collections::{BTreeMap, btree_map::Entry};

impl Edit<'_> {
    pub fn add_initial_event(&mut self, task: &str, op: &str, mut fields: Value) -> Result<()> {
        fields["decision"] = json!({
            "state": fields["state"],
            "completed_at": fields["completed_at"]
        });
        if let Some(tags) = fields["tag_ids"].as_array_mut() {
            tags.sort_unstable_by(|a, b| a.as_str().cmp(&b.as_str()));
        } else {
            fields["tag_ids"] = json!([]);
        }
        self.add_event(task, op, fields)
    }
}

// Old copies have two events in one change: create_task records a provisional
// open state and import_copy only records provenance. Old generated tasks lack
// the tag set and grouped decision. Read just this task at its creation change,
// not today's values or a timestamp match. Two peers can generate the same
// occurrence independently and each event must retain its own seed fields.
fn old_initial(
    doc: &AutoCommit,
    prefix: &str,
    hash: ChangeHash,
    imported: bool,
) -> Result<Option<Value>> {
    let mut has_source = false;
    let mut base = None;
    let mut decision = None;
    let mut rule = None;
    let mut tags = Vec::new();
    for item in doc.map_range_at(ROOT, prefix.to_owned()..format!("{prefix}~"), &[hash]) {
        let field = &item.key[prefix.len()..];
        if !matches!(field, "base" | "decision" | "recurrence" | "source")
            && !field.starts_with("tag.")
        {
            continue;
        }
        // Only supplement fields if they belong to a single birth change.
        // Ambiguity is recoverable, malformed native data still fails validation.
        if item.conflict || doc.hash_for_opid(&item.id()) != Some(hash) {
            return Ok(None);
        }
        if field == "source" {
            has_source = true;
            continue;
        }
        let raw = item.value.into_value();
        let value: Value = serde_json::from_str(raw.as_str().context("invalid initial field")?)?;
        match field {
            "base" => base = Some(value),
            "decision" => decision = Some(value),
            "recurrence" => rule = Some(value),
            _ => {
                ensure!(value.is_string(), "invalid initial tag");
                let tag = &field["tag.".len()..];
                valid_id(tag)?;
                tags.push(tag.to_owned());
            }
        }
    }
    if has_source != imported {
        return Ok(None);
    }
    let base = base.context("missing initial task")?;
    let status = decision.as_ref().unwrap_or(&base);
    validate_decision(status)?;
    let mut fields = json!({
        "decision":{"state":status["state"],"completed_at":status["completed_at"]},
        "tag_ids":tags
    });
    if let Some(rule) = rule {
        crate::recurrence::validate(&rule)?;
        fields["recurrence"] = rule;
    }
    Ok(Some(fields))
}

// Share this path between display and restore. The two legacy import event IDs
// refer to one snapshot. Reuse that result only within this task and request.
// Return the number of distinct creation snapshots read.
pub(crate) fn complete(doc: &AutoCommit, task: &str, events: &mut [Value]) -> Result<usize> {
    let prefix = object_keys("task", task);
    let mut snapshots = BTreeMap::new();
    for event in events {
        if let Some(title) = event["fields"]["title"].as_str()
            && title.trim() != title
        {
            event["fields"]["title"] = json!(title.trim());
        }
        let incomplete = match event["op"].as_str() {
            Some("create_task") => doc.get(ROOT, format!("{prefix}source"))?.is_some(),
            Some("import_copy" | "generate_occurrence") => {
                event["fields"].get("decision").is_none()
            }
            _ => false,
        };
        if !incomplete {
            continue;
        }
        let key = format!("h|{task}|{}", id(event, "id")?);
        let (_, op) = doc.get(ROOT, key)?.context("missing native event")?;
        let hash = doc.hash_for_opid(&op).context("missing event change")?;
        let imported = event["op"] != "generate_occurrence";
        let values = match snapshots.entry((hash, imported)) {
            Entry::Occupied(e) => e.into_mut(),
            Entry::Vacant(e) => e.insert(old_initial(doc, &prefix, hash, imported)?),
        };
        let Some(values) = values else {
            event["initial_fields_unavailable"] = json!(true);
            if event["op"] == "create_task" {
                // Never offer the provisional open state as the true initial status.
                let fields = event["fields"]
                    .as_object_mut()
                    .context("invalid event fields")?;
                for key in ["decision", "state", "completed_at"] {
                    fields.remove(key);
                }
            }
            continue;
        };
        let fields = &mut event["fields"];
        for key in ["decision", "recurrence", "tag_ids"] {
            if let Some(value) = values.get(key) {
                fields[key] = value.clone();
            }
        }
        fields["state"] = values["decision"]["state"].clone();
        fields["completed_at"] = values["decision"]["completed_at"].clone();
    }
    Ok(snapshots.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands;

    #[test]
    fn legacy_copy_uses_the_import_change_for_both_event_ids() -> Result<()> {
        let mut doc = AutoCommit::new();
        let original = json!({"state":"completed","completed_at":"2025-05-15T14:31:00Z"});
        let rule = json!({"frequency":"weekly","start":"2025-05-15","interval":2,"timezone":"UTC","until":null});
        let mut edit = Edit::new(&mut doc, "writer", "ui/import");
        let base = json!({"title":"seed","state":"open","completed_at":null});
        field(edit.doc, "task", "copy", "base", &base)?;
        edit.add_event(
            "copy",
            "create_task",
            json!({"title":" seed ","decision":{"state":"open","completed_at":null}}),
        )?;
        let provenance = json!({"id":"source"});
        field(edit.doc, "task", "copy", "source", &provenance)?;
        field(edit.doc, "task", "copy", "decision", &original)?;
        field(edit.doc, "task", "copy", "recurrence", &rule)?;
        edit.add_event("copy", "import_copy", json!({"source":provenance}))?;
        let mut events = edit.events;
        doc.commit();
        // The current row now disagrees with both initial events.
        field(
            &mut doc,
            "task",
            "copy",
            "decision",
            &json!({"state":"open","completed_at":null}),
        )?;
        field(
            &mut doc,
            "task",
            "copy",
            "recurrence",
            &json!({"frequency":"daily","start":"2026-01-01","timezone":"UTC"}),
        )?;
        field(&mut doc, "task", "copy", "notes", &json!("later"))?;
        let heads = doc.get_heads();
        assert_eq!(complete(&doc, "copy", &mut events)?, 1);
        assert_eq!(doc.get_heads(), heads);
        assert_eq!(events[0]["fields"]["title"], "seed");
        for event in &events {
            assert_eq!(event["fields"]["decision"], original);
            assert_eq!(event["fields"]["recurrence"], rule);
        }
        let mut edit = Edit::new(&mut doc, "writer", "desktop");
        for (field, event) in [("decision", &events[0]), ("recurrence", &events[1])] {
            let row = commands::run(
                &mut edit,
                "restore_field",
                &json!({"id":"copy","field":field,"event_id":event["id"]}),
            )?;
            assert_eq!(row["notes"], "later");
            assert_eq!(row["completed_at"], original["completed_at"]);
        }
        assert_eq!(project(&doc, "task", "copy")?["recurrence"], rule);
        Ok(())
    }

    #[test]
    fn legacy_generation_recovers_tags_per_branch_not_from_the_merged_row() -> Result<()> {
        let generate = |tag: &str| -> Result<(AutoCommit, Value)> {
            let mut doc = AutoCommit::new();
            let mut edit = Edit::new(&mut doc, "writer", "desktop");
            let base = json!({"title":"occurrence","state":"open","completed_at":null});
            field(edit.doc, "task", "occ", "base", &base)?;
            field(
                edit.doc,
                "task",
                "occ",
                &format!("tag.{tag}"),
                &json!(uid()),
            )?;
            edit.add_event("occ", "generate_occurrence", base)?;
            let event = edit.events.pop().unwrap();
            doc.commit();
            field(&mut doc, "task", "occ", &format!("tag.{tag}"), &Value::Null)?;
            Ok((doc, event))
        };
        let (mut a, first) = generate("a")?;
        let (mut b, second) = generate("b")?;
        a.merge(&mut b)?;
        let loaded = AutoCommit::load(&a.save())?;
        let mut events = [first, second];
        assert_eq!(complete(&loaded, "occ", &mut events)?, 2);
        assert_eq!(complete(&loaded, "occ", &mut events)?, 0);
        for (event, tag) in events.iter().zip(["a", "b"]) {
            assert_eq!(event["fields"]["tag_ids"], json!([tag]));
            assert_eq!(
                event["fields"]["decision"],
                json!({"state":"open","completed_at":null})
            );
        }
        Ok(())
    }

    #[test]
    fn ambiguous_import_never_offers_a_provisional_decision() -> Result<()> {
        let mut doc = AutoCommit::new();
        let mut edit = Edit::new(&mut doc, "writer", "ui/import");
        let base = json!({"title":"seed","state":"open","completed_at":null});
        field(edit.doc, "task", "copy", "base", &base)?;
        edit.add_event(
            "copy",
            "create_task",
            json!({"title":"seed","decision":{"state":"open","completed_at":null}}),
        )?;
        // A split import does not have one change containing both the base
        // and the source. The current state cannot prove the initial state.
        edit.doc.commit();
        field(edit.doc, "task", "copy", "source", &json!({"id":"source"}))?;
        edit.add_event("copy", "import_copy", json!({"source":{"id":"source"}}))?;
        edit.doc.commit();
        field(edit.doc, "task", "copy", "notes", &json!("later"))?;
        edit.add_event("copy", "update_task", json!({"notes":"later"}))?;
        let mut events = edit.events;
        doc.commit();
        complete(&doc, "copy", &mut events)?;
        for event in &events[..2] {
            assert_eq!(event["initial_fields_unavailable"], true);
            assert!(event["fields"].get("decision").is_none());
        }
        assert_eq!(events[2]["fields"]["notes"], "later");
        let mut edit = Edit::new(&mut doc, "writer", "desktop");
        let mut restore = |field: &str| {
            commands::run(
                &mut edit,
                "restore_field",
                &json!({"id":"copy","field":field,"event_id":events[0]["id"]}),
            )
        };
        assert_eq!(
            restore("decision").unwrap_err().to_string(),
            "field_not_in_event"
        );
        assert_eq!(restore("title")?["notes"], "later");
        Ok(())
    }

    #[test]
    fn invalid_native_state_is_not_reported_as_ambiguous() -> Result<()> {
        let mut doc = AutoCommit::new();
        let mut edit = Edit::new(&mut doc, "writer", "desktop");
        let base = json!({"title":"occurrence","state":"invalid","completed_at":null});
        field(edit.doc, "task", "occ", "base", &base)?;
        edit.add_event("occ", "generate_occurrence", base)?;
        let mut events = edit.events;
        doc.commit();
        assert_eq!(
            complete(&doc, "occ", &mut events).unwrap_err().to_string(),
            "invalid native state"
        );
        Ok(())
    }
}
