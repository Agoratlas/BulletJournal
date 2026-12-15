# Templates

BulletJournal supports built-in templates and dynamically discovered external template providers.

## Provider model

- built-ins ship from `src/bulletjournal/templates/`
- external providers are discovered from Python entry points in the `bulletjournal.templates` group
- BulletJournal does not import any private template package directly

External providers are expected to expose an object compatible with
`bulletjournal.templates.provider.TemplateProvider` and can return
`bulletjournal.templates.provider.TemplateAsset` objects.

The built-in filesystem implementation lives in
`bulletjournal.templates.builtin_provider`.

Provider objects should expose:

```python
class TemplateProvider:
    provider_name: str
    provider_revision: str

    def list_notebook_templates(self) -> list[TemplateAsset]: ...
    def list_pipeline_templates(self) -> list[TemplateAsset]: ...
    def load_notebook_template(self, name: str) -> str: ...
    def load_pipeline_template(self, name: str) -> str: ...
```

A provider can also expose `mcp_instructions`, an optional plain-text string with guidance for agents working
in projects where the provider is loaded. On MCP initialization, BulletJournal sends its base instructions
followed by each provider's nonblank text, in discovery order (external entry points are sorted by name).
This guidance applies to the whole project, even before an agent selects a template.

Template assets should include at least:

- `name`
- `ref`
- `path`
- `hidden`

Optional fields such as `title`, `documentation`, `provider`, `origin_revision`, and `file_name` are also supported.

For notebook and pipeline templates, `documentation` is an optional markdown-capable string used by the Blocks panel info dialog. It should usually contain a short end-user explanation of the template, similar to the first Markdown cell in a notebook.

## Template refs

Template refs are globally namespaced:

```text
{provider}/{name}
```

Examples:

- `builtin/empty_notebook`
- `builtin/example_iris_pipeline`
- `external/team_default`

## Template kinds

- notebook templates are copied into `project_root/notebooks/` when instantiated
- pipeline templates expand into graph operations when instantiated

Template metadata exposed by the API includes `provider`, `kind`, `name`, `ref`, `origin_revision`, and `hidden`.

Template metadata also includes optional `title` and `documentation` fields.

Notebook display titles use the provider's explicit `TemplateAsset.title`, then a nonempty string literal `app_title`
from the template's `app = marimo.App(...)` definition, then the filename-derived title. The app definition is parsed
without executing the notebook. For example, `app_title="LLM summary"` preserves capitalization in the Blocks panel
and in the suggested name for new notebooks. Pipeline notebook nodes use the same resolved title.

Template providers can set `hidden=True` on notebook assets returned from
`list_notebook_templates()`.

When `hidden` is `True`, the notebook template is omitted from the Blocks panel
but still remains available for pipeline templates that reference it.

Providers may discover and load templates from installed package data rather than
repository-relative files, using
`load_notebook_template()` / `load_pipeline_template()`.

## Pipeline template format

Pipeline templates are JSON objects with three required top-level arrays:

- `nodes`
- `edges`
- `layout`

Minimal shape:

```json
{
  "title": "Example pipeline",
  "documentation": "Optional markdown documentation",
  "nodes": [],
  "edges": [],
  "layout": []
}
```

### Nodes

Every node entry must define:

- `id`: unique template-local node key used by `layout` and `edges`
- `kind`: one of `notebook`, `constant`, `organizer`, `area`, `note`, or `dashboard`

Non-notebook nodes must also define `title`: a non-empty display title.

Additional fields depend on `kind`.

#### Notebook node

Notebook nodes reference a notebook template:

```json
{
  "id": "clean",
  "kind": "notebook",
  "template_ref": "builtin/clean_dataframe"
}
```

Notebook nodes must not define `title`. Their display title comes from the referenced template, independently of their
node ID or instantiation suffix. Starting with editor 2.5.0, legacy pipeline notebook `title` fields are rejected rather
than ignored. Remove them when updating pipeline definitions. Existing instantiated project titles are unchanged.

#### Constant node

Constant nodes expose a single synthetic output. Pipeline templates must define an explicit `artifact_name`, and `data_type` controls how the block is populated.

```json
{
  "id": "source",
  "kind": "constant",
  "title": "CSV upload",
  "artifact_name": "csv",
  "data_type": "file"
}
```

`artifact_name` and `data_type` may also be supplied as `ui.artifact_name` and `ui.data_type`, but providers should prefer the top-level fields. If both top-level and `ui` values are supplied, they must match.

Template providers may also pre-populate constant blocks with a `value` when the declared `data_type` is JSON-serializable:

```json
{
  "id": "threshold",
  "kind": "constant",
  "title": "Threshold",
  "artifact_name": "threshold",
  "data_type": "int",
  "value": 7
}
```

Pre-populated constant values are only supported for these `data_type` values:

- `int`
- `float`
- `bool`
- `str`
- `list`
- `dict`

The `value` must be valid JSON and must match the declared `data_type`. Pre-populated values are not supported for upload-backed or non-JSON types such as `file`, `pandas.DataFrame`, or `pandas.Series`.

In pipeline templates, constant node `id` values are only used as internal wiring keys for `layout` and `edges`. When the pipeline is instantiated, the created graph node ID for each constant is generated automatically and may differ from the template-local `id`.

Supported `data_type` values include:

- `int`
- `float`
- `bool`
- `str`
- `list`
- `dict`
- `pandas.DataFrame`
- `file`

#### Organizer node

Organizer nodes are passthrough routing blocks. Each configured organizer port creates:

- one input port named by `key`
- one output port named by `key`
- a UI label taken from `name`

Provider format:

```json
{
  "id": "fanout",
  "kind": "organizer",
  "title": "Fan-out",
  "ui": {
    "organizer_ports": [
      { "key": "train", "name": "Train", "data_type": "dataframe" },
      { "key": "test", "name": "Test", "data_type": "dataframe" }
    ]
  }
}
```

Organizer rules:

- `ui.organizer_ports` must be a list of objects
- each entry must define non-empty `key`, `name`, and `data_type`
- `key` values must be unique within the organizer
- edges connect to the organizer by `key`, not by `name`

#### Area node

Area nodes are visual-only grouping blocks. They have no inputs, outputs, or assets, so providers should not create edges to or from them.

Provider format:

```json
{
  "id": "ingestion_area",
  "kind": "area",
  "title": "Ingestion",
  "ui": {
    "title_position": "top-left",
    "area_color": "blue",
    "area_filled": true
  }
}
```

Supported `title_position` values:

- `top-left`
- `top-center`
- `top-right`
- `right-center`
- `bottom-right`
- `bottom-center`
- `bottom-left`
- `left-center`

Supported `area_color` values:

- `red`
- `orange`
- `yellow`
- `green`
- `blue`
- `purple`
- `white`
- `black`

`area_filled` is a boolean. When omitted, it defaults to `true`.

Note: the interactive UI lets users clear an area title later, but pipeline templates require a non-empty `title` field for every non-notebook node, including `area` nodes.

### Notes

A `note` has no ports. Set its Markdown text and optional palette color in `ui`, for example `{"text": "**Next steps**\n- Review inputs", "color": "mint"}`. Colors are `yellow` (default), `peach`, `coral`, `pink`, `lavender`, `blue`, `mint`, and `lime`.

### Layout

Each node must have a matching layout entry:

```json
{
  "node_id": "fanout",
  "x": 420,
  "y": 160
}
```

Layout rules:

- every node needs a matching `layout` row
- `node_id` must reference a node defined in `nodes`
- `x` and `y` must be integers; the editor snaps relative positions to its 20 px grid
- `area` and `note` rows must also define positive integer `w` and `h` for their rectangle size
- for `notebook`, `organizer`, `constant`, and `dashboard`, omit `w` and `h`; the editor sets their size

### Edges

Edges connect provider-defined ports:

```json
{
  "source_node": "source",
  "source_port": "csv",
  "target_node": "fanout",
  "target_port": "train"
}
```

Edge validation uses the effective interface for each node kind:

- notebook: parsed from the referenced notebook template
- constant: a single typed synthetic output
- organizer: synthetic input/output pairs from `ui.organizer_ports`
- area: no ports

### Complete example

```json
{
  "title": "Dataset review",
  "nodes": [
    {
      "id": "review_area",
      "kind": "area",
      "title": "Review",
      "ui": {
        "title_position": "top-left",
        "area_color": "purple",
        "area_filled": false
      }
    },
    {
      "id": "source",
      "kind": "constant",
      "title": "CSV upload",
      "artifact_name": "csv",
      "data_type": "file"
    },
    {
      "id": "fanout",
      "kind": "organizer",
      "title": "Fan-out",
      "ui": {
        "organizer_ports": [
          { "key": "raw", "name": "Raw", "data_type": "file" },
          { "key": "clean", "name": "Clean", "data_type": "dataframe" }
        ]
      }
    }
  ],
  "edges": [
    {
      "source_node": "source",
      "source_port": "csv",
      "target_node": "fanout",
      "target_port": "raw"
    }
  ],
  "layout": [
    { "node_id": "review_area", "x": 80, "y": 80, "w": 640, "h": 320 },
    { "node_id": "source", "x": 140, "y": 180 },
    { "node_id": "fanout", "x": 500, "y": 180 }
  ]
}
```
