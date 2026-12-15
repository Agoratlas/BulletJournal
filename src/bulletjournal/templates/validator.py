from __future__ import annotations

import json
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from bulletjournal.domain.artifact_names import is_valid_artifact_name
from bulletjournal.domain.enums import ArtifactRole, NodeKind, NoteColor, ValidationSeverity
from bulletjournal.domain.errors import GraphValidationError
from bulletjournal.domain.graph_bindings import organizer_interface_for_ports, organizer_ports_from_ui
from bulletjournal.domain.graph_rules import (
    validate_acyclic,
    validate_unique_edge_ids,
    validate_unique_node_ids,
    validate_unique_target_ports,
)
from bulletjournal.domain.models import Edge, Node, Port
from bulletjournal.domain.type_system import type_compatibility
from bulletjournal.parser.interface_parser import parse_notebook_contract, parse_notebook_interface
from bulletjournal.parser.validation import build_issue
from bulletjournal.runtime.serializers import validate_runtime_value_type
from bulletjournal.templates.builtin_provider import BUILTIN_PROVIDER, EXAMPLES_PROVIDER
from bulletjournal.templates.notebook_source import validate_rewritable_marimo_app_definition
from bulletjournal.templates.provider import TemplateAsset
from bulletjournal.templates.registry import default_notebook_assets

BUILTIN_NOTEBOOK_TEMPLATE_ROOT = Path(__file__).resolve().parent / 'builtin'
JSON_SERIALIZABLE_CONSTANT_DATA_TYPES = frozenset({'int', 'float', 'bool', 'str', 'list', 'dict'})


def validate_template(path: Path, *, notebook_paths_by_ref: dict[str, Path] | None = None) -> list[dict[str, object]]:
    if path.suffix == '.py':
        issues: list[dict[str, object]] = []
        error = validate_rewritable_marimo_app_definition(path.read_text(encoding='utf-8'))
        if error is not None:
            issues.append(
                build_issue(
                    node_id=path.stem,
                    severity=ValidationSeverity.ERROR,
                    code='invalid_notebook_template_app_definition',
                    message=error,
                ).to_dict()
            )
        interface = parse_notebook_interface(path, node_id=path.stem)
        issues.extend(issue.to_dict() for issue in interface.issues)
        return issues
    if path.suffix == '.json':
        return validate_pipeline_template(path, notebook_paths_by_ref=notebook_paths_by_ref)
    return [
        build_issue(
            node_id=path.stem,
            severity=ValidationSeverity.ERROR,
            code='unsupported_template_type',
            message=f'Unsupported template file `{path.name}`.',
        ).to_dict()
    ]


def validate_pipeline_template(
    path: Path, *, notebook_paths_by_ref: dict[str, Path] | None = None
) -> list[dict[str, object]]:
    try:
        definition = json.loads(path.read_text(encoding='utf-8'))
    except json.JSONDecodeError as exc:
        return [
            build_issue(
                node_id=path.stem,
                severity=ValidationSeverity.ERROR,
                code='invalid_pipeline_template_json',
                message=f'Invalid JSON in pipeline template: {exc.msg}.',
                details={'line': exc.lineno, 'column': exc.colno},
            ).to_dict()
        ]

    return validate_pipeline_template_definition(
        definition,
        notebook_paths_by_ref=notebook_paths_by_ref,
        node_id=path.stem,
    )


def validate_pipeline_template_definition(
    definition: dict[str, Any],
    *,
    notebook_paths_by_ref: dict[str, Path | TemplateAsset] | None = None,
    node_id: str,
) -> list[dict[str, object]]:
    issues: list[dict[str, object]] = []
    if not isinstance(definition, dict):
        return [
            build_issue(
                node_id=node_id,
                severity=ValidationSeverity.ERROR,
                code='invalid_pipeline_template_shape',
                message='Pipeline template root must be a JSON object.',
            ).to_dict()
        ]

    nodes_raw = definition.get('nodes')
    edges_raw = definition.get('edges')
    layout_raw = definition.get('layout')
    if not isinstance(nodes_raw, list) or not isinstance(edges_raw, list) or not isinstance(layout_raw, list):
        return [
            build_issue(
                node_id=node_id,
                severity=ValidationSeverity.ERROR,
                code='invalid_pipeline_template_shape',
                message='Pipeline templates must define list fields `nodes`, `edges`, and `layout`.',
            ).to_dict()
        ]

    resolved_notebooks = notebook_paths_by_ref or _default_notebook_paths_by_ref()

    graph_nodes: list[Node] = []
    graph_edges: list[Edge] = []
    node_rows: dict[str, dict[str, Any]] = {}
    layout_rows: dict[str, dict[str, Any]] = {}
    interfaces_by_node: dict[str, dict[str, Any]] = {}

    for index, raw_node in enumerate(nodes_raw):
        if not isinstance(raw_node, dict):
            issues.append(
                build_issue(
                    node_id=node_id,
                    severity=ValidationSeverity.ERROR,
                    code='invalid_pipeline_node',
                    message=f'Node entry #{index + 1} must be an object.',
                ).to_dict()
            )
            continue
        template_node_id = str(raw_node.get('id') or '').strip()
        title = str(raw_node.get('title') or '').strip()
        kind_value = str(raw_node.get('kind') or '').strip()
        if kind_value == NodeKind.NOTEBOOK.value:
            if 'title' in raw_node:
                issues.append(
                    build_issue(
                        node_id=node_id,
                        severity=ValidationSeverity.ERROR,
                        code='pipeline_notebook_title_override',
                        message=(
                            f'Notebook node `{template_node_id}` must not define `title`; '
                            'its title comes from its template.'
                        ),
                    ).to_dict()
                )
            # Graph validation needs a label, but notebook titles are resolved from templates at instantiation.
            title = template_node_id
        if not template_node_id or not title or kind_value not in list(NodeKind):
            issues.append(
                build_issue(
                    node_id=node_id,
                    severity=ValidationSeverity.ERROR,
                    code='invalid_pipeline_node',
                    message=(
                        f'Node `{template_node_id or index + 1}` must define `id` and a supported `kind`; '
                        'non-notebook nodes must also define `title`.'
                    ),
                ).to_dict()
            )
            continue
        node_rows[template_node_id] = raw_node
        graph_nodes.append(Node(id=template_node_id, kind=NodeKind(kind_value), title=title))
        try:
            interfaces_by_node[template_node_id] = _pipeline_node_interface(
                raw_node,
                notebook_paths_by_ref=resolved_notebooks,
            )
        except FileNotFoundError:
            issues.append(
                build_issue(
                    node_id=node_id,
                    severity=ValidationSeverity.ERROR,
                    code='missing_template_ref',
                    message=(
                        f'Node `{template_node_id}` references unknown notebook template '
                        f'`{raw_node.get("template_ref")}`.'
                    ),
                ).to_dict()
            )
        except GraphValidationError as exc:
            issues.append(
                build_issue(
                    node_id=node_id,
                    severity=ValidationSeverity.ERROR,
                    code='invalid_pipeline_node',
                    message=str(exc),
                ).to_dict()
            )

    for index, raw_layout in enumerate(layout_raw):
        if not isinstance(raw_layout, dict):
            issues.append(
                build_issue(
                    node_id=node_id,
                    severity=ValidationSeverity.ERROR,
                    code='invalid_pipeline_layout',
                    message=f'Layout entry #{index + 1} must be an object.',
                ).to_dict()
            )
            continue
        layout_node_id = str(raw_layout.get('node_id') or '').strip()
        if not layout_node_id:
            issues.append(
                build_issue(
                    node_id=node_id,
                    severity=ValidationSeverity.ERROR,
                    code='invalid_pipeline_layout',
                    message='Each layout entry must define `node_id`.',
                ).to_dict()
            )
            continue
        layout_rows[layout_node_id] = raw_layout
        if layout_node_id in node_rows:
            kind = node_rows[layout_node_id]['kind']
            size_fields = {'w', 'h'} if kind in {NodeKind.AREA.value, NodeKind.NOTE.value} else set()
            unexpected_fields = raw_layout.keys() - ({'node_id', 'x', 'y'} | size_fields)
            message = None
            if unexpected_fields:
                fields = ', '.join(f'`{field}`' for field in sorted(unexpected_fields))
                message = f'Layout for {kind} node `{layout_node_id}` must not define {fields}.'
            elif any(type(raw_layout.get(axis)) is not int for axis in ('x', 'y')):
                message = f'Layout for `{layout_node_id}` must define integer `x` and `y` coordinates.'
            elif any(type(raw_layout.get(size)) is not int or raw_layout[size] <= 0 for size in size_fields):
                message = f'Layout for {kind} node `{layout_node_id}` must define positive integer `w` and `h`.'
            if message is not None:
                issues.append(
                    build_issue(
                        node_id=node_id,
                        severity=ValidationSeverity.ERROR,
                        code='invalid_pipeline_layout',
                        message=message,
                    ).to_dict()
                )

    issues.extend(
        build_issue(
            node_id=node_id,
            severity=ValidationSeverity.ERROR,
            code='missing_pipeline_layout',
            message=f'Node `{template_node_id}` is missing a layout entry.',
        ).to_dict()
        for template_node_id in node_rows
        if template_node_id not in layout_rows
    )
    issues.extend(
        build_issue(
            node_id=node_id,
            severity=ValidationSeverity.ERROR,
            code='unknown_layout_node',
            message=f'Layout entry references unknown node `{layout_node_id}`.',
        ).to_dict()
        for layout_node_id in layout_rows
        if layout_node_id not in node_rows
    )

    for raw_node in node_rows.values():
        if str(raw_node.get('kind') or '').strip() != NodeKind.DASHBOARD.value:
            continue
        try:
            _validate_dashboard_template_definition(
                raw_node,
                node_rows=node_rows,
                notebook_paths_by_ref=resolved_notebooks,
            )
        except GraphValidationError as exc:
            issues.append(
                build_issue(
                    node_id=node_id,
                    severity=ValidationSeverity.ERROR,
                    code='invalid_pipeline_node',
                    message=str(exc),
                ).to_dict()
            )

    for raw_edge in edges_raw:
        if not isinstance(raw_edge, dict):
            issues.append(
                build_issue(
                    node_id=node_id,
                    severity=ValidationSeverity.ERROR,
                    code='invalid_pipeline_edge',
                    message='Edge entries must be objects.',
                ).to_dict()
            )
            continue
        source_node = str(raw_edge.get('source_node') or '').strip()
        source_port = str(raw_edge.get('source_port') or '').strip()
        target_node = str(raw_edge.get('target_node') or '').strip()
        target_port = str(raw_edge.get('target_port') or '').strip()
        if not source_node or not source_port or not target_node or not target_port:
            issues.append(
                build_issue(
                    node_id=node_id,
                    severity=ValidationSeverity.ERROR,
                    code='invalid_pipeline_edge',
                    message='Each edge must define source and target nodes and ports.',
                ).to_dict()
            )
            continue
        graph_edges.append(
            Edge(
                id=f'{source_node}.{source_port}__{target_node}.{target_port}',
                source_node=source_node,
                source_port=source_port,
                target_node=target_node,
                target_port=target_port,
            )
        )
        source_interface = interfaces_by_node.get(source_node)
        target_interface = interfaces_by_node.get(target_node)
        if source_interface is None or target_interface is None:
            continue
        source_type = _port_data_type(source_interface.get('outputs', []), source_port)
        target_type = _port_data_type(target_interface.get('inputs', []), target_port)
        if source_type is None:
            issues.append(
                build_issue(
                    node_id=node_id,
                    severity=ValidationSeverity.ERROR,
                    code='unknown_source_port',
                    message=f'Edge references unknown source port `{source_node}.{source_port}`.',
                ).to_dict()
            )
            continue
        if target_type is None:
            issues.append(
                build_issue(
                    node_id=node_id,
                    severity=ValidationSeverity.ERROR,
                    code='unknown_target_port',
                    message=f'Edge references unknown target port `{target_node}.{target_port}`.',
                ).to_dict()
            )
            continue
        compatibility = type_compatibility(source_type, target_type)
        if compatibility == 'incompatible':
            issues.append(
                build_issue(
                    node_id=node_id,
                    severity=ValidationSeverity.ERROR,
                    code='incompatible_edge_types',
                    message=(
                        f'Cannot connect `{source_node}.{source_port}` ({source_type}) to '
                        f'`{target_node}.{target_port}` ({target_type}).'
                    ),
                ).to_dict()
            )

    if any(issue.get('severity') == ValidationSeverity.ERROR.value for issue in issues):
        return sorted(
            issues,
            key=lambda item: (str(item.get('severity')), str(item.get('code')), str(item.get('message'))),
        )

    try:
        validate_unique_node_ids(graph_nodes)
        validate_unique_edge_ids(graph_edges)
        validate_unique_target_ports(graph_edges)
        validate_acyclic(graph_nodes, graph_edges)
    except GraphValidationError as exc:
        issues.append(
            build_issue(
                node_id=node_id,
                severity=ValidationSeverity.ERROR,
                code='invalid_pipeline_graph',
                message=str(exc),
            ).to_dict()
        )
    return issues


def load_pipeline_template_definition(path: Path) -> dict[str, Any]:
    return load_pipeline_template_definition_text(path.read_text(encoding='utf-8'))


def load_pipeline_template_definition_text(source_text: str) -> dict[str, Any]:
    definition = json.loads(source_text)
    if not isinstance(definition, dict):
        raise ValueError('Pipeline template root must be a JSON object.')
    return definition


def _pipeline_node_interface(
    raw_node: dict[str, Any], *, notebook_paths_by_ref: Mapping[str, Path | TemplateAsset]
) -> dict[str, Any]:
    kind_value = str(raw_node.get('kind'))
    if kind_value == NodeKind.CONSTANT.value:
        artifact_name = _pipeline_constant_name(raw_node)
        data_type = _pipeline_constant_data_type(raw_node)
        _validate_pipeline_constant_value(raw_node, data_type=data_type)
        output = Port(
            name=artifact_name,
            data_type=data_type,
            role=ArtifactRole.OUTPUT,
            description='Constant artifact',
            kind='file' if data_type == 'file' else 'value',
            direction='output',
        )
        return {'inputs': [], 'outputs': [output.to_dict()]}
    if kind_value == NodeKind.ORGANIZER.value:
        interface = organizer_interface_for_ports(
            node_id=str(raw_node.get('id') or 'organizer'),
            ports=organizer_ports_from_ui(raw_node.get('ui') if isinstance(raw_node.get('ui'), dict) else None),
        )
        return interface.to_dict()
    if kind_value == NodeKind.NOTE.value:
        ui = raw_node.get('ui', {})
        if not isinstance(ui, dict) or not isinstance(ui.get('text', ''), str):
            raise GraphValidationError('Note content must be Markdown text in `ui.text`.')
        if ui.get('color', 'yellow') not in list(NoteColor):
            raise GraphValidationError('Unsupported note color in `ui.color`.')
        return {'inputs': [], 'outputs': []}
    if kind_value in {NodeKind.AREA.value, NodeKind.DASHBOARD.value}:
        return {'inputs': [], 'outputs': []}
    template_ref = str(raw_node.get('template_ref') or '')
    template_path = notebook_paths_by_ref.get(template_ref)
    if template_path is None:
        raise FileNotFoundError(template_ref)
    fallback_node_id = template_path.stem if isinstance(template_path, Path) else template_path.name
    resolved_node_id = str(raw_node.get('id') or fallback_node_id)
    return parse_notebook_interface(template_path, node_id=resolved_node_id).to_dict()


def _pipeline_constant_name(raw_node: dict[str, Any]) -> str:
    node_id = str(raw_node.get('id') or 'constant').strip()
    artifact_name = raw_node.get('artifact_name')
    explicit_name = artifact_name.strip() if isinstance(artifact_name, str) and artifact_name.strip() else None
    ui = raw_node.get('ui')
    if isinstance(ui, dict):
        candidate = ui.get('artifact_name')
        ui_name = candidate.strip() if isinstance(candidate, str) and candidate.strip() else None
    else:
        ui_name = None
    if explicit_name and ui_name and explicit_name != ui_name:
        raise GraphValidationError(
            f'Constant node `{node_id}` defines conflicting artifact names `{explicit_name}` and `{ui_name}`.'
        )
    resolved = explicit_name or ui_name
    if resolved is None:
        raise GraphValidationError(f'Constant node `{node_id}` must define `artifact_name`.')
    if not is_valid_artifact_name(resolved):
        raise GraphValidationError(f'Constant node `{node_id}` must define an artifact name matching `[a-z0-9_]+`.')
    return resolved


def _pipeline_constant_data_type(raw_node: dict[str, Any]) -> str:
    data_type = raw_node.get('data_type')
    if isinstance(data_type, str) and data_type.strip():
        return data_type.strip()
    ui = raw_node.get('ui')
    if isinstance(ui, dict):
        candidate = ui.get('data_type')
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
    return 'object'


def _validate_pipeline_constant_value(raw_node: dict[str, Any], *, data_type: str) -> None:
    if 'value' not in raw_node:
        return
    node_id = str(raw_node.get('id') or 'constant').strip()
    if data_type not in JSON_SERIALIZABLE_CONSTANT_DATA_TYPES:
        supported = ', '.join(f'`{item}`' for item in sorted(JSON_SERIALIZABLE_CONSTANT_DATA_TYPES))
        raise GraphValidationError(
            f'Constant node `{node_id}` only supports pre-populated `value` for JSON-serializable data types: '
            f'{supported}.'
        )
    value = raw_node.get('value')
    try:
        json.dumps(value, ensure_ascii=True, sort_keys=True, allow_nan=False)
    except (TypeError, ValueError) as exc:
        raise GraphValidationError(
            f'Constant node `{node_id}` defines a non-JSON-serializable `value`: {exc}.'
        ) from exc
    try:
        validate_runtime_value_type(value, data_type, operation='template default')
    except TypeError as exc:
        raise GraphValidationError(
            f'Constant node `{node_id}` defines an invalid pre-populated `value`: {exc}'
        ) from exc


def _validate_dashboard_template_definition(
    raw_node: dict[str, Any],
    *,
    node_rows: dict[str, dict[str, Any]],
    notebook_paths_by_ref: Mapping[str, Path | TemplateAsset],
) -> None:
    node_id = str(raw_node.get('id') or 'dashboard').strip()
    payload = raw_node.get('dashboard')
    if not isinstance(payload, dict):
        raise GraphValidationError(f'Dashboard node `{node_id}` must define a `dashboard` object.')
    sources = payload.get('sources')
    panels = payload.get('panels')
    if not isinstance(sources, list) or not isinstance(panels, list):
        raise GraphValidationError(f'Dashboard node `{node_id}` must define list fields `sources` and `panels`.')
    source_ids: list[str] = []
    source_assets: set[str] = set()
    for source in sources:
        if not isinstance(source, dict):
            raise GraphValidationError(f'Dashboard node `{node_id}` sources must be objects.')
        source_node_id = str(source.get('node_id') or '').strip()
        if not source_node_id:
            raise GraphValidationError(f'Dashboard node `{node_id}` sources must define `node_id`.')
        source_node = node_rows.get(source_node_id)
        if source_node is None or str(source_node.get('kind') or '') != NodeKind.NOTEBOOK.value:
            raise GraphValidationError(
                f'Dashboard node `{node_id}` source `{source_node_id}` must reference a notebook in the same template.'
            )
        if source_node_id not in source_ids:
            source_ids.append(source_node_id)
        template_ref = str(source_node.get('template_ref') or '')
        template_path = notebook_paths_by_ref.get(template_ref)
        if template_path is not None:
            contract = parse_notebook_contract(template_path, node_id=source_node_id)
            source_assets.update(f'{source_node_id}/{declaration.name}' for declaration in contract.asset_declarations)
    seen_panel_ids: set[str] = set()
    panel_assets: set[str] = set()
    for index, panel in enumerate(panels):
        if not isinstance(panel, dict):
            raise GraphValidationError(f'Dashboard node `{node_id}` panels must be objects.')
        panel_node_id = str(panel.get('node_id') or '').strip()
        asset_name = str(panel.get('asset_name') or '').strip()
        if not panel_node_id or not asset_name:
            raise GraphValidationError(f'Dashboard node `{node_id}` panels must define `node_id` and `asset_name`.')
        panel_node = node_rows.get(panel_node_id)
        if panel_node is None or str(panel_node.get('kind') or '') != NodeKind.NOTEBOOK.value:
            raise GraphValidationError(
                f'Dashboard node `{node_id}` panel `{panel_node_id}/{asset_name}` must reference a notebook node.'
            )
        if panel_node_id not in source_ids:
            raise GraphValidationError(
                f'Dashboard node `{node_id}` panel `{panel_node_id}/{asset_name}` must reference a node from `sources`.'
            )
        panel_id = str(panel.get('panel_id') or f'{panel_node_id}/{asset_name}').strip()
        if not panel_id:
            raise GraphValidationError(f'Dashboard node `{node_id}` contains an empty `panel_id`.')
        if panel_id in seen_panel_ids:
            raise GraphValidationError(f'Dashboard node `{node_id}` contains duplicate panel `{panel_id}`.')
        seen_panel_ids.add(panel_id)
        panel_assets.add(f'{panel_node_id}/{asset_name}')
        if 'modifier_overrides' in panel and not isinstance(panel.get('modifier_overrides'), dict):
            raise GraphValidationError(
                f'Dashboard node `{node_id}` panel `{panel_id}` must define `modifier_overrides` as an object.'
            )
        if 'position' in panel and not isinstance(panel.get('position'), int):
            raise GraphValidationError(f'Dashboard node `{node_id}` panel `{panel_id}` must define integer `position`.')
        if 'panel_height' in panel and (
            type(panel.get('panel_height')) is not int or int(panel.get('panel_height')) < 1
        ):
            raise GraphValidationError(
                f'Dashboard node `{node_id}` panel `{panel_id}` must define positive integer `panel_height`.'
            )
        _ = index
    if source_assets != panel_assets:
        details = []
        missing_panels = sorted(source_assets - panel_assets)
        unknown_panels = sorted(panel_assets - source_assets)
        if missing_panels:
            details.append('missing panels: ' + ', '.join(missing_panels))
        if unknown_panels:
            details.append('unknown panels: ' + ', '.join(unknown_panels))
        raise GraphValidationError(f'Dashboard `{node_id}` asset set does not match its sources: ' + '; '.join(details))


def _port_data_type(ports: list[dict[str, Any]], name: str) -> str | None:
    for port in ports:
        if port.get('name') == name:
            return str(port.get('data_type'))
    return None


def _default_notebook_paths_by_ref() -> dict[str, Path]:
    resolved: dict[str, Path] = {}
    for asset in default_notebook_assets():
        if asset.path is None:
            continue
        resolved[asset.ref] = asset.path
        resolved[asset.file_name] = asset.path
        resolved[asset.name] = asset.path
        for alias in asset.aliases:
            resolved[alias] = asset.path
        if asset.provider == BUILTIN_PROVIDER and asset.path.is_relative_to(BUILTIN_NOTEBOOK_TEMPLATE_ROOT):
            canonical_ref = asset.path.relative_to(BUILTIN_NOTEBOOK_TEMPLATE_ROOT).with_suffix('').as_posix()
            resolved[canonical_ref] = asset.path
            resolved[asset.path.relative_to(BUILTIN_NOTEBOOK_TEMPLATE_ROOT).as_posix()] = asset.path
        if asset.provider == EXAMPLES_PROVIDER:
            resolved[asset.path.name] = asset.path
    return resolved
