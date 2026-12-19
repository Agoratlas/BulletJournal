# Notebook Authoring

## Required import

Import `artifacts` explicitly in the notebook source. A good place is
`with app.setup:` so every cell can reference it.

```python
with app.setup:
    from bulletjournal.runtime import artifacts
```

## Open in app view

Add `# bulletjournal: app_view` on its own line in the Marimo setup cell and save.
The next editor session opened from BulletJournal starts in app view. Use the
pencil button to switch to code. Remove the comment and save to restore the code
view default for new sessions.

## Supported patterns

```python
count = artifacts.pull(name='count', data_type=int, default=10)
frame = artifacts.pull(name='frame', data_type=pd.DataFrame)

artifacts.push(result, name='summary', data_type=str)
artifacts.push(df, name='clean_df', data_type=pd.DataFrame)

with artifacts.push_file(name='plot', extension='.png') as path:
    plt.savefig(path)
```

## Typed datasets

Use `bulletjournal.datasets.Dataset` for a described table, or an installed
provider class when the notebook needs its guarantees. Dataset ports accept
registered classes, import aliases, qualified names, or canonical literal names.

```python
with app.setup:
    from bulletjournal.runtime import artifacts
    from bulletjournal.datasets import Dataset

readings = artifacts.pull(name='readings', data_type=Dataset)
frame = readings.df.copy()
filtered = frame.loc[frame['value'].notna()]
artifacts.push(readings.with_df(filtered), name='readings', data_type=Dataset)
```

Use `metadata` for arbitrary JSON data at dataset or column scope. This example
works with the editor alone:

```python
from bulletjournal.datasets import Column, Dataset

readings = Dataset(
    frame,
    primary_key='reading_id',
    columns={
        'reading_id': Column(str, required=True, nullable=False,
                             annotations={'metadata': {'domain': 'example:reading'}}),
        'value': Column(float, annotations={'metadata': {'unit': 'degrees Celsius'}}),
    },
    annotations={'metadata': {'row_description': 'One reading per sensor.'}},
)
```

Every other annotation key needs an installed [dataset provider](ARCHITECTURE.md#dataset-providers).
The provider defines typed values, applicability and validation. For example,
with the `Measure` provider from that guide:

```python
from sensors.datasets import Measure

measured = readings.with_df(readings.df, column_updates={
    'value': Column(float, annotations=[Measure(unit='degrees Celsius')]),
})
for name in measured.search_columns(annotation=Measure):
    print(name, measured.columns[name].annotation(Measure).unit)

temperature = measured.require_column(
    annotation=Measure, where=lambda measure: measure.unit == 'degrees Celsius',
)
measured = measured.with_annotations(selected_measure=temperature)
```

`search_columns` returns physical names in frame order. The optional `where`
predicate only sees instances of the requested class. `require_column` raises
unless exactly one name matches, or you pass a matching `column=` explicitly.
`column.annotation(Measure)` raises when absent. A column can have several
different annotations, each key at most once. Keyed input such as
`{'measure': {'unit': 'degrees Celsius'}}` reconstructs the same typed value.
The `annotations` mappings are read-only; `describe()` returns a detached JSON
description suitable for inspection or export.

The class schema lists its possible columns. The instance description and Parquet
metadata describe only physical columns. `with_df` preserves the subtype, primary
key and descriptors for retained columns, even when a row filter returns no rows.
Dropping a column discards its descriptor; adding the same name later uses its
class default or dtype inference. Use `column_updates` for complete replacements
and `column.with_annotations(...)` or `dataset.with_annotations(...)` to replace
individual top-level values in full. Dataset annotation updates share the frame.
Ambiguous object and nested columns need explicit `Column` specifications.
Copy a shared frame before editing it. Construction checks descriptions and bindings;
publishing and loading fully validate current row values through the Parquet codec.

An ancestor output connected to a narrower dataset input is conditional: the
actual wrapper must satisfy that input at runtime. Matching column names alone
does not change a dataset's concrete type. Manually creating such a connection
requires a one-time confirmation before saving; cancelling creates no edge.
Pipeline template connections are trusted and conditional edges do not generate
validation warnings. Incompatible connections remain blocked.
DataFrame uploads remain ordinary
tables; use an explicit conversion notebook to create a typed dataset.

`write_dataset` and `read_dataset` preserve the description in Parquet metadata.
Original Parquet downloads retain it; CSV and pandas-only exports may not.
Nonempty datasets need at least one physical column for Parquet publication;
zero-column nonempty frames are rejected rather than silently losing their rows.

## Capturing files

Use `files.capture(...)` to preserve a file before its temporary directory closes,
then publish the captured value at the top level of the cell:

```python
from bulletjournal.runtime import artifacts, files

with tempfile.TemporaryDirectory() as _tmp:
    _path = Path(_tmp) / 'plot.png'
    figure.savefig(_path)
    plot = files.capture(_path)

artifacts.push_file(plot, name='plot')
```

Capture does not declare or publish an output, so it can be used inside helpers,
loops, and contexts. It returns a `files.FileSnapshot` with a read-only `path`,
`extension`, and `size_bytes`. The snapshot owns its temporary copy and keeps it
alive while referenced, independently of the original file. Capturing an existing
snapshot reuses it. Supply `extension='.svg'` when the source has no useful suffix.

`artifacts.push_file(path, name='plot')` also accepts an existing path directly.
Both forms preserve the extension for downstream `artifacts.pull_file(...)` calls.

## Runtime helpers

Notebook code can also access the active node and project ids through
`bulletjournal.runtime`:

```python
with app.setup:
    from bulletjournal.runtime import artifacts, get_node_id, get_project_id


node_id = get_node_id()
project_id = get_project_id()
```

These helpers only work while the notebook is running inside an active
BulletJournal runtime context.

## Parser rules

- artifact calls must be direct top-level calls
- no aliasing, wrappers, loops, or conditionals around artifact declarations
- names and descriptions must be literals
- unsupported type expressions normalize to `object` with a warning
- runtime declarations must match the parsed contract exactly; dataset values may
  be instances of the declared class or its subclasses

## Rejected examples

These patterns are intentionally invalid:

```python
puller = artifacts.pull
count = puller(name='count', data_type=int)
```

```python
if enabled:
    artifacts.push(result, name='summary', data_type=str)
```

```python
artifacts.push(result, name=dynamic_name, data_type=str)
```

## Docs extraction

The first Markdown-style Marimo cell is used as the notebook documentation in the graph view.

## Interactive caveat

Interactive `Edit & Run` artifacts are marked with heuristic lineage.

## Stale behavior

- if an upstream artifact is stale and the run proceeds with `use_stale`, the downstream outputs are persisted as `stale`
- if a notebook source changes, its existing outputs are marked stale
- if port changes remove graph edges, a durable warning is stored in backend validation issues
- changing only a port's type retains its edges and updates compatibility
  diagnostics; removing or renaming the port removes its attached edges

## Standalone execution

You can also run a notebook directly as a Python script from inside an
BulletJournal project root:

```python
if __name__ == '__main__':
    from bulletjournal.runtime.standalone import run_notebook_app

    run_notebook_app(app, __file__)
```

This preserves `artifacts.pull(...)` and `artifacts.push(...)` behavior
without going through the BulletJournal server.
