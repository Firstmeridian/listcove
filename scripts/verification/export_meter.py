"""Temporary counters for the separately compiled export accounting runs."""
from backup_cost import replace_once

MARKS = (
    "list_reads", "tag_reads", "group_reads", "task_reads", "selected_queries", "task_rows",
    "directory_builds", "queries", "query_rows", "scopes", "members", "decisions",
    "attachment_refs", "blob_reads", "blob_bytes", "preview_digests",
)


def count(name, amount="1"):
    return f"crate::export_count({MARKS.index(name)}, {amount});"


def instrument(tree, candidate):
    core = tree / "crates/core/src"
    lib = core / "lib.rs"
    exchange = core / "exchange.rs"
    driver = tree / "crates/host/examples/form_driver.rs"

    def after(path, point, code):
        replace_once(path, point, point + "\n" + code)

    # One stdio command at a time. Discard startup counts before the first.
    with lib.open("a") as out:
        out.write(f"\nconst EXPORT_SIZE: usize = {len(MARKS)};\n")
        out.write("""
static EXPORT_METER: [std::sync::atomic::AtomicUsize; EXPORT_SIZE] =
    [const {std::sync::atomic::AtomicUsize::new(0)}; EXPORT_SIZE];
pub fn export_count(i: usize, n: usize) {
    EXPORT_METER[i].fetch_add(n, std::sync::atomic::Ordering::Relaxed);
}
pub fn export_take() -> Vec<usize> {
    EXPORT_METER.iter().map(|v| v.swap(0, std::sync::atomic::Ordering::Relaxed)).collect()
}
""")

    arms = "".join(f'"{kind}" => {{ {count(kind + "_reads")} }},'
                   for kind in ("list", "tag", "group", "task"))
    after(lib, 'fn rows(&self, kind: &str) -> Result<Vec<Value>> {', 'match kind {' + arms + '_ => {}}')
    replace_once(lib, 'stmt.query_map([kind], |r| r.get::<_, String>(0))?',
                 'stmt.query_map([kind], |r| {if kind=="task"{' + count("task_rows") +
                 '}r.get::<_, String>(0)})?')
    labels = core / "list_labels.rs"
    after(labels, 'fn build(lists: &[Value], groups: &[Value]) -> Result<Self> {', count("directory_builds"))
    if candidate:
        after(labels, 'fn build(rows: &[Value]) -> Result<Self> {', count("directory_builds"))
        after(exchange, 'fn selected_tasks(&self, ids: &Value) -> Result<Vec<Value>> {', count("selected_queries"))
        point = '.query_map([serde_json::to_string(ids)?], |row| row.get::<_, String>(0))?'
        replace_once(exchange, point, point.replace('row.get::<_, String>(0)',
                                                   '{' + count("task_rows") + 'row.get::<_, String>(0)}'))
    after(core / "query.rs", "let mut matches = Vec::new();", count("queries"))
    after(core / "query.rs", 'for task in tasks {', count("query_rows"))
    after(exchange, 'fn export_json(&self, v: &Value, preview: bool) -> Result<Value> {', count("scopes"))
    after(exchange, '_ => anyhow::bail!("invalid export scope"),\n        };', count("members", "rows.len()"))
    after(exchange, 'for mut row in rows {' if candidate else '.filter(|r| {', count("decisions"))
    if candidate and 'fn preview_digest(' in exchange.read_text():
        after(exchange, 'fn preview_digest(value: impl serde::Serialize, notes: &str) -> Result<String> {',
              count("preview_digests"))
    after(exchange, 'for a in objects(row, "attachments")? {', count("attachment_refs"))
    after(core / "transfer.rs", 'file.take(limit as u64 + 1).read_to_end(&mut data)?;',
          count("blob_reads") + count("blob_bytes", "data.len()"))

    # Emit accounting separately, after the unchanged reply has been flushed.
    after(driver, 'let mut ws = state.lock().unwrap();',
          'listcove_core::export_take(); let start = std::time::Instant::now();')
    point = 'let reply = match result {'
    replace_once(driver, point, 'let work_ns = start.elapsed().as_nanos();\n' + point)
    after(driver, 'stdout.flush()?;', """
        let lock_ns = start.elapsed().as_nanos();
        let counts = listcove_core::export_take();
        writeln!(stdout, "{}", json!({"op":op, "work_ns":work_ns, "lock_ns":lock_ns, "counts":counts}))?;
        stdout.flush()?;
    """)
