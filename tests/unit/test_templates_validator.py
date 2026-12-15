from __future__ import annotations

import json
from pathlib import Path

import pytest

import bulletjournal.templates.validator as validator
from bulletjournal.domain.enums import ArtifactRole, ValidationSeverity
from bulletjournal.domain.errors import GraphValidationError
from bulletjournal.domain.models import NotebookInterface, Port
from bulletjournal.parser.validation import build_issue


def _write_json(path: Path, payload) -> None:
    path.write_text(json.dumps(payload), encoding='utf-8')


def _interface(
    node_id: str,
    *,
    inputs: list[Port] | None = None,
    outputs: list[Port] | None = None,
    issues=None,
) -> NotebookInterface:
    return NotebookInterface(
        node_id=node_id,
        source_hash='hash',
        inputs=inputs or [],
        outputs=outputs or [],
        issues=issues or [],
    )


def test_validate_template_handles_python_templates_and_unknown_suffix(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    notebook = tmp_path / 'template.py'
    notebook.write_text('', encoding='utf-8')
    issue = build_issue(
        node_id='template',
        severity=ValidationSeverity.ERROR,
        code='bad_template',
        message='Broken template.',
    )

    monkeypatch.setattr(
        validator, 'parse_notebook_interface', lambda path, node_id: _interface(node_id, issues=[issue])
    )
    monkeypatch.setattr(validator, 'validate_rewritable_marimo_app_definition', lambda source_text: None)

    assert validator.validate_template(notebook) == [issue.to_dict()]

    unsupported = validator.validate_template(tmp_path / 'template.md')
    assert unsupported[0]['code'] == 'unsupported_template_type'


def test_validate_pipeline_template_reports_invalid_json(tmp_path: Path) -> None:
    template = tmp_path / 'pipeline.json'
    template.write_text('{bad json', encoding='utf-8')

    issues = validator.validate_pipeline_template(template)

    assert issues[0]['code'] == 'invalid_pipeline_template_json'
    assert issues[0]['details']['line'] == 1


@pytest.mark.parametrize(
    ('node', 'dimensions'),
    [
        ({'kind': 'notebook', 'template_ref': 'book'}, {'w': 320}),
        ({'kind': 'organizer'}, {'h': None}),
        ({'kind': 'constant', 'artifact_name': 'value', 'data_type': 'int'}, {'w': 100, 'h': 40}),
        ({'kind': 'dashboard', 'dashboard': {}}, {'w': 240, 'h': 140}),
        ({'kind': 'area'}, {'h': 100}),
        ({'kind': 'note'}, {'w': 100}),
    ],
)
def test_validate_pipeline_template_checks_dimensions_by_kind(monkeypatch, node, dimensions) -> None:
    monkeypatch.setattr(validator, 'parse_notebook_interface', lambda path, node_id: _interface(node_id))
    if node['kind'] != 'notebook':
        node = {'title': 'Block', **node}
    issues = validator.validate_pipeline_template_definition(
        {
            'nodes': [{'id': 'block', **node}],
            'edges': [],
            'layout': [{'node_id': 'block', 'x': -7, 'y': 10, **dimensions}],
        },
        notebook_paths_by_ref={'book': Path('book.py')},
        node_id='flow',
    )
    assert any(issue['code'] == 'invalid_pipeline_layout' for issue in issues)


def test_validate_pipeline_template_requires_object_root_and_lists(tmp_path: Path) -> None:
    non_object = tmp_path / 'non_object.json'
    missing_lists = tmp_path / 'missing_lists.json'
    _write_json(non_object, ['not', 'an', 'object'])
    _write_json(missing_lists, {'nodes': {}, 'edges': [], 'layout': []})

    root_issue = validator.validate_pipeline_template(non_object)
    shape_issue = validator.validate_pipeline_template(missing_lists)

    assert root_issue[0]['code'] == 'invalid_pipeline_template_shape'
    assert shape_issue[0]['code'] == 'invalid_pipeline_template_shape'
    assert 'nodes' in shape_issue[0]['message']


def test_pipeline_constant_name_prefers_explicit_and_requires_match() -> None:
    assert validator._pipeline_constant_name({'artifact_name': ' dataset '}) == 'dataset'
    assert validator._pipeline_constant_name({'ui': {'artifact_name': ' upload '}}) == 'upload'
    assert (
        validator._pipeline_constant_name({'artifact_name': 'dataset', 'ui': {'artifact_name': 'dataset'}}) == 'dataset'
    )
    with pytest.raises(GraphValidationError):
        validator._pipeline_constant_name({})
    with pytest.raises(GraphValidationError):
        validator._pipeline_constant_name({'id': 'source', 'artifact_name': 'dataset', 'ui': {'artifact_name': 'file'}})


def test_pipeline_node_interface_builds_constant_output() -> None:
    interface = validator._pipeline_node_interface(
        {'id': 'upload', 'kind': 'constant', 'data_type': 'file', 'ui': {'artifact_name': 'dataset'}},
        notebook_paths_by_ref={},
    )

    assert interface['inputs'] == []
    assert 'assets' not in interface
    assert interface['outputs'][0]['name'] == 'dataset'
    assert interface['outputs'][0]['data_type'] == 'file'
    assert interface['outputs'][0]['role'] == ArtifactRole.OUTPUT.value


def test_validate_pipeline_template_reports_missing_refs_and_layout_mismatches(tmp_path: Path) -> None:
    template = tmp_path / 'pipeline.json'
    _write_json(
        template,
        {
            'nodes': [
                {'id': 'consumer', 'kind': 'notebook', 'template_ref': 'missing.py'},
            ],
            'edges': [],
            'layout': [{'node_id': 'ghost', 'x': 0, 'y': 0}],
        },
    )

    issues = validator.validate_pipeline_template(template, notebook_paths_by_ref={})
    codes = {issue['code'] for issue in issues}

    assert {'missing_template_ref', 'missing_pipeline_layout', 'unknown_layout_node'} <= codes


def test_validate_pipeline_template_reports_edge_port_and_type_errors(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    source_path = tmp_path / 'source.py'
    target_path = tmp_path / 'target.py'
    template = tmp_path / 'pipeline.json'
    for path in (source_path, target_path):
        path.write_text('', encoding='utf-8')

    interfaces = {
        'source.py': _interface('source', outputs=[Port(name='out', data_type='int')]),
        'target.py': _interface('target', inputs=[Port(name='in', data_type='str', direction='input')]),
    }
    monkeypatch.setattr(validator, 'parse_notebook_interface', lambda path, node_id: interfaces[path.name])

    _write_json(
        template,
        {
            'nodes': [
                {'id': 'source', 'kind': 'notebook', 'template_ref': 'source.py'},
                {'id': 'target', 'kind': 'notebook', 'template_ref': 'target.py'},
            ],
            'edges': [
                {'source_node': 'source', 'source_port': 'missing', 'target_node': 'target', 'target_port': 'in'},
                {'source_node': 'source', 'source_port': 'out', 'target_node': 'target', 'target_port': 'missing'},
                {'source_node': 'source', 'source_port': 'out', 'target_node': 'target', 'target_port': 'in'},
            ],
            'layout': [
                {'node_id': 'source', 'x': 0, 'y': 0},
                {'node_id': 'target', 'x': 1, 'y': 0},
            ],
        },
    )

    issues = validator.validate_pipeline_template(
        template,
        notebook_paths_by_ref={'source.py': source_path, 'target.py': target_path},
    )
    codes = {issue['code'] for issue in issues}

    assert {'unknown_source_port', 'unknown_target_port', 'incompatible_edge_types'} <= codes


def test_validate_pipeline_template_accepts_valid_constant_pipeline(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    consumer_path = tmp_path / 'consumer.py'
    consumer_path.write_text('', encoding='utf-8')
    template = tmp_path / 'pipeline.json'

    monkeypatch.setattr(
        validator,
        'parse_notebook_interface',
        lambda path, node_id: _interface(
            node_id,
            inputs=[Port(name='dataset', data_type='file', kind='file', direction='input')],
        ),
    )

    _write_json(
        template,
        {
            'nodes': [
                {
                    'id': 'upload',
                    'title': 'Upload',
                    'kind': 'constant',
                    'artifact_name': 'dataset',
                    'data_type': 'file',
                },
                {'id': 'consumer', 'kind': 'notebook', 'template_ref': 'consumer.py'},
            ],
            'edges': [
                {
                    'source_node': 'upload',
                    'source_port': 'dataset',
                    'target_node': 'consumer',
                    'target_port': 'dataset',
                },
            ],
            'layout': [
                {'node_id': 'upload', 'x': 0, 'y': 0},
                {'node_id': 'consumer', 'x': 1, 'y': 0},
            ],
        },
    )

    assert validator.validate_pipeline_template(template, notebook_paths_by_ref={'consumer.py': consumer_path}) == []


def test_validate_pipeline_template_trusts_conditional_dataset_edges(tmp_path):
    from bulletjournal.datasets import Dataset, Schema, register_dataset_type

    @register_dataset_type
    class PipelineTable(Dataset):
        schema = Schema()

    @register_dataset_type
    class PipelineNarrowTable(PipelineTable):
        schema = Schema()

    template = tmp_path / 'pipeline.json'
    _write_json(
        template,
        {
            'nodes': [
                {
                    'id': 'source',
                    'title': 'Source',
                    'kind': 'organizer',
                    'ui': {
                        'organizer_ports': [
                            {'key': 'table', 'name': 'Table', 'data_type': 'PipelineTable'},
                        ]
                    },
                },
                {
                    'id': 'target',
                    'title': 'Target',
                    'kind': 'organizer',
                    'ui': {
                        'organizer_ports': [
                            {'key': 'table', 'name': 'Table', 'data_type': 'PipelineNarrowTable'},
                        ]
                    },
                },
            ],
            'edges': [
                {'source_node': 'source', 'source_port': 'table', 'target_node': 'target', 'target_port': 'table'}
            ],
            'layout': [
                {'node_id': 'source', 'x': 0, 'y': 0},
                {'node_id': 'target', 'x': 100, 'y': 0},
            ],
        },
    )
    assert validator.validate_pipeline_template(template) == []


def test_validate_pipeline_template_accepts_prepopulated_json_constant(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    consumer_path = tmp_path / 'consumer.py'
    consumer_path.write_text('', encoding='utf-8')
    template = tmp_path / 'pipeline.json'

    monkeypatch.setattr(
        validator,
        'parse_notebook_interface',
        lambda path, node_id: _interface(
            node_id,
            inputs=[Port(name='threshold', data_type='int', direction='input')],
        ),
    )

    _write_json(
        template,
        {
            'nodes': [
                {
                    'id': 'threshold_source',
                    'title': 'Threshold Source',
                    'kind': 'constant',
                    'artifact_name': 'threshold',
                    'data_type': 'int',
                    'value': 7,
                },
                {'id': 'consumer', 'kind': 'notebook', 'template_ref': 'consumer.py'},
            ],
            'edges': [
                {
                    'source_node': 'threshold_source',
                    'source_port': 'threshold',
                    'target_node': 'consumer',
                    'target_port': 'threshold',
                },
            ],
            'layout': [
                {'node_id': 'threshold_source', 'x': 0, 'y': 0},
                {'node_id': 'consumer', 'x': 1, 'y': 0},
            ],
        },
    )

    assert validator.validate_pipeline_template(template, notebook_paths_by_ref={'consumer.py': consumer_path}) == []


def test_validate_pipeline_template_rejects_constant_without_artifact_name(tmp_path: Path) -> None:
    template = tmp_path / 'pipeline.json'
    _write_json(
        template,
        {
            'nodes': [
                {'id': 'source', 'title': 'Source', 'kind': 'constant', 'data_type': 'int'},
            ],
            'edges': [],
            'layout': [{'node_id': 'source', 'x': 0, 'y': 0}],
        },
    )

    issues = validator.validate_pipeline_template(template)

    assert any(issue['code'] == 'invalid_pipeline_node' for issue in issues)
    assert any('must define `artifact_name`' in str(issue['message']) for issue in issues)


def test_validate_pipeline_template_rejects_prepopulated_non_json_constant_type(tmp_path: Path) -> None:
    template = tmp_path / 'pipeline.json'
    _write_json(
        template,
        {
            'nodes': [
                {
                    'id': 'series_source',
                    'title': 'Series Source',
                    'kind': 'constant',
                    'artifact_name': 'series',
                    'data_type': 'pandas.Series',
                    'value': [1, 2, 3],
                },
            ],
            'edges': [],
            'layout': [{'node_id': 'series_source', 'x': 0, 'y': 0}],
        },
    )

    issues = validator.validate_pipeline_template(template)

    assert any(issue['code'] == 'invalid_pipeline_node' for issue in issues)
    assert any(
        'only supports pre-populated `value` for JSON-serializable data types' in str(issue['message'])
        for issue in issues
    )


def test_validate_pipeline_template_accepts_organizer_node(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    source_path = tmp_path / 'source.py'
    consumer_path = tmp_path / 'consumer.py'
    template = tmp_path / 'pipeline.json'
    source_path.write_text('', encoding='utf-8')
    consumer_path.write_text('', encoding='utf-8')

    interfaces = {
        'source.py': _interface('source', outputs=[Port(name='value', data_type='int')]),
        'consumer.py': _interface('consumer', inputs=[Port(name='value', data_type='int', direction='input')]),
    }
    monkeypatch.setattr(validator, 'parse_notebook_interface', lambda path, node_id: interfaces[path.name])

    _write_json(
        template,
        {
            'nodes': [
                {'id': 'source', 'kind': 'notebook', 'template_ref': 'source.py'},
                {
                    'id': 'organizer',
                    'title': 'Organizer',
                    'kind': 'organizer',
                    'ui': {'organizer_ports': [{'key': 'value', 'name': 'value', 'data_type': 'int'}]},
                },
                {'id': 'consumer', 'kind': 'notebook', 'template_ref': 'consumer.py'},
            ],
            'edges': [
                {'source_node': 'source', 'source_port': 'value', 'target_node': 'organizer', 'target_port': 'value'},
                {'source_node': 'organizer', 'source_port': 'value', 'target_node': 'consumer', 'target_port': 'value'},
            ],
            'layout': [
                {'node_id': 'source', 'x': 0, 'y': 0},
                {'node_id': 'organizer', 'x': 1, 'y': 0},
                {'node_id': 'consumer', 'x': 2, 'y': 0},
            ],
        },
    )

    assert (
        validator.validate_pipeline_template(
            template,
            notebook_paths_by_ref={'source.py': source_path, 'consumer.py': consumer_path},
        )
        == []
    )


def test_validate_pipeline_template_reports_graph_validation_errors(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    node_a = tmp_path / 'a.py'
    node_b = tmp_path / 'b.py'
    template = tmp_path / 'pipeline.json'
    for path in (node_a, node_b):
        path.write_text('', encoding='utf-8')

    interfaces = {
        'a.py': _interface(
            'a',
            inputs=[Port(name='in', data_type='int', direction='input')],
            outputs=[Port(name='out', data_type='int')],
        ),
        'b.py': _interface(
            'b',
            inputs=[Port(name='in', data_type='int', direction='input')],
            outputs=[Port(name='out', data_type='int')],
        ),
    }
    monkeypatch.setattr(validator, 'parse_notebook_interface', lambda path, node_id: interfaces[path.name])

    _write_json(
        template,
        {
            'nodes': [
                {'id': 'a', 'kind': 'notebook', 'template_ref': 'a.py'},
                {'id': 'b', 'kind': 'notebook', 'template_ref': 'b.py'},
            ],
            'edges': [
                {'source_node': 'a', 'source_port': 'out', 'target_node': 'b', 'target_port': 'in'},
                {'source_node': 'b', 'source_port': 'out', 'target_node': 'a', 'target_port': 'in'},
            ],
            'layout': [
                {'node_id': 'a', 'x': 0, 'y': 0},
                {'node_id': 'b', 'x': 1, 'y': 0},
            ],
        },
    )

    issues = validator.validate_pipeline_template(template, notebook_paths_by_ref={'a.py': node_a, 'b.py': node_b})

    assert issues == [
        {
            'issue_id': issues[0]['issue_id'],
            'node_id': 'pipeline',
            'severity': 'error',
            'code': 'invalid_pipeline_graph',
            'message': 'graph must be acyclic',
            'details': {},
        }
    ]


def test_validate_pipeline_template_accepts_dashboard_node(tmp_path: Path) -> None:
    template = tmp_path / 'pipeline.json'
    _write_json(
        template,
        {
            'nodes': [
                {'id': 'analysis', 'kind': 'notebook', 'template_ref': 'analysis.py'},
                {
                    'id': 'dashboard_view',
                    'title': 'Dashboard View',
                    'kind': 'dashboard',
                    'dashboard': {
                        'sources': [{'node_id': 'analysis'}],
                        'panels': [
                            {
                                'panel_id': 'analysis/notes',
                                'node_id': 'analysis',
                                'asset_name': 'notes',
                                'visible': True,
                                'position': 0,
                                'modifier_overrides': {},
                            }
                        ],
                    },
                },
            ],
            'edges': [],
            'layout': [
                {'node_id': 'analysis', 'x': 0, 'y': 0},
                {'node_id': 'dashboard_view', 'x': 1, 'y': 0},
            ],
        },
    )

    analysis_path = tmp_path / 'analysis.py'
    analysis_path.write_text(
        """import marimo

app = marimo.App()

with app.setup:
    from bulletjournal.runtime import assets

@app.cell
def _():
    assets.push(assets.Markdown('notes'), name='notes', title='Notes')
    return
""",
        encoding='utf-8',
    )

    issues = validator.validate_pipeline_template(template, notebook_paths_by_ref={'analysis.py': analysis_path})
    assert issues == []


def test_validate_pipeline_template_rejects_dashboard_panel_outside_sources(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    template = tmp_path / 'pipeline.json'
    _write_json(
        template,
        {
            'nodes': [
                {'id': 'analysis', 'kind': 'notebook', 'template_ref': 'analysis.py'},
                {'id': 'other', 'kind': 'notebook', 'template_ref': 'other.py'},
                {
                    'id': 'dashboard_view',
                    'title': 'Dashboard View',
                    'kind': 'dashboard',
                    'dashboard': {
                        'sources': [{'node_id': 'analysis'}],
                        'panels': [
                            {
                                'panel_id': 'other/notes',
                                'node_id': 'other',
                                'asset_name': 'notes',
                            }
                        ],
                    },
                },
            ],
            'edges': [],
            'layout': [
                {'node_id': 'analysis', 'x': 0, 'y': 0},
                {'node_id': 'other', 'x': 1, 'y': 0},
                {'node_id': 'dashboard_view', 'x': 2, 'y': 0},
            ],
        },
    )

    analysis_path = tmp_path / 'analysis.py'
    other_path = tmp_path / 'other.py'
    analysis_path.write_text('', encoding='utf-8')
    other_path.write_text('', encoding='utf-8')
    monkeypatch.setattr(
        validator,
        'parse_notebook_interface',
        lambda path, node_id: _interface(node_id),
    )

    issues = validator.validate_pipeline_template(
        template,
        notebook_paths_by_ref={'analysis.py': analysis_path, 'other.py': other_path},
    )
    assert any('must reference a node from `sources`' in str(issue['message']) for issue in issues)


def test_load_pipeline_template_definition_requires_object_root(tmp_path: Path) -> None:
    template = tmp_path / 'pipeline.json'
    _write_json(template, ['not', 'an', 'object'])

    with pytest.raises(ValueError, match='JSON object'):
        validator.load_pipeline_template_definition(template)
