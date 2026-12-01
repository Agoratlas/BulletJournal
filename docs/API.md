# API

Base path: `/api/v1`

BulletJournal serves one project per process. Runtime routes are single-project routes and do not include `project_id` path parameters.

## Core endpoints

- `GET /project`
- `GET /project/snapshot`
- `GET /project/status`
- `GET /types`
- `GET /graph`
- `PATCH /graph`
- `GET /nodes/{node_id}`
- `POST /nodes/{node_id}/run`
- `POST /runs/run-all`
- `POST /runs/{run_id}/cancel`
- `GET /artifacts`
- `GET /artifacts/{node_id}/{artifact_name}`
- `GET /assets/{node_id}/{asset_name}/content?asset_version_id={version}`
- `POST /file-inputs/{node_id}/upload`
- `GET /checkpoints`
- `POST /checkpoints`
- `POST /checkpoints/{checkpoint_id}/restore`
- `GET /templates`
- `GET /events`
- `GET /controller/status`
- `POST /controller/mark-environment-changed`

The asset content endpoint streams the original file of an image asset belonging
to the specified current asset version. For a collection, add
`collection_child_name={name}` to select an image child by name, as in `/prepare`
requests. The version is the parent's `current_asset_version_id`; storage indexes
are resolved internally. The response preserves the image MIME type and download
extension; requests for a superseded version must refresh the asset.

Examples:

- Standalone: `/assets/analysis/preview/content?asset_version_id=123`
- Collection child: `/assets/analysis/gallery/content?asset_version_id=124&collection_child_name=overview`

## Dataset types and tables

Project/snapshot metadata includes `type_catalog`, a list of installed type
entries with `id`, `ancestors`, `tabular` and a target-keyed `compatibility`
mapping. Compatibility is `guaranteed`, `conditional` or `incompatible`.
Conditional connections use the ordinary graph API, but require a suitable
concrete wrapper when the consumer runs.

Typed artifact records retain the concrete dataset type. Their table previews
include `tabular: true` and `description`, the effective JSON description with
primary key, column specifications and annotations. Table pagination and exports
operate on the wrapped DataFrame. Downloading the original Parquet preserves the
embedded description; CSV/Excel exports are ordinary tables and lose it.

## Removed endpoints

- `POST /api/v1/projects/init`
- `POST /api/v1/projects/open`
- `GET /api/v1/projects/current`
- any `/api/v1/projects/{project_id}/...` runtime route

## Controller endpoints

If `BULLETJOURNAL_CONTROLLER_TOKEN` is set, all `/controller/*` endpoints require `Authorization: Bearer <token>`.

`POST /controller/mark-environment-changed` body:

```json
{
  "reason": "requirements updated by controller",
  "mark_all_artifacts_stale": true
}
```

## SSE

`GET /events` returns `text/event-stream`.

- supports `Last-Event-ID` header and `last_event_id` query parameter
- emits keepalives and `stream.reset`
- carries project-scoped events for the single bound project
