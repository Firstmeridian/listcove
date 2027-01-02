//! A single local recovery slot per installation. The slot is established
//! before a file command can be sent. The authoritative success remains
//! the core receipt, committed in the same transaction as the new copies.
use anyhow::{Context, Result, bail, ensure};
use listcove_core::{Workspace, rusqlite::OptionalExtension};
use serde_json::{Value, json};
use uuid::Uuid;

const MAX_AGE: i64 = 7 * 24 * 60 * 60;

struct Job {
    id: String,
    digest: String,
    created: i64,
    receipt: Option<String>,
}

impl Job {
    fn expired(&self, now: i64) -> bool {
        self.receipt.is_none() && now.saturating_sub(self.created) >= MAX_AGE
    }

    fn describe(self, now: i64) -> Result<Value> {
        let expired = self.expired(now);
        let result = self
            .receipt
            .as_deref()
            .map(serde_json::from_str::<Value>)
            .transpose()?;
        Ok(
            json!({"job_id":self.id,"digest":self.digest,"expired":expired,
                  "result":result}),
        )
    }
}

// Invoked only with the writer lock held and after the desktop owner check.
// Never compare the raw file hash to command_receipt.input: that column
// fingerprints the canonical request, including the job ID.
fn current(ws: &Workspace) -> Result<Option<Job>> {
    Ok(ws
        .connection()
        .query_row(
            "SELECT j.job,j.digest,j.created,r.result
           FROM pending_import j LEFT JOIN command_receipt r
             ON r.client='ui/import' AND r.op='import_json' AND r.key=j.job AND r.input=j.fingerprint
          WHERE j.workspace=? AND j.writer=?",
            (ws.workspace_id()?, ws.writer_id()),
            |r| {
                Ok(Job {
                    id: r.get(0)?,
                    digest: r.get(1)?,
                    created: r.get(2)?,
                    receipt: r.get(3)?,
                })
            },
        )
        .optional()?)
}

pub(crate) fn dispatch(ws: &Workspace, op: &str, input: &Value) -> Result<Value> {
    run(ws, op, input, chrono::Utc::now().timestamp())
}

fn run(ws: &Workspace, op: &str, input: &Value, now: i64) -> Result<Value> {
    let pending = current(ws)?;
    if op == "check_import" && input.get("job_id").is_none() {
        return pending.map_or(Ok(Value::Null), |job| job.describe(now));
    }
    // Only the writer allocates a fresh job. A UUID from a delayed
    // renderer can only refer to an existing slot, never revive an
    // abandoned one. No unbounded tombstone table is needed.
    if op == "prepare_import" && input.get("job_id").is_none() {
        ensure!(pending.is_none(), "import_job_changed");
        let key = Uuid::new_v4().to_string();
        let digest = input["digest"]
            .as_str()
            .filter(|s| {
                s.len() == 64
                    && s.bytes()
                        .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
            })
            .context("invalid_field: digest")?;
        let changed = ws.connection().execute(
            "INSERT INTO pending_import(singleton,workspace,writer,job,digest,created)
             SELECT 1,?1,?2,?3,?4,?5
             WHERE NOT EXISTS(SELECT 1 FROM command_receipt
                   WHERE client='ui/import' AND op='import_json' AND key=?3)",
            (ws.workspace_id()?, ws.writer_id(), &key, digest, now),
        )?;
        ensure!(changed == 1, "import_job_closed");
        return Job {
            id: key,
            digest: digest.into(),
            created: now,
            receipt: None,
        }
        .describe(now);
    }
    let key = input["job_id"]
        .as_str()
        .filter(|s| Uuid::parse_str(s).is_ok())
        .context("invalid_field: job_id")?;
    let pending = pending.context("import_job_closed")?;
    ensure!(pending.id == key, "import_job_changed");
    match op {
        "check_import" => pending.describe(now),
        "prepare_import" | "file_import" => {
            ensure!(
                input["digest"] == pending.digest,
                "file changed since preview"
            );
            ensure!(!pending.expired(now), "import_job_expired");
            // The actual file is read and hashed again in files::dispatch.
            if op == "file_import" {
                Ok(Value::Null)
            } else {
                pending.describe(now)
            }
        }
        "finish_import" => {
            // A concurrent import may have committed since the last read.
            // A stale abandon must not discard a newly available receipt.
            let expected = if pending.receipt.is_some() {
                "acknowledge"
            } else {
                "abandon"
            };
            ensure!(input["action"] == expected, "import_job_changed");
            ensure!(
                ws.connection().execute(
                    "DELETE FROM pending_import WHERE job=? AND workspace=? AND writer=?",
                    (key, ws.workspace_id()?, ws.writer_id()),
                )? == 1,
                "import_job_changed"
            );
            Ok(Value::Null)
        }
        _ => bail!("unknown import command"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expiry_requires_an_explicit_decision_and_never_closes_a_completed_job() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut db = Workspace::open(root.path())?;
        let setup = json!({"digest":"a".repeat(64)});
        let job = run(&db, "prepare_import", &setup, 10)?;
        run(&db, "file_import", &job, 10 + MAX_AGE - 1)?;
        assert_eq!(
            run(&db, "file_import", &job, 10 + MAX_AGE)
                .unwrap_err()
                .to_string(),
            "import_job_expired"
        );
        assert_eq!(
            run(&db, "check_import", &job, 10 + MAX_AGE)?["expired"],
            true
        );
        let mut other = job.clone();
        other["job_id"] = Uuid::new_v4().to_string().into();
        assert!(run(&db, "prepare_import", &other, 10 + MAX_AGE).is_err());
        let mut close = job.clone();
        close["action"] = "abandon".into();
        run(&db, "finish_import", &close, 10 + MAX_AGE)?;
        assert!(run(&db, "prepare_import", &job, 10 + MAX_AGE).is_err());
        let other = run(&db, "prepare_import", &setup, 10 + MAX_AGE)?;
        assert_ne!(job["job_id"], other["job_id"]);
        let doc = db.command("export_json", json!({"scope":"all"}))?;
        let receipt = db.import_from_file(
            json!({"document":doc,"job_id":other["job_id"]}),
            other["digest"].as_str().unwrap(),
        )?;
        let checked = run(&db, "check_import", &other, 10 + MAX_AGE * 3)?;
        assert_eq!(checked["expired"], false);
        assert_eq!(checked["result"], receipt);
        Ok(())
    }
}
