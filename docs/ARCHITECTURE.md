# Architecture

BulletJournal is a single-project application and is split into these layers:

- `bulletjournal.domain`: enums, models, hashing, graph rules
- `bulletjournal.datasets`: immutable table descriptions, structural validation,
  installed type discovery and the typed Parquet codec
- `bulletjournal.storage`: project filesystem, object store, SQLite state
- `bulletjournal.parser`: AST notebook interface extraction
- `bulletjournal.runtime`: notebook runtime SDK for artifact I/O and runtime context helpers
- `bulletjournal.execution`: worker manifests, notebook execution, Marimo sessions
- `bulletjournal.services`: project, graph, artifact, run, checkpoint orchestration
- `bulletjournal.api`: REST, SSE, and bundled frontend serving
- `bulletjournal.cli`: local commands for init/start/dev/doctor/rebuild/import/export

Key architectural rules:

- project root is the persistence boundary
- one server process is bound to one project root at startup
- SQLite is authoritative for mutable execution metadata
- `pyproject.toml` and `uv.lock` are authoritative for project environments
- artifact payloads are content-addressed on disk
- runs happen in subprocesses, never inside the API server process
- notebook interfaces are parsed from source, not declared separately
- runtime artifact pushes are validated against the parsed interface before persistence
- graph persistence is snapshot-oriented; callers should treat `graph/` as one atomic unit
- restore/delete flows must reconcile SQLite state with the current graph and notebook set
- SSE is an in-memory notification layer, not the source of truth; clients must recover from `stream.reset` by refetching snapshot state
- editor sessions are proxied back through the main app origin
- templates can be discovered from installed provider packages

## Dataset providers

Dataset providers register lightweight classes through `bulletjournal.datasets`
entry points. The same registry supplies parser/runtime type resolution and the
client compatibility catalog. Provider semantics remain installed Python hooks;
descriptions contain JSON data, never executable validators.

For example, declare an entry point in the provider's `pyproject.toml`:

```toml
[project.entry-points."bulletjournal.datasets"]
sensors = "sensors.datasets:load"
```

In `sensors/datasets.py`, define the models and register their stable JSON keys:

```python
from bulletjournal.datasets import (
    AnnotationRules, AnnotationValue, DatasetValidationError, register_annotation_rules,
)

class Measure(AnnotationValue):
    key = 'measure'
    unit: str

def validate_description(dataset):
    selected = dataset.annotations.get('selected_measure')
    if selected is not None:
        dataset.require_column(annotation=Measure, column=selected)

def validate_values(dataset):
    for name in dataset.search_columns(annotation=Measure):
        if dataset.df[name].isna().all() and len(dataset.df):
            raise DatasetValidationError('No readings available', column=name)

def load():
    register_annotation_rules('sensors', AnnotationRules(
        dataset_annotations={'selected_measure': str | None},
        column_annotations={'measure': Measure},
        validate_description=validate_description,
        validate_values=validate_values,
        column_bindings=('selected_measure',),
    ))
    return ()  # Or return the provider's Dataset subclasses.
```

Dataset and column keys have separate namespaces. Identical registration is
idempotent; conflicting definitions fail. Both scopes reserve `metadata` for
opaque JSON. Keep imports lightweight. Class schemas can use typed column
declarations and typed or scalar dataset defaults before `load()` runs. Keyed
JSON input needs the registered types. Readers need the provider even for a
plain `Dataset` carrying its annotations.

`AnnotationValue` is a strict, frozen Pydantic v2 model with extra fields
forbidden. Attaching an instance revalidates it, including updates made with
`model_copy()`. Use tuples for ordered inputs. For mapping fields, copy and freeze
their values in a validator and provide a JSON serializer. Model serializers
control the JSON shape, including any distinction between omitted fields and
explicit nulls. UUIDs and string enums serialize as strings; tuples become
arrays. Preserve physical column order and use arrays for meaningful order
inside annotations: object keys are sorted for deterministic storage.

Provider checks run on every dataset. Keep description checks independent of
row count. `with_df()` clears physical names listed in `column_bindings` to
`None` when their columns disappear. Dataset subclasses can add their own
`validate_description()` and `validate_semantics()` hooks; inherited hooks run
base first. Full validation checks structural values, provider rules, then
class semantics. Reading rejects missing dataset annotations that construction
would otherwise silently supply.

A dataset stores one complete Parquet payload with its effective description in
file metadata. The object store hashes those bytes and retains the existing
version, lease, garbage collection and lineage lifecycle. The codec owns one full
validation pass per write/read; runtime layers separately enforce declared versus
concrete type contracts. Table previews use the wrapper's `.df`, while downloads
of the original Parquet preserve its description.
