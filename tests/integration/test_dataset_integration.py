from __future__ import annotations

import ast
import io
import json
import sys
from types import ModuleType, SimpleNamespace
from uuid import UUID, uuid4

import pandas as pd
import pyarrow.parquet as pq
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from bulletjournal.api.app import create_app
from bulletjournal.api.routes.artifacts import router as artifacts_router
from bulletjournal.api.routes.project import router
from bulletjournal.datasets import (
    AnnotationRules,
    AnnotationValue,
    Column,
    Dataset,
    DatasetValidationError,
    Schema,
    register_annotation_rules,
    register_dataset_type,
    registry,
    write_dataset,
)
from bulletjournal.datasets.codec import METADATA_KEY
from bulletjournal.domain.enums import ArtifactRole, LineageMode, NodeKind
from bulletjournal.domain.models import Edge, GraphData, Node, NotebookInterface, Port
from bulletjournal.domain.type_system import normalize_type_expr, type_catalog, type_compatibility, types_compatible
from bulletjournal.parser.interface_parser import parse_notebook_interface
from bulletjournal.runtime import artifacts
from bulletjournal.runtime.context import _RUNTIME_CONTEXT, Binding, RuntimeContext
from bulletjournal.runtime.serializers import deserialize_value, serialize_value
from bulletjournal.services.artifact_service import ArtifactService
from bulletjournal.services.asset_prepare_service import AssetPrepareService
from bulletjournal.services.graph_service import GraphService
from bulletjournal.services.notebook_service import NotebookService
from bulletjournal.services.project_service import ProjectService
from bulletjournal.services.template_service import TemplateService
from bulletjournal.storage.project_fs import init_project_root


@register_dataset_type
class IntegrationDocuments(Dataset):
    schema = Schema(columns={'text': Column(str, required=True)})


@register_dataset_type
class IntegrationPosts(IntegrationDocuments):
    schema = Schema(columns={'post_id': Column(str, required=True)}, primary_key='post_id')


@register_dataset_type
class IntegrationUsers(IntegrationDocuments):
    schema = Schema(columns={'user_id': Column(str, required=True)}, primary_key='user_id')


class IntegrationMeasure(AnnotationValue):
    key = 'integration_measure'
    unit: str
    inputs: tuple[str, ...]


@register_dataset_type
class IntegrationRecords(Dataset):
    schema = Schema(
        columns={
            'record_id': Column(str, required=True, nullable=False),
            'owner_id': Column(str),
            'reading_count': Column(
                int, annotations=[IntegrationMeasure(unit='readings', inputs=('record_id', 'owner_id'))]
            ),
            'text': Column(str),
        },
        primary_key='record_id',
    )


def _posts():
    return IntegrationPosts(
        pd.DataFrame(
            {'post_id': pd.Series(['a', 'b'], dtype='string'), 'text': pd.Series(['hello', 'world'], dtype='string')}
        )
    )


@pytest.fixture
def constant_client(tmp_path, monkeypatch):
    monkeypatch.setattr('bulletjournal.services.template_service.discover_template_providers', lambda: [])
    app = create_app(project_path=init_project_root(tmp_path / 'project').root)
    with TestClient(app) as client:

        def add_constant(data_type, node_id='constant'):
            snapshot = client.get('/api/v1/project/snapshot').json()
            response = client.patch(
                '/api/v1/graph',
                json={
                    'graph_version': snapshot['graph']['meta']['graph_version'],
                    'operations': [{'type': 'add_constant_node', 'node_id': node_id, 'data_type': data_type}],
                },
            )
            assert response.status_code == 200, response.text
            return client

        yield add_constant


def test_constant_upload_preserves_unicode_filename_and_accepts_legacy_header(constant_client):
    client = constant_client('file')
    filename = 'résumé + 100% 日本語 🚀.txt'
    upload_url = '/api/v1/constants/constant/upload'
    artifact_url = '/api/v1/artifacts/constant/value'
    response = client.post(
        upload_url, params={'filename': filename}, headers={'X-Filename': 'fallback.bin'}, content=b'hello'
    )
    assert response.status_code == 200, response.text
    assert client.get(artifact_url).json()['preview']['original_filename'] == filename
    assert client.get(f'{artifact_url}/download').content == b'hello'

    response = client.post(upload_url, headers={'X-Filename': 'legacy%20name.txt'}, content=b'hello')
    assert response.status_code == 200, response.text
    assert client.get(artifact_url).json()['preview']['original_filename'] == 'legacy%20name.txt'


def test_dataset_constant_upload_preserves_concrete_type_metadata_and_bytes(constant_client):
    client = constant_client('Dataset')
    dataset = IntegrationPosts(_posts().df, annotations={'metadata': {'label': 'Été 日本語'}})
    encoded = io.BytesIO()
    write_dataset(dataset, encoded)
    table = pq.read_table(io.BytesIO(encoded.getvalue()))
    uploaded = io.BytesIO()
    pq.write_table(table.replace_schema_metadata({**table.schema.metadata, b'extra': b'keep me'}), uploaded)
    constant_client('file', 'plain_file')
    plain_upload = client.post(
        '/api/v1/constants/plain_file/upload', params={'filename': 'ordinary-file.parquet'}, content=uploaded.getvalue()
    )
    assert plain_upload.status_code == 200, plain_upload.text

    upload_url = '/api/v1/constants/constant/upload'
    artifact_url = '/api/v1/artifacts/constant/value'
    params = {'filename': 'publications.parquet', 'dataframe_format': 'parquet'}
    response = client.post(upload_url, params=params, content=uploaded.getvalue())
    assert response.status_code == 200, response.text
    artifact = client.get(artifact_url).json()
    assert artifact['data_type'] == 'IntegrationPosts'
    assert artifact['storage_kind'] == 'parquet'
    assert artifact['preview']['description'] == dataset.describe()
    assert artifact['preview']['original_filename'] == params['filename']
    assert client.get(f'{artifact_url}/download').content == uploaded.getvalue()
    plain_artifact = client.get('/api/v1/artifacts/plain_file/value').json()
    assert plain_artifact['artifact_hash'] == artifact['artifact_hash']
    assert plain_artifact['data_type'] == 'file'
    assert plain_artifact['preview']['original_filename'] == 'ordinary-file.parquet'
    retry = client.post(upload_url, params=params, content=uploaded.getvalue())
    assert retry.status_code == 200, retry.text
    assert client.get(artifact_url).json() == artifact
    assert client.get('/api/v1/constants/constant/value').status_code == 400
    assert client.post('/api/v1/constants/constant/value', json={'value': {}}).status_code == 400

    plain = io.BytesIO()
    dataset.df.to_parquet(plain)
    unknown = io.BytesIO()
    description = {**dataset.describe(), 'type': 'MissingDatasetProvider'}
    pq.write_table(table.replace_schema_metadata({METADATA_KEY: json.dumps(description).encode()}), unknown)
    for invalid, message in [
        (plain.getvalue(), 'plain table'),
        (unknown.getvalue(), 'MissingDatasetProvider'),
        (b'not a parquet file', 'Failed to import Dataset'),
    ]:
        response = client.post(upload_url, params=params, content=invalid)
        assert response.status_code == 400, response.text
        assert message in response.text
        assert client.get(artifact_url).json() == artifact

    checkpoint = client.post('/api/v1/checkpoints')
    assert checkpoint.status_code == 200, checkpoint.text
    assert client.post('/api/v1/constants/constant/value', json={'clear': True}).status_code == 200
    checkpoint_id = checkpoint.json()['checkpoint_id']
    restored = client.post(f'/api/v1/checkpoints/{checkpoint_id}/restore')
    assert restored.status_code == 200, restored.text
    artifact_after_restore = client.get(artifact_url).json()
    assert artifact_after_restore['data_type'] == artifact['data_type']
    assert artifact_after_restore['preview'] == artifact['preview']
    assert client.get(f'{artifact_url}/download').content == uploaded.getvalue()


def test_dataset_constant_upload_rejects_incompatible_subtype(constant_client):
    client = constant_client('IntegrationUsers')
    uploaded = io.BytesIO()
    write_dataset(_posts(), uploaded)
    response = client.post(
        '/api/v1/constants/constant/upload?dataframe_format=parquet',
        headers={'X-Filename': 'posts.parquet'},
        content=uploaded.getvalue(),
    )
    assert response.status_code == 400, response.text
    assert 'IntegrationPosts' in response.text and 'IntegrationUsers' in response.text
    assert client.get('/api/v1/artifacts/constant/value').json()['state'] == 'pending'


def _producer(tmp_path, declaration='IntegrationDocuments'):
    return RuntimeContext(
        project_root=init_project_root(tmp_path / 'project').root,
        node_id='producer',
        run_id='dataset-producer',
        source_hash='producer-hash',
        lineage_mode=LineageMode.MANAGED,
        bindings={},
        outputs={'documents': Port(name='documents', data_type=declaration, role=ArtifactRole.OUTPUT, kind='value')},
    )


def test_dataset_compatibility_and_catalog():
    assert type_compatibility('IntegrationPosts', 'IntegrationDocuments') == 'guaranteed'
    assert type_compatibility('IntegrationDocuments', 'IntegrationPosts') == 'conditional'
    assert types_compatible('IntegrationDocuments', 'IntegrationPosts')
    assert type_compatibility('IntegrationUsers', 'IntegrationPosts') == 'incompatible'
    assert type_compatibility('object', 'Dataset') == 'incompatible'
    assert type_compatibility('pandas.DataFrame', 'Dataset') == 'incompatible'
    entry = next(item for item in type_catalog() if item['id'] == 'IntegrationPosts')
    assert entry['tabular'] is True
    assert set(entry['ancestors']) == {'Dataset', 'IntegrationDocuments'}
    assert entry['compatibility']['IntegrationDocuments'] == 'guaranteed'


def test_registered_dataset_preserves_typed_annotations_and_json_preview(monkeypatch):
    monkeypatch.setattr(registry, '_rules', dict(registry._rules))
    register_annotation_rules(
        'integration',
        AnnotationRules(
            dataset_annotations={'integration_id': UUID},
            column_annotations={'integration_measure': IntegrationMeasure},
            validate_description=lambda dataset: None,
            validate_values=lambda dataset: None,
        ),
    )
    assert any(entry['id'] == 'Dataset' for entry in type_catalog())
    assert any(entry['id'] == 'IntegrationRecords' for entry in type_catalog())
    frame = pd.DataFrame(
        {
            'record_id': pd.Series(['r1', 'r2'], dtype='string'),
            'owner_id': pd.Series(['u1', 'u2'], dtype='string'),
            'reading_count': pd.Series([1, 2], dtype='Int64'),
        }
    )
    identifier = uuid4()
    records = IntegrationRecords(
        frame,
        annotations={'integration_id': identifier},
        columns={
            'record_id': IntegrationRecords.schema.columns['record_id'].with_annotations(
                metadata={'domain': 'example:record'}
            ),
            'owner_id': IntegrationRecords.schema.columns['owner_id'].with_annotations(
                metadata={'domain': 'example:owner'}
            ),
        },
    )
    assert 'text' not in records.df.columns
    encoded = serialize_value(records, Dataset)
    assert encoded['data_type'] == 'IntegrationRecords'
    preview = json.loads(json.dumps(encoded['preview'], allow_nan=False))['description']
    stored = pq.ParquetFile(io.BytesIO(encoded['bytes'])).schema_arrow.metadata[METADATA_KEY]
    assert preview == json.loads(stored) == records.describe()
    assert preview['annotations']['integration_id'] == str(identifier)
    restored = deserialize_value(encoded['bytes'], 'IntegrationRecords')
    assert type(restored) is IntegrationRecords
    assert restored.annotations['integration_id'] == identifier
    assert restored.columns['record_id'].annotations['metadata']['domain'] == 'example:record'
    assert restored.columns['owner_id'].annotations['metadata']['domain'] == 'example:owner'
    assert restored.columns['reading_count'].annotation(IntegrationMeasure).unit == 'readings'
    assert 'text' not in restored.df.columns
    assert type_compatibility('IntegrationRecords', 'Dataset') == 'guaranteed'


@pytest.mark.parametrize(
    'expression,imports',
    [
        ('IntegrationPosts', {}),
        ('"IntegrationPosts"', {}),
        ('PostsAlias', {'PostsAlias': f'{__name__}.IntegrationPosts'}),
        ('provider.IntegrationPosts', {'provider': __name__}),
        ('bulletjournal.datasets.Dataset', {}),
    ],
)
def test_static_dataset_types(expression, imports):
    expected = 'Dataset' if expression.endswith('.Dataset') else 'IntegrationPosts'
    assert normalize_type_expr(ast.parse(expression, mode='eval').body, imports) == (expected, False)


@pytest.mark.parametrize(
    'expression,imports',
    [
        ('PostsAlias', {'PostsAlias': 'example_provider.datasets.IntegrationPosts'}),
        ('provider.IntegrationPosts', {'provider': 'example_provider.datasets'}),
        ('example_provider.datasets.IntegrationPosts', {}),
    ],
)
def test_static_dataset_types_resolve_arbitrary_provider_reexports(monkeypatch, expression, imports):
    public_module = ModuleType('example_provider.datasets')
    public_module.IntegrationPosts = IntegrationPosts
    monkeypatch.setitem(sys.modules, public_module.__name__, public_module)

    assert normalize_type_expr(ast.parse(expression, mode='eval').body, imports) == ('IntegrationPosts', False)


def test_static_dataset_types_do_not_execute_module_attribute_hooks(monkeypatch):
    public_module = ModuleType('example_provider.datasets')

    def forbidden_import(name):
        raise AssertionError(f'Parser must not execute a module attribute hook for {name}')

    public_module.__getattr__ = forbidden_import
    monkeypatch.setitem(sys.modules, public_module.__name__, public_module)

    expression = ast.parse('provider.IntegrationPosts', mode='eval').body
    assert normalize_type_expr(expression, {'provider': public_module.__name__}) == ('object', True)


def test_parser_resolves_dataset_import_alias_without_executing_source(tmp_path):
    source = tmp_path / 'notebook.py'
    source.write_text(f"""import marimo
from bulletjournal.runtime import artifacts
app = marimo.App()
@app.cell
def _():
    from {__name__} import IntegrationPosts as PostsAlias
    raise RuntimeError("must never execute")
    artifacts.push(None, name="posts", data_type=PostsAlias)
    return
""")
    interface = parse_notebook_interface(source, 'producer')
    assert interface.outputs[0].data_type == 'IntegrationPosts'
    assert not any(issue.code == 'unknown_type' for issue in interface.issues)


@pytest.mark.parametrize('declared_type', ['object', 'IntegrationDocuments', IntegrationDocuments])
def test_dataset_codec_dispatch_even_through_object_and_single_validation(monkeypatch, declared_type):
    value = _posts()
    calls = []

    def counted(self):
        calls.append(type(self).__name__)

    monkeypatch.setattr(IntegrationPosts, 'validate_semantics', counted, raising=False)
    serialized = serialize_value(value, declared_type)
    assert serialized['data_type'] == 'IntegrationPosts'
    assert serialized['bytes'].startswith(b'PAR1')
    assert serialized['preview']['description']['type'] == 'IntegrationPosts'
    assert calls == ['IntegrationPosts']
    restored = deserialize_value(serialized['bytes'], serialized['data_type'])
    assert type(restored) is IntegrationPosts
    assert calls == ['IntegrationPosts', 'IntegrationPosts']


def test_runtime_preserves_concrete_type_and_conditional_pull(tmp_path):
    producer = _producer(tmp_path)
    token = _RUNTIME_CONTEXT.set(producer)
    try:
        artifacts.push(_posts(), name='documents', data_type=IntegrationDocuments)
    finally:
        _RUNTIME_CONTEXT.reset(token)
    head = producer.db.get_artifact_head('producer', 'documents')
    assert head['data_type'] == 'IntegrationPosts'
    assert head['tabular'] is True
    with producer.db._connection() as connection:
        version = connection.execute(
            'SELECT ao.data_type FROM artifact_versions av JOIN objects ao ON ao.artifact_hash = av.artifact_hash '
            'WHERE av.version_id = ?',
            (head['current_version_id'],),
        ).fetchone()
    assert version['data_type'] == 'IntegrationPosts'
    consumer = RuntimeContext(
        project_root=producer.project_root,
        node_id='consumer',
        run_id='dataset-consumer',
        source_hash='consumer-hash',
        lineage_mode=LineageMode.MANAGED,
        outputs={},
        bindings={'posts': Binding(source_node='producer', source_artifact='documents', data_type='IntegrationPosts')},
    )
    token = _RUNTIME_CONTEXT.set(consumer)
    try:
        assert type(artifacts.pull(name='posts', data_type=IntegrationPosts)) is IntegrationPosts
        with pytest.raises(TypeError, match='contract mismatch'):
            artifacts.pull(name='posts', data_type=IntegrationDocuments)
    finally:
        _RUNTIME_CONTEXT.reset(token)


def test_conditional_pull_does_not_reclassify_and_invalid_publish_keeps_head(tmp_path):
    producer = _producer(tmp_path)
    producer.finalize_value_push(
        name='documents', value=_posts(), data_type='IntegrationDocuments', role=ArtifactRole.OUTPUT
    )
    original = producer.db.get_artifact_head('producer', 'documents')['current_version_id']
    invalid = _posts()
    invalid.df.loc[1, 'post_id'] = 'a'
    with pytest.raises(DatasetValidationError):
        producer.finalize_value_push(
            name='documents', value=invalid, data_type='IntegrationDocuments', role=ArtifactRole.OUTPUT
        )
    assert producer.db.get_artifact_head('producer', 'documents')['current_version_id'] == original
    generic = IntegrationDocuments(_posts().df, columns={'post_id': Column(str)})
    producer.finalize_value_push(
        name='documents', value=generic, data_type='IntegrationDocuments', role=ArtifactRole.OUTPUT
    )
    consumer = RuntimeContext(
        project_root=producer.project_root,
        node_id='consumer',
        run_id='generic-consumer',
        source_hash='consumer-hash',
        lineage_mode=LineageMode.MANAGED,
        outputs={},
        bindings={'posts': Binding(source_node='producer', source_artifact='documents', data_type='IntegrationPosts')},
    )
    with pytest.raises(TypeError, match=r'IntegrationPosts.*IntegrationDocuments'):
        consumer.resolve_pull('posts')


def test_dataset_viewer_and_tabular_downloads(tmp_path):
    producer = _producer(tmp_path)
    producer.finalize_value_push(
        name='documents', value=_posts(), data_type='IntegrationDocuments', role=ArtifactRole.OUTPUT
    )
    project = SimpleNamespace(state_db=producer.db, object_store=producer.object_store)
    project_service = SimpleNamespace(require_project=lambda: project, get_node=lambda node: {'id': node})
    prepare = AssetPrepareService(project_service)
    result = prepare.prepare_artifact_dataframe(
        'producer', 'documents', artifact_version_id=None, modifier_overrides={}, transient_modifiers={}
    )
    assert result['payloads']['table']['rows_total'] == 2
    head = producer.db.get_artifact_head('producer', 'documents')
    csv = ArtifactService(project_service)._download_dataframe_csv(project, head)
    assert b'hello' in csv['content']
    payload = prepare.download_dataframe_preview(
        'producer', 'documents', version_id=None, modifier_overrides={}, artifact=True
    )
    assert pd.read_parquet(io.BytesIO(payload)).shape == (2, 2)
    app = FastAPI()
    app.include_router(artifacts_router)
    app.state.container = SimpleNamespace(
        project_service=project_service,
        asset_prepare_service=prepare,
        artifact_service=ArtifactService(project_service),
    )
    client = TestClient(app)
    metadata = client.get('/artifacts/producer/documents').json()
    assert metadata['data_type'] == 'IntegrationPosts'
    assert metadata['tabular'] is True
    assert metadata['preview']['description']['type'] == 'IntegrationPosts'
    viewed = client.post('/artifacts/producer/documents/prepare', json={})
    assert viewed.status_code == 200
    assert viewed.json()['payloads']['table']['rows_total'] == 2
    original = client.get('/artifacts/producer/documents/download?format=parquet')
    assert original.status_code == 200
    assert type(deserialize_value(original.content, 'IntegrationPosts')) is IntegrationPosts
    csv = client.get('/artifacts/producer/documents/download?format=csv')
    assert csv.status_code == 200
    assert b'hello' in csv.content
    xlsx = client.get('/artifacts/producer/documents/download?format=xlsx')
    assert xlsx.status_code == 200
    assert pd.read_excel(io.BytesIO(xlsx.content)).shape == (2, 2)
    preview = client.post('/artifacts/producer/documents/preview/download', json={})
    assert preview.status_code == 200
    assert pd.read_parquet(io.BytesIO(preview.content)).shape == (2, 2)


def test_types_api_catalog():
    app = FastAPI()
    app.include_router(router)
    app.state.container = SimpleNamespace(project_service=SimpleNamespace(installed_type_catalog=type_catalog))
    response = TestClient(app).get('/types')
    assert response.status_code == 200
    assert next(item for item in response.json() if item['id'] == 'Dataset')['tabular'] is True


def _source(output_type, input_type=None):
    declaration = (
        f'    value = artifacts.pull(name="input", data_type="{input_type}")\n' if input_type else '    value = None\n'
    )
    return (
        'import marimo\nfrom bulletjournal.runtime import artifacts\napp = marimo.App()\n'
        '@app.cell\ndef _():\n'
        + declaration
        + f'    artifacts.push(value, name="output", data_type="{output_type}")\n    return\n'
    )


def test_notebook_type_changes_retain_edges_and_recompute_diagnostics(tmp_path):
    events = SimpleNamespace(publish=lambda *args, **kwargs: None)
    project = ProjectService(events, TemplateService())
    project.open_project(init_project_root(tmp_path / 'project').root)
    project.watcher.stop()
    graph_service = GraphService(project)

    def apply(operations):
        return graph_service.apply_operations(int(project.graph().meta['graph_version']), operations)

    apply(
        [
            {'type': 'add_notebook_node', 'node_id': 'producer', 'title': 'Producer'},
            {'type': 'add_notebook_node', 'node_id': 'consumer', 'title': 'Consumer'},
        ]
    )
    notebooks = NotebookService(project)
    notebooks.update_notebook_source('producer', _source('IntegrationDocuments'))
    notebooks.update_notebook_source('consumer', _source('IntegrationPosts', 'IntegrationPosts'))
    apply(
        [
            {
                'type': 'add_edge',
                'source_node': 'producer',
                'source_port': 'output',
                'target_node': 'consumer',
                'target_port': 'input',
            }
        ]
    )
    assert not any(issue['code'].endswith('_edge_types') for issue in project.validation_issues())
    edge_id = project.graph().edges[0].id
    notebooks.update_notebook_source('producer', _source('IntegrationUsers'))
    assert project.graph().edges[0].id == edge_id
    assert any(issue['code'] == 'incompatible_edge_types' for issue in project.validation_issues())
    notebooks.update_notebook_source('consumer', _source('IntegrationPosts', 'IntegrationUsers'))
    assert project.graph().edges[0].id == edge_id
    assert not any(issue['code'].endswith('_edge_types') for issue in project.validation_issues())
    notebooks.update_notebook_source('producer', _source('IntegrationUsers').replace('name="output"', 'name="renamed"'))
    assert project.graph().edges == []


def test_organizer_type_changes_retain_both_edges_and_stale_dependents():
    organizer = Node(
        id='organizer',
        kind=NodeKind.ORGANIZER,
        title='Organizer',
        ui={'organizer_ports': [{'key': 'table', 'name': 'Table', 'data_type': 'IntegrationDocuments'}]},
    )
    graph = GraphData(
        meta={},
        nodes=[organizer],
        edges=[
            Edge(
                id='incoming',
                source_node='producer',
                source_port='output',
                target_node='organizer',
                target_port='table',
            ),
            Edge(
                id='outgoing', source_node='organizer', source_port='table', target_node='consumer', target_port='input'
            ),
        ],
        layout=[],
    )
    service = GraphService(SimpleNamespace())
    stale = service._update_organizer_ports(
        graph,
        {
            'node_id': 'organizer',
            'ports': [{'key': 'table', 'name': 'Table', 'data_type': 'IntegrationUsers'}],
        },
    )
    assert stale == ['consumer']
    assert [edge.id for edge in graph.edges] == ['incoming', 'outgoing']
    assert service._update_organizer_ports(graph, {'node_id': 'organizer', 'ports': []}) == ['consumer']
    assert graph.edges == []


def test_standalone_bindings_preserve_requested_type_through_organizer():
    from bulletjournal.runtime.standalone import _bindings_for_interface

    graph = GraphData(
        meta={},
        nodes=[Node(id='organizer', kind=NodeKind.ORGANIZER, title='Organizer')],
        edges=[
            Edge(
                id='incoming',
                source_node='producer',
                source_port='output',
                target_node='organizer',
                target_port='table',
            ),
            Edge(
                id='outgoing', source_node='organizer', source_port='table', target_node='consumer', target_port='input'
            ),
        ],
        layout=[],
    )
    interface = NotebookInterface(
        node_id='consumer', source_hash='hash', inputs=[Port(name='input', data_type='IntegrationPosts')]
    )
    binding = _bindings_for_interface(graph, interface)['input']
    assert (binding.source_node, binding.source_artifact, binding.data_type) == (
        'producer',
        'output',
        'IntegrationPosts',
    )
