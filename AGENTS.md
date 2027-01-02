# Working on ListCove

On first entry, read the [product specification](docs/specs/listcove-spec.md). Inspect the current branch, files and uncommitted changes before editing.

Start from the current task, defect report, or handoff. For work on the initial roadmap, open the [current task table](docs/status.md) and follow the package ID to its scope and exit criteria in the [implementation guide](docs/implementation/01-implementation-guide.md). Read the [data and MCP contract](docs/implementation/02-data-sync-mcp.md) for data changes and the [UI contract](docs/implementation/03-ui-ux.md) for interface changes.

Use a single write host per workspace on each device. Route local business edits, including JSON imports, through domain commands in the shared Rust core. Derive SQLite query projections from Automerge. For both local and received changes, commit the SQLite transaction before reporting the change as saved or sending it to peers.

Consult relevant entries in the [defect ledger](docs/bugs.md) for prior lessons, known limitations and residual risks.

Use the [workflow](docs/workflow.md) for development commands and verification. Report completed work with evidence from the actual code and environment. Update the package row when work advances on the initial roadmap. For tracked defects, record findings and verification in the [defect ledger](docs/bugs.md).
