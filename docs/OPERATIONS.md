# Operations

## Start locally

```bash
bulletjournal start .
```

`bulletjournal start` fails fast unless the path is already a valid BulletJournal project root.

## Initialize project layout

```bash
bulletjournal init my-project
bulletjournal init /project --project-id study-a --skip-environment
```

Use `--skip-environment` when a controller or external automation owns `pyproject.toml`, `uv.lock`, and dependency installation. In that mode, BulletJournal creates or repairs only BulletJournal-owned project files and runtime directories.

## Development mode

```bash
bulletjournal dev . --open
```

## Health check

```bash
bulletjournal doctor .
```

## Rebuild derived state

```bash
bulletjournal rebuild-state .
```

This reparses notebooks and rebuilds derived interface/validation state from the project root.

## Environment changes

When dependencies change outside the app, mark notebook outputs stale offline:

```bash
bulletjournal mark-environment-changed . --reason "dependencies updated"
```

## Import and export

```bash
bulletjournal export . my-project.zip
bulletjournal import my-project.zip restored-project
```

Exports omit local virtual environments and other transient runtime files.

Use `--mode` to select `code_only`, `code_and_constants`, `code_and_data`,
`snapshot`, or `full` (the default). All modes produce directly importable project roots.

```bash
bulletjournal export . my-project-snapshot.zip --mode snapshot
```

A snapshot preserves current notebook code, graph/layout, dashboards,
`metadata/project.json`, `pyproject.toml`, and `uv.lock`. Its trimmed `metadata/state.db`
contains live node identities, current artifact/asset heads and their versions,
asset definitions/object links, annotations/favorites, execution/freshness heads,
current validation state (including dismissals), and the latest notebook status/error
summaries. Only object blobs referenced by current artifact or asset versions are included,
including stale outputs and constant values. Current-version publication/input
metadata is retained for provenance; historical input object blobs are not.

Snapshots exclude historical versions/runs, checkpoints, deleted-node recovery,
unreferenced objects, mutation caches, temporary files, and execution logs. Log
paths are cleared. Referenced objects are checksum/size validated, and missing or
corrupt objects fail the export. Capture uses the project lock to coordinate with
object collection and output publication. A snapshot restores saved
state; it does not capture a running Python process or external service state.

## Reverse proxy deployment

- configure `base_path` when serving the app under a prefix such as `/p/study-a`
- `/controller/*` endpoints should be protected with `BULLETJOURNAL_CONTROLLER_TOKEN`
- editor sessions are proxied through the main app origin, not exposed as raw localhost URLs

## Managed execution

Run a notebook, a selection, or the pipeline while other notebooks are working. Independent
notebooks start in submission order as slots become available. A consumer waits for scheduled
upstream notebooks to finish successfully, including work submitted by a different request.
An edit can stop an affected worker or make a queued notebook ineligible; other branches continue.
An artifact pushed before a producer fails remains available, but does not release waiting consumers.

The top-bar counter opens the queue. Hover a row to highlight its notebook, or click the name to
center it on the canvas. On the canvas or in the queue, click the red stop button to stop a running
notebook or the blue play button to remove a queued one, then confirm. The toolbar's blue play
button still submits the pipeline. Close a notebook's Marimo editor before running
that notebook through the queue. Editors for other notebooks can remain open.

Set `BULLETJOURNAL_MAX_PARALLEL_NOTEBOOKS` in the editor server's environment to a positive
integer to cap managed subprocesses. Unset means unlimited; `1` runs notebooks sequentially
and still accepts new submissions. This limit is per project server and excludes Marimo editors.

## Restart behavior

- managed runs execute in subprocesses
- queued/running records are marked `aborted_on_restart` when a project is reopened
- SSE history is in-memory only and is reset on process restart

## Failure investigation

- check `metadata/state.db` for persisted run, artifact, and validation state
- inspect `graph/*.json` if graph operations behave unexpectedly
- inspect notebook source hashes and validation issues through `/api/v1/project/snapshot`
- rerun with `PYTHONPATH=src python -m pytest` for reproducible failures in this repo; this uses four workers and randomized seed `42`
- add `-n 0` to rerun serially when diagnosing timing-sensitive failures

## Notes

- Constant uploads send raw file bytes and a UTF-8 `filename` query parameter; the API also accepts the legacy `X-Filename` header. Dataset Constants require typed Parquet files.
