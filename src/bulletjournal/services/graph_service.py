from __future__ import annotations

import json
import re
import shutil
import uuid
from contextlib import suppress
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from bulletjournal.domain.enums import AreaColor, ArtifactState, NodeKind
from bulletjournal.domain.errors import GraphValidationError, NotFoundError, TombstoneExpiredError
from bulletjournal.domain.graph_bindings import (
    input_consumers,
    organizer_interface_for_node,
    organizer_ports_from_ui,
    resolve_input_binding,
)
from bulletjournal.domain.graph_rules import (
    assert_node_exists,
    validate_acyclic,
    validate_unique_edge_ids,
    validate_unique_node_ids,
    validate_unique_target_ports,
)
from bulletjournal.domain.hashing import combine_hashes, hash_json
from bulletjournal.domain.models import (
    Edge,
    GraphData,
    LayoutEntry,
    Node,
    constant_artifact_name,
    constant_data_type,
)
from bulletjournal.domain.type_system import types_compatible
from bulletjournal.execution.planner import downstream_closure, topological_nodes, visible_edge_id
from bulletjournal.parser.interface_parser import parse_notebook_interface
from bulletjournal.services.notebook_freshness import lineage_metadata_for_notebook, notebook_uses_execution_head
from bulletjournal.services.project_service import synchronized_with_execution
from bulletjournal.storage.atomic_write import atomic_write_text
from bulletjournal.storage.graph_store import GraphStore
from bulletjournal.templates.notebook_draft import render_notebook_inputs
from bulletjournal.utils import json_dumps, utc_now_iso

GRID_SIZE = 20


@dataclass(slots=True)
class _InlineNotebookSource:
    source_text: str
    ref: str
    path: str | None = None

    def read_text(self) -> str:
        return self.source_text


class GraphService:
    def __init__(self, project_service) -> None:
        self.project_service = project_service

    def get_graph(self) -> dict[str, Any]:
        graph = self.project_service.graph()
        return {
            'meta': graph.meta,
            'nodes': [node.to_dict() for node in graph.nodes],
            'edges': [edge.to_dict() for edge in graph.edges],
            'layout': [entry.to_dict() for entry in graph.layout],
        }

    @synchronized_with_execution
    def apply_operations(
        self, graph_version: int, operations: list[dict[str, Any]], *, request_id: str | None = None
    ) -> dict[str, Any]:
        state_db = self.project_service.require_project().state_db
        if request_id:
            cached = state_db.cached_mutation_response(request_id)
            if cached is not None:
                return cached
        with self.project_service.suspend_automatic_checkpoints():
            graph = self.project_service.graph()
            if int(graph.meta['graph_version']) != graph_version:
                raise GraphValidationError('Graph version conflict.')
            self._assert_operations_allowed_with_frozen_blocks(graph, operations)
            active_run_interruption = None
            notebooks_to_reparse: set[str] = set()
            stale_roots: set[str] = set()
            interruption_roots: set[str] = set()
            pending_notebook_creates: list[tuple[str, str]] = []
            pending_notebook_deletes: list[str] = []
            pending_notebook_renames: list[tuple[str, str, str | None]] = []
            pending_dashboard_creates: list[dict[str, Any]] = []
            pending_dashboard_deletes: list[str] = []
            pending_dashboard_renames: list[tuple[str, str, str]] = []
            pending_dashboard_ref_renames: list[tuple[str, str]] = []
            pending_dashboard_ref_deletes: list[str] = []
            pending_editor_stops: list[str] = []
            pending_input_heads: list[tuple[str, str]] = []
            pending_constant_values: list[tuple[str, Any, str | None]] = []
            pending_artifact_state_resets: list[tuple[str, str]] = []
            pending_state_deletes: list[str] = []
            pending_state_renames: list[tuple[str, str]] = []
            pending_notebook_interfaces: dict[str, dict[str, Any]] = {}
            created_incarnations: list[Node] = []
            tombstone_mutations: list[dict[str, Any]] = []
            pending_tombstones: list[dict[str, Any]] = []
            for operation in operations:
                op_type = operation['type']
                if op_type == 'add_notebook_node':
                    node_id, source, interface = self._add_notebook_node(graph, operation)
                    pending_notebook_creates.append((node_id, source))
                    pending_notebook_interfaces[node_id] = interface
                    created_incarnations.append(next(node for node in graph.nodes if node.id == node_id))
                    notebooks_to_reparse.add(node_id)
                    interruption_roots.add(node_id)
                elif op_type == 'add_constant_node':
                    node_id, artifact_name = self._add_constant_node(graph, operation)
                    pending_input_heads.append((node_id, artifact_name))
                    created_incarnations.append(next(node for node in graph.nodes if node.id == node_id))
                    if operation.get('value') is None and operation.get('value_json') is not None:
                        raise GraphValidationError(
                            'Constant blocks cannot have a null value. Leave the value unset instead.'
                        )
                    if operation.get('value') is not None or operation.get('value_json') is not None:
                        pending_constant_values.append(
                            (node_id, operation.get('value'), _constant_value_json(operation))
                        )
                    interruption_roots.add(node_id)
                elif op_type == 'add_organizer_node':
                    node_id = self._add_organizer_node(graph, operation)
                    created_incarnations.append(next(node for node in graph.nodes if node.id == node_id))
                elif op_type == 'add_area_node':
                    node_id = self._add_area_node(graph, operation)
                    created_incarnations.append(next(node for node in graph.nodes if node.id == node_id))
                elif op_type == 'add_note_node':
                    created_incarnations.append(self._add_note_node(graph, operation))
                elif op_type == 'add_dashboard_node':
                    node_id = self._add_dashboard_node(graph, operation)
                    pending_dashboard_creates.append(
                        {
                            'dashboard_id': node_id,
                            'title': str(operation.get('title') or 'Dashboard'),
                            'sources': [],
                            'panels': [],
                        }
                    )
                    created_incarnations.append(next(node for node in graph.nodes if node.id == node_id))
                elif op_type == 'add_pipeline_template':
                    previous_incarnations = {node.incarnation_id for node in graph.nodes}
                    created = self._add_pipeline_template(graph, operation)
                    pending_notebook_creates.extend(created['notebook_creates'])
                    pending_dashboard_creates.extend(created['dashboard_creates'])
                    pending_input_heads.extend(created['input_heads'])
                    pending_constant_values.extend(created['constant_values'])
                    notebooks_to_reparse.update(node_id for node_id, _ in created['notebook_creates'])
                    interruption_roots.update(node_id for node_id, _ in created['notebook_creates'])
                    interruption_roots.update(node_id for node_id, _ in created['input_heads'])
                    created_incarnations.extend(
                        node for node in graph.nodes if node.incarnation_id not in previous_incarnations
                    )
                elif op_type == 'add_edge':
                    self._add_edge(graph, operation, pending_interfaces_by_node=pending_notebook_interfaces)
                    stale_roots.update(input_consumers(graph, operation['target_node'], operation['target_port']))
                elif op_type == 'remove_edge':
                    edge = self._remove_edge(graph, str(operation['edge_id']))
                    if edge is not None:
                        stale_roots.update(input_consumers(graph, edge.target_node, edge.target_port))
                elif op_type == 'update_node_layout':
                    self._update_layout(graph, operation)
                elif op_type == 'update_node_title':
                    self._update_title(graph, operation)
                elif op_type == 'rename_node':
                    renamed = self._rename_node(graph, operation)
                    pending_state_renames.append((renamed['old_node_id'], renamed['new_node_id']))
                    pending_dashboard_ref_renames.append((renamed['old_node_id'], renamed['new_node_id']))
                    if renamed['interface'] is not None:
                        pending_notebook_interfaces.pop(renamed['old_node_id'], None)
                        pending_notebook_interfaces[renamed['new_node_id']] = renamed['interface']
                    if renamed['rename_notebook_file']:
                        pending_notebook_renames.append(
                            (
                                renamed['old_node_id'],
                                renamed['new_node_id'],
                                self._renamed_notebook_source(
                                    old_node_id=renamed['old_node_id'],
                                    new_node_id=renamed['new_node_id'],
                                ),
                            )
                        )
                        pending_editor_stops.append(renamed['old_node_id'])
                        notebooks_to_reparse.add(renamed['new_node_id'])
                    if renamed['rename_dashboard_file']:
                        pending_dashboard_renames.append(
                            (renamed['old_node_id'], renamed['new_node_id'], renamed['title'])
                        )
                    if renamed['new_node_id'] != renamed['old_node_id']:
                        interruption_roots.add(renamed['new_node_id'])
                elif op_type == 'update_constant_node':
                    updated = self._update_constant_node(graph, operation)
                    if not updated['changed']:
                        continue
                    stale_roots.update(updated['stale_roots'])
                    pending_artifact_state_resets.append((updated['node_id'], updated['artifact_name']))
                    pending_input_heads.append((updated['node_id'], updated['artifact_name']))
                elif op_type == 'update_organizer_ports':
                    removed_targets = self._update_organizer_ports(graph, operation)
                    stale_roots.update(removed_targets)
                elif op_type == 'update_area_style':
                    self._update_area_style(graph, operation)
                elif op_type == 'update_note_node':
                    node_id = operation['node_id']
                    node = next((item for item in graph.nodes if item.id == node_id), None)
                    if node is None or node.kind != NodeKind.NOTE:
                        raise GraphValidationError(f'Unknown note node `{node_id}`.')
                    node.ui.update(text=operation['text'], color=operation['color'])
                elif op_type == 'update_node_frozen':
                    pending_editor_stops.extend(self._update_frozen(graph, operation))
                elif op_type == 'delete_node':
                    pending_tombstones.append(self._prepare_tombstone_node(graph, str(operation['node_id'])))
                    deleted = self._delete_node(graph, str(operation['node_id']))
                    stale_roots.update(deleted['stale_roots'])
                    interruption_roots.add(str(deleted['node_id']))
                    if deleted['delete_notebook_file']:
                        pending_notebook_deletes.append(str(deleted['node_id']))
                        pending_editor_stops.append(str(deleted['node_id']))
                    if deleted['delete_dashboard_file']:
                        pending_dashboard_deletes.append(str(deleted['node_id']))
                    pending_dashboard_ref_deletes.append(str(deleted['node_id']))
                else:
                    raise GraphValidationError(f'Unsupported graph operation `{op_type}`.')
            self._validate_graph(graph)
            interruption_roots.update(stale_roots)
            tombstone_mutations = self._publish_tombstones(pending_tombstones)
            if interruption_roots and self.project_service.run_service is not None:
                active_run_interruption = self.project_service.run_service.interrupt_active_run_if_nodes_affected(
                    sorted(interruption_roots),
                    graph,
                )
            graph = self.project_service.write_graph(graph)
            with state_db.transaction():
                for node in created_incarnations:
                    state_db.register_node_incarnation(node.incarnation_id, node.id, node.kind.value)
            for node_id, source in pending_notebook_creates:
                self.project_service.require_project().paths.notebook_path(node_id).write_text(source, encoding='utf-8')
            for node_id in pending_editor_stops:
                if self.project_service.run_service is not None:
                    self.project_service.run_service.session_manager.stop_by_node(node_id)
            with state_db.transaction():
                for node_id, artifact_name in pending_artifact_state_resets:
                    state_db.delete_artifact_state(node_id, artifact_name)
                for node_id, artifact_name in pending_input_heads:
                    state_db.ensure_artifact_head(node_id, artifact_name, ArtifactState.PENDING)
            constant_value_node_ids = {node_id for node_id, _, _ in pending_constant_values}
            for node_id, _artifact_name in pending_input_heads:
                node = next(entry for entry in graph.nodes if entry.id == node_id)
                if node.kind == NodeKind.CONSTANT and node_id not in constant_value_node_ids:
                    self.project_service.record_undefined_constant_notice(node)
            for node_id, value, value_json in pending_constant_values:
                from bulletjournal.services.artifact_service import ArtifactService  # local import to avoid cycle

                ArtifactService(self.project_service).set_constant_value(
                    node_id,
                    value,
                    value_json=value_json,
                    propagate_downstream_stale=False,
                    interrupt_active_run=False,
                )
            for node_id in pending_notebook_deletes:
                path = self.project_service.require_project().paths.notebook_path(node_id)
                if path.exists():
                    path.unlink()
                self._delete_notebook_output_cache(node_id)
            for old_node_id, new_node_id, rewritten_source in pending_notebook_renames:
                old_path = self.project_service.require_project().paths.notebook_path(old_node_id)
                new_path = self.project_service.require_project().paths.notebook_path(new_node_id)
                if new_path.exists():
                    raise GraphValidationError(f'Notebook file `{new_path.name}` already exists.')
                if old_path.exists():
                    if rewritten_source is None:
                        old_path.rename(new_path)
                    else:
                        new_path.write_text(rewritten_source, encoding='utf-8')
                        old_path.unlink()
                self._delete_notebook_output_cache(old_node_id)
                self._delete_notebook_output_cache(new_node_id)
            if self.project_service.dashboard_service is not None:
                for old_node_id, new_node_id, title in pending_dashboard_renames:
                    self.project_service.dashboard_service.rename_dashboard(old_node_id, new_node_id, title=title)
            for old_node_id, new_node_id in pending_state_renames:
                self.project_service.require_project().state_db.rename_node_state(old_node_id, new_node_id)
            for node_id in pending_state_deletes:
                self.project_service.require_project().state_db.delete_node_state(node_id)
                self._delete_execution_logs(node_id)
            if self.project_service.dashboard_service is not None:
                for old_node_id, new_node_id in pending_dashboard_ref_renames:
                    self.project_service.dashboard_service.rename_node_references(old_node_id, new_node_id)
                for node_id in pending_dashboard_ref_deletes:
                    self.project_service.dashboard_service.remove_node_references(node_id)
                for dashboard_id in pending_dashboard_deletes:
                    self.project_service.dashboard_service.delete_dashboard_file(dashboard_id)
            self._reparse_notebooks(notebooks_to_reparse)
            if self.project_service.dashboard_service is not None:
                for dashboard in pending_dashboard_creates:
                    self.project_service.dashboard_service.materialize_template_dashboard(**dashboard)
            if stale_roots:
                self.mark_nodes_and_downstream_stale(sorted(stale_roots))
                self.restore_nodes_and_downstream_ready_if_lineage_matches(sorted(stale_roots))
            if active_run_interruption:
                self.project_service.run_service.recheck_queue()
        self.project_service.create_automatic_checkpoint_if_due()
        snapshot = self.project_service.graph_patch_payload()
        response = {
            **snapshot,
            'interrupted_run': active_run_interruption,
            'tombstone_mutations': tombstone_mutations,
        }
        if request_id:
            state_db.cache_mutation_response(request_id, response)
        return response

    def remove_edges_for_port_changes(
        self,
        *,
        node_id: str,
        removed_source_ports: list[str],
        removed_target_ports: list[str],
    ) -> list[dict[str, Any]]:
        graph = self.project_service.graph()
        kept_edges: list[Edge] = []
        removed: list[dict[str, Any]] = []
        stale_roots: set[str] = set()
        for edge in graph.edges:
            remove = False
            if edge.source_node == node_id and edge.source_port in removed_source_ports:
                remove = True
                stale_roots.update(input_consumers(graph, edge.target_node, edge.target_port))
            if edge.target_node == node_id and edge.target_port in removed_target_ports:
                remove = True
                stale_roots.add(node_id)
            if remove:
                removed.append(edge.to_dict())
            else:
                kept_edges.append(edge)
        if removed:
            graph.edges = kept_edges
            self.project_service.write_graph(graph)
            if stale_roots:
                self.mark_nodes_and_downstream_stale(sorted(stale_roots))
        return removed

    def mark_downstream_stale(self, node_ids: list[str]) -> None:
        graph = self.project_service.graph()
        affected: set[str] = set()
        for node_id in node_ids:
            affected.update(downstream_closure(graph, node_id))
        self._mark_nodes_stale(sorted(affected), graph)

    def mark_nodes_and_downstream_stale(self, node_ids: list[str]) -> None:
        graph = self.project_service.graph()
        affected: set[str] = set(node_ids)
        for node_id in node_ids:
            affected.update(downstream_closure(graph, node_id))
        self._mark_nodes_stale(sorted(affected), graph)

    def restore_nodes_and_downstream_ready_if_lineage_matches(self, node_ids: list[str]) -> None:
        graph = self.project_service.graph()
        if not node_ids:
            return
        affected: set[str] = set(node_ids)
        for node_id in node_ids:
            affected.update(downstream_closure(graph, node_id))
        ordered_ids = [node_id for node_id in topological_nodes(graph) if node_id in affected]
        for node_id in ordered_ids:
            self._restore_ready_outputs_for_node(node_id, graph)

    def _mark_nodes_stale(self, node_ids: list[str], graph: GraphData) -> None:
        project = self.project_service.require_project()
        if not node_ids:
            return
        for downstream_node in node_ids:
            try:
                interface = self.project_service.latest_interface(downstream_node)
            except NotFoundError:
                continue
            if interface is None:
                continue
            if notebook_uses_execution_head(self.project_service, downstream_node, interface):
                execution_head = project.state_db.get_notebook_execution_head(downstream_node)
                if execution_head is None:
                    project.state_db.ensure_notebook_execution_head(downstream_node, ArtifactState.PENDING)
                elif execution_head.get('last_run_finished_at') is None:
                    if execution_head['state'] != ArtifactState.PENDING.value:
                        project.state_db.set_notebook_execution_head_state(downstream_node, ArtifactState.PENDING)
                elif execution_head['state'] != ArtifactState.STALE.value:
                    project.state_db.set_notebook_execution_head_state(downstream_node, ArtifactState.STALE)
            for port in interface.get('outputs', []):
                head = project.state_db.get_artifact_head(downstream_node, port['name'])
                if head and head['current_version_id'] is not None:
                    old_state = head['state']
                    if old_state != ArtifactState.STALE.value:
                        project.state_db.set_artifact_head_state(downstream_node, port['name'], ArtifactState.STALE)
                        self.project_service.event_service.publish(
                            'artifact.state_changed',
                            project_id=project.metadata.project_id,
                            graph_version=int(graph.meta['graph_version']),
                            payload={
                                'node_id': downstream_node,
                                'artifact_name': port['name'],
                                'old_state': old_state,
                                'new_state': ArtifactState.STALE.value,
                            },
                        )
            for asset in project.state_db.list_asset_heads(node_id=downstream_node):
                if asset.get('current_asset_version_id') is None:
                    continue
                old_state = asset['state']
                if old_state == ArtifactState.STALE.value:
                    continue
                project.state_db.set_asset_head_state(downstream_node, str(asset['asset_name']), ArtifactState.STALE)
                self.project_service.event_service.publish(
                    'asset.state_changed',
                    project_id=project.metadata.project_id,
                    graph_version=int(graph.meta['graph_version']),
                    payload={
                        'node_id': downstream_node,
                        'asset_name': asset['asset_name'],
                        'old_state': old_state,
                        'new_state': ArtifactState.STALE.value,
                    },
                )

    def _restore_ready_outputs_for_node(self, node_id: str, graph: GraphData) -> None:
        project = self.project_service.require_project()
        node = next((item for item in graph.nodes if item.id == node_id), None)
        if node is None or node.kind != NodeKind.NOTEBOOK:
            return
        interface = self.project_service.latest_interface(node_id)
        if interface is None:
            return
        source_hash = interface.get('source_hash')
        if not isinstance(source_hash, str) or not source_hash:
            return

        if notebook_uses_execution_head(self.project_service, node_id, interface):
            execution_head = project.state_db.get_notebook_execution_head(node_id)
            if execution_head is not None and execution_head.get('last_run_finished_at') is not None:
                lineage = lineage_metadata_for_notebook(self.project_service, node_id, graph)
                if (
                    execution_head.get('state') == ArtifactState.STALE.value
                    and lineage is not None
                    and execution_head.get('source_hash') == lineage['source_hash']
                    and execution_head.get('upstream_data_hash') == lineage['upstream_data_hash']
                    and execution_head.get('upstream_code_hash') == lineage['upstream_code_hash']
                ):
                    project.state_db.set_notebook_execution_head_state(node_id, ArtifactState.READY)

        input_hashes: list[str] = []
        input_code_hashes: list[str] = []
        for port in interface.get('inputs', []):
            metadata = self._lineage_metadata_for_input(node_id, port, graph)
            if metadata is None:
                return
            input_hashes.append(metadata['artifact_hash'])
            input_code_hashes.append(metadata['upstream_code_hash'])

        for port in interface.get('outputs', []):
            artifact_name = str(port['name'])
            head = project.state_db.get_artifact_head(node_id, artifact_name)
            if head is None or head.get('current_version_id') is None:
                continue
            if head['state'] != ArtifactState.STALE.value:
                continue
            expected_upstream_data_hash = combine_hashes([source_hash, f'{node_id}/{artifact_name}', *input_hashes])
            expected_upstream_code_hash = combine_hashes(
                [source_hash, f'{node_id}/{artifact_name}', *input_code_hashes]
            )
            if (
                head.get('source_hash') != source_hash
                or head.get('upstream_data_hash') != expected_upstream_data_hash
                or head.get('upstream_code_hash') != expected_upstream_code_hash
            ):
                continue
            project.state_db.restore_artifact_head_ready(node_id, artifact_name)
            self.project_service.event_service.publish(
                'artifact.state_changed',
                project_id=project.metadata.project_id,
                graph_version=int(graph.meta['graph_version']),
                payload={
                    'node_id': node_id,
                    'artifact_name': artifact_name,
                    'old_state': ArtifactState.STALE.value,
                    'new_state': ArtifactState.READY.value,
                },
            )

        for asset in project.state_db.list_asset_heads(node_id=node_id):
            asset_name = str(asset['asset_name'])
            if asset.get('current_asset_version_id') is None or asset['state'] != ArtifactState.STALE.value:
                continue
            objects_valid = True
            for item in asset.get('objects', []):
                artifact_hash = str(item.get('artifact_hash') or '')
                record = project.state_db.get_object_record(artifact_hash)
                if record is None or record.get('gc_state') != 'active':
                    objects_valid = False
                    break
                try:
                    project.object_store.verify_object(artifact_hash, int(record['size_bytes']))
                except (OSError, ValueError):
                    objects_valid = False
                    break
            if not objects_valid:
                continue
            expected_upstream_data_hash = combine_hashes([source_hash, f'{node_id}/{asset_name}', *input_hashes])
            expected_upstream_code_hash = combine_hashes([source_hash, f'{node_id}/{asset_name}', *input_code_hashes])
            if (
                asset.get('source_hash') != source_hash
                or asset.get('upstream_data_hash') != expected_upstream_data_hash
                or asset.get('upstream_code_hash') != expected_upstream_code_hash
            ):
                continue
            project.state_db.restore_asset_head_ready(node_id, asset_name)
            self.project_service.event_service.publish(
                'asset.state_changed',
                project_id=project.metadata.project_id,
                graph_version=int(graph.meta['graph_version']),
                payload={
                    'node_id': node_id,
                    'asset_name': asset_name,
                    'old_state': ArtifactState.STALE.value,
                    'new_state': ArtifactState.READY.value,
                },
            )

    def _lineage_metadata_for_input(
        self,
        node_id: str,
        port: dict[str, Any],
        graph: GraphData,
    ) -> dict[str, str] | None:
        binding = resolve_input_binding(graph, node_id=node_id, input_name=str(port['name']))
        if binding is None:
            if bool(port.get('has_default', False)):
                return {
                    'artifact_hash': hash_json(port.get('default')),
                    'upstream_code_hash': 'default',
                }
            return None
        head = self.project_service.require_project().state_db.get_artifact_head(
            binding[0],
            binding[1],
        )
        if head is None or head.get('current_version_id') is None:
            return None
        if head.get('state') != ArtifactState.READY.value:
            return None
        artifact_hash = head.get('artifact_hash')
        upstream_code_hash = head.get('upstream_code_hash')
        if not isinstance(artifact_hash, str) or not artifact_hash:
            return None
        if not isinstance(upstream_code_hash, str) or not upstream_code_hash:
            return None
        return {
            'artifact_hash': artifact_hash,
            'upstream_code_hash': upstream_code_hash,
        }

    def _add_notebook_node(self, graph: GraphData, operation: dict[str, Any]) -> tuple[str, str, dict[str, Any]]:
        node_id = str(operation['node_id'])
        title = str(operation['title'])
        if any(node.id == node_id for node in graph.nodes):
            raise GraphValidationError(f'Node `{node_id}` already exists.')
        template_ref = operation.get('template_ref')
        source_text = operation.get('source_text')
        inputs = operation.get('inputs')
        if inputs is not None and (template_ref is not None or source_text is not None):
            raise GraphValidationError('Notebook inputs cannot be combined with a template or inline source.')
        ui = operation.get('ui')
        template = (
            self.project_service.template_service.resolve_template_source(str(template_ref), allow_inactive=False)
            if template_ref
            else None
        )
        node = Node(
            id=node_id,
            kind=NodeKind.NOTEBOOK,
            title=title,
            path=self.project_service.require_project().paths.notebook_relpath(node_id),
            template=None
            if template_ref is None or source_text is not None or str(template_ref) == 'builtin/empty_notebook'
            else self.project_service.template_service.template_ref(str(template_ref)),
            ui=dict(ui) if isinstance(ui, dict) else {},
        )
        graph.nodes.append(node)
        graph.layout.append(self._layout_entry(node_id, operation))
        if source_text is not None:
            source = self.project_service.template_service.render_notebook_template_source(
                str(source_text), node_id=node_id
            )
        elif template is None:
            source = self.project_service.template_service.render_resolved_notebook_template_source(
                'builtin/empty_notebook', node_id=node_id
            )
        else:
            source = self.project_service.template_service.render_template_source(
                template,
                node_id=node_id,
            )
        if inputs is not None:
            source = render_notebook_inputs(source, inputs)
        interface = self._inline_notebook_interface(source_text=source, node_id=node_id)
        return node_id, source, interface

    def _add_constant_node(self, graph: GraphData, operation: dict[str, Any]) -> tuple[str, str]:
        node_id = str(operation['node_id'])
        title = str(operation.get('title') or 'Constant')
        if any(node.id == node_id for node in graph.nodes):
            raise GraphValidationError(f'Node `{node_id}` already exists.')
        data_type = str(operation.get('data_type') or '').strip()
        if not data_type:
            raise GraphValidationError('Constant blocks require a `data_type`.')
        ui = operation.get('ui')
        resolved_ui = {**(ui if isinstance(ui, dict) else {})}
        resolved_ui['artifact_name'] = str(
            operation.get('artifact_name') or resolved_ui.get('artifact_name') or 'value'
        )
        resolved_ui['data_type'] = data_type
        graph.nodes.append(
            Node(
                id=node_id,
                kind=NodeKind.CONSTANT,
                title=title,
                ui=resolved_ui,
            )
        )
        graph.layout.append(self._layout_entry(node_id, operation))
        return node_id, str(resolved_ui['artifact_name'])

    def _add_organizer_node(self, graph: GraphData, operation: dict[str, Any]) -> str:
        node_id = str(operation['node_id'])
        title = str(operation.get('title') or 'Organizer')
        if any(node.id == node_id for node in graph.nodes):
            raise GraphValidationError(f'Node `{node_id}` already exists.')
        ui = operation.get('ui')
        resolved_ui = (
            {**({'organizer_ports': []}), **ui}
            if isinstance(ui, dict)
            else {
                'organizer_ports': [],
            }
        )
        resolved_ui['organizer_ports'] = _coerce_organizer_ports(resolved_ui.get('organizer_ports', []))
        graph.nodes.append(
            Node(
                id=node_id,
                kind=NodeKind.ORGANIZER,
                title=title,
                ui=resolved_ui,
            )
        )
        graph.layout.append(self._layout_entry(node_id, operation))
        return node_id

    def _add_area_node(self, graph: GraphData, operation: dict[str, Any]) -> str:
        node_id = str(operation['node_id'])
        title = 'Area' if operation.get('title') is None else str(operation.get('title'))
        if any(node.id == node_id for node in graph.nodes):
            raise GraphValidationError(f'Node `{node_id}` already exists.')
        ui = operation.get('ui')
        resolved_ui = _coerce_area_ui(ui)
        graph.nodes.append(
            Node(
                id=node_id,
                kind=NodeKind.AREA,
                title=title,
                ui=resolved_ui,
            )
        )
        graph.layout.append(self._layout_entry(node_id, operation))
        return node_id

    def _add_note_node(self, graph: GraphData, operation: dict[str, Any]) -> Node:
        node_id = str(operation['node_id'])
        if any(node.id == node_id for node in graph.nodes):
            raise GraphValidationError(f'Node `{node_id}` already exists.')
        node = Node(
            id=node_id,
            kind=NodeKind.NOTE,
            title=operation.get('title') or 'Note',
            ui={'text': operation.get('text', ''), 'color': operation.get('color', 'yellow')},
        )
        graph.nodes.append(node)
        graph.layout.append(self._layout_entry(node_id, {'w': 300, 'h': 300, **operation}))
        return node

    def _add_dashboard_node(self, graph: GraphData, operation: dict[str, Any]) -> str:
        node_id = str(operation['node_id'])
        title = str(operation.get('title') or 'Dashboard')
        if any(node.id == node_id for node in graph.nodes):
            raise GraphValidationError(f'Node `{node_id}` already exists.')
        ui = operation.get('ui') if isinstance(operation.get('ui'), dict) else {}
        graph.nodes.append(
            Node(
                id=node_id,
                kind=NodeKind.DASHBOARD,
                title=title,
                ui={
                    'source_count': int(ui.get('source_count', 0)),
                    'panel_count': int(ui.get('panel_count', 0)),
                },
            )
        )
        graph.layout.append(self._layout_entry(node_id, operation))
        return node_id

    def _add_pipeline_template(self, graph: GraphData, operation: dict[str, Any]) -> dict[str, list[Any]]:
        template_ref = str(operation['template_ref'])
        pipeline = self.project_service.template_service.resolve_pipeline_template(template_ref, allow_inactive=False)
        definition = pipeline.definition
        nodes = definition.get('nodes')
        edges = definition.get('edges')
        layout_rows = definition.get('layout')
        if not isinstance(nodes, list) or not isinstance(edges, list) or not isinstance(layout_rows, list):
            raise GraphValidationError(f'Pipeline template `{template_ref}` is malformed.')

        layout_by_node = {
            str(item['node_id']): item
            for item in layout_rows
            if isinstance(item, dict) and item.get('node_id') is not None
        }
        min_x = min((int(item.get('x', 0)) for item in layout_rows if isinstance(item, dict)), default=0)
        min_y = min((int(item.get('y', 0)) for item in layout_rows if isinstance(item, dict)), default=0)
        offset_x = int(operation.get('x', 80)) - min_x
        offset_y = int(operation.get('y', 80)) - min_y
        node_id_suffix = _normalize_node_id_suffix(operation.get('node_id_suffix'))

        notebook_creates: list[tuple[str, str]] = []
        input_heads: list[tuple[str, str]] = []
        constant_values: list[tuple[str, Any, str | None]] = []
        dashboard_creates: list[dict[str, Any]] = []
        node_id_map: dict[str, str] = {}
        dashboard_templates: list[tuple[str, str, dict[str, Any]]] = []
        interfaces_by_node: dict[str, dict[str, Any]] = self.project_service.template_service.pipeline_node_interfaces(
            definition
        )

        for raw_node in nodes:
            if not isinstance(raw_node, dict):
                raise GraphValidationError(f'Pipeline template `{template_ref}` contains an invalid node entry.')
            template_node_id = str(raw_node.get('id') or '').strip()
            if not template_node_id:
                raise GraphValidationError(f'Pipeline template `{template_ref}` contains a node without an id.')
            layout = layout_by_node.get(template_node_id)
            if layout is None:
                raise GraphValidationError(
                    f'Pipeline template `{template_ref}` is missing layout for `{template_node_id}`.'
                )
            kind = str(raw_node.get('kind') or '')
            resolved_node_id = f'{template_node_id}{node_id_suffix}' if node_id_suffix else template_node_id
            if any(node.id == resolved_node_id for node in graph.nodes) or resolved_node_id in node_id_map.values():
                raise GraphValidationError(
                    f'Pipeline template `{template_ref}` would create duplicate node `{resolved_node_id}`. '
                    'Use a suffix to instantiate it.'
                )
            resolved_title = str(raw_node.get('title') or template_node_id)
            if kind == NodeKind.NOTEBOOK.value:
                notebook_template = self.project_service.template_service.resolve_template_source(
                    str(raw_node.get('template_ref') or ''), allow_inactive=False
                )
                add_operation = {
                    'node_id': resolved_node_id,
                    'title': notebook_template.title,
                    'template_ref': raw_node.get('template_ref'),
                    'ui': raw_node.get('ui'),
                    'x': int(layout.get('x', 80)) + offset_x,
                    'y': int(layout.get('y', 80)) + offset_y,
                    'w': int(layout.get('w', 320)),
                    'h': int(layout.get('h', 220)),
                }
                node_id, source, _interface = self._add_notebook_node(graph, add_operation)
                notebook_creates.append((node_id, source))
            elif kind == NodeKind.CONSTANT.value:
                artifact_name = _pipeline_constant_artifact_name(raw_node)
                data_type = str(raw_node.get('data_type') or '').strip()
                if not data_type and isinstance(raw_node.get('ui'), dict):
                    data_type = str(raw_node['ui'].get('data_type') or '').strip()
                node_id, artifact_name = self._add_constant_node(
                    graph,
                    {
                        'node_id': resolved_node_id,
                        'title': resolved_title,
                        'artifact_name': artifact_name,
                        'data_type': data_type,
                        'ui': raw_node.get('ui') if isinstance(raw_node.get('ui'), dict) else None,
                        'x': int(layout.get('x', 80)) + offset_x,
                        'y': int(layout.get('y', 80)) + offset_y,
                        'w': int(layout.get('w', 180)),
                        'h': int(layout.get('h', 120)),
                    },
                )
                input_heads.append((node_id, artifact_name))
                if 'value' in raw_node:
                    constant_values.append((node_id, raw_node.get('value'), None))
            elif kind == NodeKind.ORGANIZER.value:
                add_operation = {
                    'node_id': resolved_node_id,
                    'title': resolved_title,
                    'ui': raw_node.get('ui') if isinstance(raw_node.get('ui'), dict) else None,
                    'x': int(layout.get('x', 80)) + offset_x,
                    'y': int(layout.get('y', 80)) + offset_y,
                    'w': int(layout.get('w', 160)),
                    'h': int(layout.get('h', 120)),
                }
                self._add_organizer_node(graph, add_operation)
            elif kind == NodeKind.AREA.value:
                add_operation = {
                    'node_id': resolved_node_id,
                    'title': resolved_title,
                    'ui': raw_node.get('ui') if isinstance(raw_node.get('ui'), dict) else None,
                    'x': int(layout.get('x', 80)) + offset_x,
                    'y': int(layout.get('y', 80)) + offset_y,
                    'w': int(layout.get('w', 480)),
                    'h': int(layout.get('h', 280)),
                }
                self._add_area_node(graph, add_operation)
            elif kind == NodeKind.NOTE.value:
                ui = raw_node.get('ui', {})
                self._add_note_node(
                    graph,
                    {
                        **layout,
                        'node_id': resolved_node_id,
                        'title': resolved_title,
                        'text': ui.get('text', ''),
                        'color': ui.get('color', 'yellow'),
                        'x': int(layout.get('x', 80)) + offset_x,
                        'y': int(layout.get('y', 80)) + offset_y,
                    },
                )
            elif kind == NodeKind.DASHBOARD.value:
                add_operation = {
                    'node_id': resolved_node_id,
                    'title': resolved_title,
                    'x': int(layout.get('x', 80)) + offset_x,
                    'y': int(layout.get('y', 80)) + offset_y,
                    'w': int(layout.get('w', 240)),
                    'h': int(layout.get('h', 140)),
                }
                self._add_dashboard_node(graph, add_operation)
                dashboard_payload = raw_node.get('dashboard')
                if not isinstance(dashboard_payload, dict):
                    raise GraphValidationError(
                        f'Pipeline template `{template_ref}` dashboard node '
                        f'`{template_node_id}` is missing `dashboard`.'
                    )
                dashboard_templates.append((resolved_node_id, resolved_title, dashboard_payload))
            else:
                raise GraphValidationError(
                    f'Pipeline template `{template_ref}` contains unsupported node kind `{kind}`.'
                )
            node_id_map[template_node_id] = resolved_node_id

        for raw_edge in edges:
            if not isinstance(raw_edge, dict):
                raise GraphValidationError(f'Pipeline template `{template_ref}` contains an invalid edge entry.')
            source_node = node_id_map.get(str(raw_edge.get('source_node') or ''))
            target_node = node_id_map.get(str(raw_edge.get('target_node') or ''))
            if source_node is None or target_node is None:
                raise GraphValidationError(f'Pipeline template `{template_ref}` references an unknown edge endpoint.')
            source_interface = interfaces_by_node.get(str(raw_edge.get('source_node') or ''))
            target_interface = interfaces_by_node.get(str(raw_edge.get('target_node') or ''))
            if source_interface is None or target_interface is None:
                raise GraphValidationError(f'Pipeline template `{template_ref}` could not resolve node interfaces.')
            self._add_edge_from_interfaces(
                graph,
                {
                    'source_node': source_node,
                    'source_port': str(raw_edge.get('source_port') or ''),
                    'target_node': target_node,
                    'target_port': str(raw_edge.get('target_port') or ''),
                },
                source_interface=source_interface,
                target_interface=target_interface,
            )

        for dashboard_id, dashboard_title, dashboard_payload in dashboard_templates:
            dashboard_creates.append(
                {
                    'dashboard_id': dashboard_id,
                    'title': dashboard_title,
                    'sources': [
                        {'node_id': node_id_map[str(source.get('node_id') or '')]}
                        for source in dashboard_payload.get('sources', [])
                        if isinstance(source, dict) and str(source.get('node_id') or '') in node_id_map
                    ],
                    'panels': [
                        {
                            'panel_id': (
                                f'{node_id_map[str(panel.get("node_id") or "")]}/{panel.get("asset_name") or ""!s}'
                            ),
                            'node_id': node_id_map[str(panel.get('node_id') or '')],
                            'asset_name': str(panel.get('asset_name') or ''),
                            'visible': bool(panel.get('visible', True)),
                            'position': int(panel.get('position', index)),
                            'panel_height': (
                                int(panel.get('panel_height'))
                                if isinstance(panel.get('panel_height'), int)
                                and not isinstance(panel.get('panel_height'), bool)
                                else None
                            ),
                            'modifier_overrides': panel.get('modifier_overrides')
                            if isinstance(panel.get('modifier_overrides'), dict)
                            else {},
                            'override_schema_hash': panel.get('override_schema_hash'),
                        }
                        for index, panel in enumerate(dashboard_payload.get('panels', []))
                        if isinstance(panel, dict) and str(panel.get('node_id') or '') in node_id_map
                    ],
                }
            )

        return {
            'notebook_creates': notebook_creates,
            'dashboard_creates': dashboard_creates,
            'input_heads': input_heads,
            'constant_values': constant_values,
        }

    def _add_edge(
        self,
        graph: GraphData,
        operation: dict[str, Any],
        *,
        pending_interfaces_by_node: dict[str, dict[str, Any]] | None = None,
    ) -> None:
        source_node = str(operation['source_node'])
        target_node = str(operation['target_node'])
        node_ids = {node.id for node in graph.nodes}
        assert_node_exists(node_ids, source_node)
        assert_node_exists(node_ids, target_node)
        source_interface = self._interface_for_graph_node(
            graph,
            source_node,
            pending_interfaces_by_node=pending_interfaces_by_node,
        )
        target_interface = self._interface_for_graph_node(
            graph,
            target_node,
            pending_interfaces_by_node=pending_interfaces_by_node,
        )
        if source_interface is None or target_interface is None:
            raise GraphValidationError('Cannot connect nodes without parsed interfaces.')
        self._add_edge_from_interfaces(
            graph,
            operation,
            source_interface=source_interface,
            target_interface=target_interface,
        )

    def _interface_for_graph_node(
        self,
        graph: GraphData,
        node_id: str,
        *,
        pending_interfaces_by_node: dict[str, dict[str, Any]] | None = None,
    ) -> dict[str, Any] | None:
        if pending_interfaces_by_node is not None and node_id in pending_interfaces_by_node:
            return pending_interfaces_by_node[node_id]
        node = next((item for item in graph.nodes if item.id == node_id), None)
        if node is None:
            return None
        if node.kind == NodeKind.CONSTANT:
            return self.project_service.synthetic_constant_interface(node).to_dict()
        if node.kind == NodeKind.ORGANIZER:
            return organizer_interface_for_node(node).to_dict()
        if node.kind in {NodeKind.AREA, NodeKind.NOTE, NodeKind.DASHBOARD}:
            return {'inputs': [], 'outputs': []}
        return self.project_service.latest_interface(node_id)

    def _inline_notebook_interface(self, *, source_text: str, node_id: str) -> dict[str, Any]:
        return parse_notebook_interface(
            _InlineNotebookSource(source_text=source_text, ref=f'inline:{node_id}', path=f'{node_id}.py'),
            node_id=node_id,
        ).to_dict()

    def _update_constant_node(self, graph: GraphData, operation: dict[str, Any]) -> dict[str, Any]:
        node_id = str(operation['node_id'])
        node = next((item for item in graph.nodes if item.id == node_id), None)
        if node is None or node.kind != NodeKind.CONSTANT:
            raise GraphValidationError(f'Unknown constant node `{node_id}`.')
        next_data_type = str(operation.get('data_type') or '').strip()
        if not next_data_type:
            raise GraphValidationError('Constant blocks require a `data_type`.')
        artifact_name = constant_artifact_name(node)
        if constant_data_type(node) == next_data_type:
            return {'node_id': node_id, 'artifact_name': artifact_name, 'stale_roots': [], 'changed': False}
        node.ui = {
            **node.ui,
            'data_type': next_data_type,
        }
        stale_targets = {
            consumer
            for edge in graph.edges
            if edge.source_node == node_id and edge.source_port == artifact_name
            for consumer in input_consumers(graph, edge.target_node, edge.target_port)
        }
        return {
            'node_id': node_id,
            'artifact_name': artifact_name,
            'stale_roots': sorted(stale_targets),
            'changed': True,
        }

    def _add_edge_from_interfaces(
        self,
        graph: GraphData,
        operation: dict[str, Any],
        *,
        source_interface: dict[str, Any],
        target_interface: dict[str, Any],
    ) -> None:
        source_node = str(operation['source_node'])
        source_port = str(operation['source_port'])
        target_node = str(operation['target_node'])
        target_port = str(operation['target_port'])
        source_type = _port_data_type(source_interface.get('outputs', []), source_port)
        target_type = _port_data_type(target_interface.get('inputs', []), target_port)
        if source_type is None:
            raise GraphValidationError(f'Unknown source port `{source_port}`.')
        if target_type is None:
            raise GraphValidationError(f'Unknown target port `{target_port}`.')
        if not types_compatible(source_type, target_type):
            raise GraphValidationError(f'Cannot connect `{source_type}` to `{target_type}`.')
        edge = Edge(
            id=visible_edge_id(
                Edge(
                    id='',
                    source_node=source_node,
                    source_port=source_port,
                    target_node=target_node,
                    target_port=target_port,
                )
            ),
            source_node=source_node,
            source_port=source_port,
            target_node=target_node,
            target_port=target_port,
        )
        graph.edges = [existing for existing in graph.edges if existing.id != edge.id]
        graph.edges.append(edge)

    def _remove_edge(self, graph: GraphData, edge_id: str) -> Edge | None:
        existing = [edge for edge in graph.edges if edge.id == edge_id]
        if not existing:
            return None
        graph.edges = [edge for edge in graph.edges if edge.id != edge_id]
        return existing[0]

    def _update_layout(self, graph: GraphData, operation: dict[str, Any]) -> None:
        node_id = str(operation['node_id'])
        for index, entry in enumerate(graph.layout):
            if entry.node_id == node_id:
                width = entry.w if operation.get('w') is None else int(operation['w'])
                height = entry.h if operation.get('h') is None else int(operation['h'])
                self._validate_layout_grid_alignment(
                    x=int(operation.get('x', entry.x)),
                    y=int(operation.get('y', entry.y)),
                    w=width,
                    h=height,
                )
                graph.layout[index] = LayoutEntry(
                    node_id=node_id,
                    x=int(operation.get('x', entry.x)),
                    y=int(operation.get('y', entry.y)),
                    w=width,
                    h=height,
                )
                return
        graph.layout.append(self._layout_entry(node_id, operation))

    def _update_title(self, graph: GraphData, operation: dict[str, Any]) -> None:
        node_id = str(operation['node_id'])
        title = str(operation['title'])
        for node in graph.nodes:
            if node.id == node_id:
                node.title = title
                return
        raise GraphValidationError(f'Unknown node `{node_id}`.')

    def _rename_node(self, graph: GraphData, operation: dict[str, Any]) -> dict[str, Any]:
        old_node_id = str(operation['node_id'])
        new_node_id = str(operation.get('new_node_id') or '').strip()
        title = str(operation.get('title') or '').strip()
        node = next((entry for entry in graph.nodes if entry.id == old_node_id), None)
        if node is None:
            raise GraphValidationError(f'Unknown node `{old_node_id}`.')
        if not new_node_id:
            raise GraphValidationError('Node ID is required.')
        if not title:
            raise GraphValidationError('Node title is required.')
        if new_node_id != old_node_id:
            self._assert_notebook_node_id_change_allowed(node)
        if new_node_id != old_node_id and any(entry.id == new_node_id for entry in graph.nodes):
            raise GraphValidationError(f'Node `{new_node_id}` already exists.')
        if node.kind == NodeKind.NOTEBOOK and new_node_id != old_node_id:
            next_path = self.project_service.require_project().paths.notebook_path(new_node_id)
            if next_path.exists():
                raise GraphValidationError(f'Notebook file `{next_path.name}` already exists.')
        if new_node_id == old_node_id:
            node.title = title
            return {
                'old_node_id': old_node_id,
                'new_node_id': new_node_id,
                'rename_notebook_file': False,
                'rename_dashboard_file': False,
                'title': title,
                'interface': self._interface_for_graph_node(graph, new_node_id),
            }
        node.id = new_node_id
        node.title = title
        if node.kind == NodeKind.NOTEBOOK:
            node.path = self.project_service.require_project().paths.notebook_relpath(new_node_id)
        for layout in graph.layout:
            if layout.node_id == old_node_id:
                layout.node_id = new_node_id
        for edge in graph.edges:
            if edge.source_node == old_node_id:
                edge.source_node = new_node_id
            if edge.target_node == old_node_id:
                edge.target_node = new_node_id
            edge.id = visible_edge_id(edge)
        return {
            'old_node_id': old_node_id,
            'new_node_id': new_node_id,
            'rename_notebook_file': node.kind == NodeKind.NOTEBOOK,
            'rename_dashboard_file': node.kind == NodeKind.DASHBOARD,
            'title': title,
            'interface': self._renamed_notebook_interface(node=node, old_node_id=old_node_id),
        }

    def _renamed_notebook_interface(self, *, node: Node, old_node_id: str) -> dict[str, Any] | None:
        if node.kind != NodeKind.NOTEBOOK:
            return None
        existing = self.project_service.latest_interface(old_node_id)
        if existing is None:
            return None
        return {
            **existing,
            'node_id': node.id,
        }

    def _renamed_notebook_source(self, *, old_node_id: str, new_node_id: str) -> str | None:
        old_path = self.project_service.require_project().paths.notebook_path(old_node_id)
        if not old_path.exists():
            return None
        source_text = old_path.read_text(encoding='utf-8')
        return self.project_service.template_service.render_notebook_template_source(
            source_text,
            node_id=new_node_id,
        )

    def _assert_notebook_node_id_change_allowed(self, node: Node) -> None:
        if node.kind != NodeKind.NOTEBOOK or self.project_service.run_service is None:
            return
        if self.project_service.run_service.session_manager.get_by_node(node.id) is None:
            orchestrator_state = self.project_service.run_service.orchestrator_state().get(node.id)
            if orchestrator_state is None or orchestrator_state.get('status') not in {'queued', 'running'}:
                return
            if orchestrator_state.get('status') == 'running':
                raise GraphValidationError(
                    'This notebook ID cannot be changed while it is running. Wait for it to finish first.'
                )
            raise GraphValidationError(
                'This notebook ID cannot be changed while it is queued for execution. '
                'Wait for it to start or finish first.'
            )
        raise GraphValidationError('This notebook ID cannot be changed while an editor is open. Close it first.')

    def _update_organizer_ports(self, graph: GraphData, operation: dict[str, Any]) -> list[str]:
        node_id = str(operation['node_id'])
        ports = _coerce_organizer_ports(operation.get('ports', []))
        node = next((item for item in graph.nodes if item.id == node_id), None)
        if node is None or node.kind != NodeKind.ORGANIZER:
            raise GraphValidationError(f'Unknown organizer node `{node_id}`.')
        previous_ports = organizer_ports_from_ui(node.ui)
        next_by_key = {port['key']: port for port in ports}
        removed_keys = [previous['key'] for previous in previous_ports if previous['key'] not in next_by_key]
        changed_keys = {
            previous['key']
            for previous in previous_ports
            if previous['key'] in next_by_key and next_by_key[previous['key']]['data_type'] != previous['data_type']
        }
        stale_roots = sorted(
            {
                consumer
                for edge in graph.edges
                if edge.source_node == node_id and edge.source_port in set(removed_keys) | changed_keys
                for consumer in input_consumers(graph, edge.target_node, edge.target_port)
            }
        )
        if removed_keys:
            graph.edges = [
                edge
                for edge in graph.edges
                if not (
                    (edge.source_node == node_id and edge.source_port in removed_keys)
                    or (edge.target_node == node_id and edge.target_port in removed_keys)
                )
            ]
        node.ui = {**node.ui, 'organizer_ports': ports}
        return stale_roots

    def _update_area_style(self, graph: GraphData, operation: dict[str, Any]) -> None:
        node_id = str(operation['node_id'])
        node = next((item for item in graph.nodes if item.id == node_id), None)
        if node is None or node.kind != NodeKind.AREA:
            raise GraphValidationError(f'Unknown area node `{node_id}`.')
        node.ui = {
            **node.ui,
            **_coerce_area_ui(
                {
                    'title_position': operation.get('title_position'),
                    'area_color': operation.get('color'),
                    'area_filled': operation.get('filled'),
                }
            ),
        }

    def _update_frozen(self, graph: GraphData, operation: dict[str, Any]) -> list[str]:
        node_id = str(operation['node_id'])
        frozen = bool(operation.get('frozen', False))
        target_node = next((node for node in graph.nodes if node.id == node_id), None)
        if target_node is None:
            raise GraphValidationError(f'Unknown node `{node_id}`.')
        if not frozen:
            unfrozen_ids = set(downstream_closure(graph, node_id)) | {node_id}
            for node in graph.nodes:
                if node.id not in unfrozen_ids:
                    continue
                node.ui = {**node.ui, 'frozen': False}
            return []

        blockers = self.project_service.active_editor_upstream_blockers_for_freeze(node_id, graph=graph)
        if blockers:
            raise GraphValidationError(self.project_service.freeze_upstream_editor_block_message(blockers))

        frozen_ids: list[str] = []
        for node in self.project_service.freeze_targets_for_node(node_id, graph=graph):
            if not node.ui.get('frozen'):
                frozen_ids.append(node.id)
            node.ui = {**node.ui, 'frozen': True}
        return frozen_ids

    def _assert_operations_allowed_with_frozen_blocks(
        self,
        graph: GraphData,
        operations: list[dict[str, Any]],
    ) -> None:
        for operation in operations:
            blockers = self._frozen_block_blockers_for_operation(graph, operation)
            if blockers:
                raise GraphValidationError(self.project_service.freeze_block_message(blockers))

    def _frozen_block_blockers_for_operation(
        self,
        graph: GraphData,
        operation: dict[str, Any],
    ) -> list[Node]:
        op_type = operation['type']
        if op_type == 'add_edge':
            return self.project_service.frozen_block_blockers_for_stale_roots(
                [str(operation['target_node'])], graph=graph
            )
        if op_type == 'remove_edge':
            edge_id = str(operation['edge_id'])
            edge = next((item for item in graph.edges if item.id == edge_id), None)
            if edge is None:
                return []
            return self.project_service.frozen_block_blockers_for_stale_roots([edge.target_node], graph=graph)
        if op_type == 'update_organizer_ports':
            node_id = str(operation['node_id'])
            return self.project_service.frozen_block_blockers_for_node_edit(node_id, graph=graph)
        if op_type == 'update_constant_node':
            node_id = str(operation['node_id'])
            return self.project_service.frozen_block_blockers_for_node_edit(node_id, graph=graph)
        if op_type == 'rename_node':
            node_id = str(operation['node_id'])
            return self.project_service.frozen_block_blockers_for_node_edit(node_id, graph=graph)
        if op_type == 'update_area_style':
            node_id = str(operation['node_id'])
            node = next((item for item in graph.nodes if item.id == node_id), None)
            if node is not None and node.kind == NodeKind.AREA:
                return []
            return self.project_service.frozen_block_blockers_for_node_edit(node_id, graph=graph)
        if op_type != 'delete_node':
            return []
        node_id = str(operation['node_id'])
        node = next((item for item in graph.nodes if item.id == node_id), None)
        blockers = []
        if node is not None and node.kind != NodeKind.AREA and self.project_service.block_is_frozen(node):
            blockers.append(node)
        stale_roots = sorted(
            {
                consumer
                for edge in graph.edges
                if edge.source_node == node_id
                for consumer in input_consumers(graph, edge.target_node, edge.target_port)
            }
        )
        downstream_blockers = self.project_service.frozen_block_blockers_for_stale_roots(
            stale_roots,
            graph=graph,
        )
        seen = {item.id for item in blockers}
        for blocker in downstream_blockers:
            if blocker.id not in seen:
                blockers.append(blocker)
                seen.add(blocker.id)
        return blockers

    def _delete_node(self, graph: GraphData, node_id: str) -> dict[str, Any]:
        existing = next((node for node in graph.nodes if node.id == node_id), None)
        if existing is None:
            raise NotFoundError(f'Unknown node `{node_id}`.')
        stale_roots = sorted({edge.target_node for edge in graph.edges if edge.source_node == node_id})
        graph.nodes = [node for node in graph.nodes if node.id != node_id]
        graph.edges = [edge for edge in graph.edges if edge.source_node != node_id and edge.target_node != node_id]
        graph.layout = [entry for entry in graph.layout if entry.node_id != node_id]
        return {
            'node_id': node_id,
            'delete_notebook_file': existing.kind == NodeKind.NOTEBOOK,
            'delete_dashboard_file': existing.kind == NodeKind.DASHBOARD,
            'stale_roots': stale_roots,
        }

    def _prepare_tombstone_node(self, graph: GraphData, node_id: str) -> dict[str, Any]:
        project = self.project_service.require_project()
        node = next((item for item in graph.nodes if item.id == node_id), None)
        if node is None:
            raise NotFoundError(f'Unknown node `{node_id}`.')
        layout = next((item for item in graph.layout if item.node_id == node_id), None)
        endpoint_incarnations = {item.id: item.incarnation_id for item in graph.nodes}
        edges = [
            {
                **edge.to_dict(),
                'source_incarnation_id': endpoint_incarnations[edge.source_node],
                'target_incarnation_id': endpoint_incarnations[edge.target_node],
            }
            for edge in graph.edges
            if edge.source_node == node_id or edge.target_node == node_id
        ]
        tombstone_id = str(uuid.uuid4())
        mutation_id = str(uuid.uuid4())
        deleted_at = utc_now_iso()
        retention_seconds = int(project.state_db.get_project_meta('gc_tombstone_retention_seconds') or 3600)
        expires_at = (datetime.now(UTC) + timedelta(seconds=max(0, retention_seconds))).isoformat()
        tombstone_dir = project.paths.tombstones_dir / tombstone_id
        tombstone_dir.mkdir(parents=True, exist_ok=False)
        source_text = None
        if node.kind == NodeKind.NOTEBOOK:
            source_path = project.paths.notebook_path(node_id)
            source_text = source_path.read_text(encoding='utf-8') if source_path.exists() else None
        dashboard_json = None
        if node.kind == NodeKind.DASHBOARD:
            dashboard_path = project.paths.dashboard_path(node_id)
            if dashboard_path.exists():
                dashboard_json = json.loads(dashboard_path.read_text(encoding='utf-8'))
        dashboard_references = (
            self.project_service.dashboard_service.capture_node_references(node_id)
            if self.project_service.dashboard_service is not None
            else []
        )
        manifest_path = tombstone_dir / 'manifest.json'
        payload = {
            'schema_version': 1,
            'tombstone_id': tombstone_id,
            'mutation_id': mutation_id,
            'deleted_at': deleted_at,
            'expires_at': expires_at,
            'node': node.to_dict(),
            'layout': None if layout is None else layout.to_dict(),
            'edges': edges,
            'notebook_source': source_text,
            'dashboard': dashboard_json,
            'dashboard_references': dashboard_references,
        }
        return {'payload': payload, 'path': manifest_path}

    def _publish_tombstones(self, tombstones: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Retain all states, publish manifests, then finalize all checksums.

        Both database phases are atomic; filesystem publication is outside them.
        A failed publication leaves retained objects pinned and preparing records,
        and the caller does not publish the edited graph.
        """
        if not tombstones:
            return []
        project = self.project_service.require_project()
        execution_log_paths: list[Path] = []
        with project.state_db.transaction():
            for entry in tombstones:
                payload = entry['payload']
                node = payload['node']
                payload['state'] = project.state_db.tombstone_node_state(
                    tombstone_id=payload['tombstone_id'],
                    mutation_id=payload['mutation_id'],
                    incarnation_id=node['incarnation_id'],
                    node_id=node['id'],
                    node_kind=node['kind'],
                    deleted_at=payload['deleted_at'],
                    expires_at=payload['expires_at'],
                    manifest_path=str(entry['path'].relative_to(project.paths.root)),
                    manifest_checksum='preparing',
                    execution_log_paths=execution_log_paths,
                )
        for path in execution_log_paths:
            path.unlink(missing_ok=True)
        for entry in tombstones:
            payload = entry['payload']
            entry['checksum'] = hash_json(payload)
            atomic_write_text(
                entry['path'], json_dumps({'checksum': entry['checksum'], 'manifest': payload}, pretty=True) + '\n'
            )
        with project.state_db.transaction():
            for entry in tombstones:
                project.state_db.update_tombstone_manifest_checksum(entry['payload']['tombstone_id'], entry['checksum'])
        return [
            {
                'mutation_id': entry['payload']['mutation_id'],
                'tombstone_id': entry['payload']['tombstone_id'],
                'incarnation_id': entry['payload']['node']['incarnation_id'],
                'node_id': entry['payload']['node']['id'],
                'expires_at': entry['payload']['expires_at'],
            }
            for entry in tombstones
        ]

    @synchronized_with_execution
    def restore_tombstone(self, tombstone_id: str, *, request_id: str | None = None) -> dict[str, Any]:
        project = self.project_service.require_project()
        if request_id:
            cached = project.state_db.cached_mutation_response(request_id)
            if cached is not None:
                return cached
        record = project.state_db.get_tombstone(tombstone_id)
        if record is None:
            raise NotFoundError(f'Unknown tombstone `{tombstone_id}`.')
        expires_at = datetime.fromisoformat(str(record['expires_at']))
        if record['status'] == 'expired' or expires_at <= datetime.now(UTC):
            project.state_db.expire_tombstone(tombstone_id, expired_at=utc_now_iso())
            raise TombstoneExpiredError(f'Tombstone `{tombstone_id}` has expired.')
        if record['status'] != 'retained':
            raise GraphValidationError(f'Tombstone `{tombstone_id}` is not available for restore.')
        graph = self.project_service.graph()
        if any(node.id == record['node_id'] for node in graph.nodes):
            raise GraphValidationError(f'Node `{record["node_id"]}` already exists.')
        envelope = json.loads((project.paths.root / str(record['manifest_path'])).read_text(encoding='utf-8'))
        manifest = envelope.get('manifest')
        if not isinstance(manifest, dict) or hash_json(manifest) != envelope.get('checksum'):
            raise GraphValidationError('Tombstone manifest checksum mismatch.')
        if envelope['checksum'] != record['manifest_checksum']:
            raise GraphValidationError('Tombstone database checksum mismatch.')
        node = GraphStore._node_from_dict(dict(manifest['node']))
        if node.incarnation_id != record['incarnation_id']:
            raise GraphValidationError('Tombstone incarnation mismatch.')
        graph.nodes.append(node)
        if isinstance(manifest.get('layout'), dict):
            graph.layout.append(LayoutEntry(**manifest['layout']))
        live_by_id = {item.id: item.incarnation_id for item in graph.nodes}
        skipped_edges: list[str] = []
        for edge_data in manifest.get('edges', []):
            if (
                live_by_id.get(edge_data['source_node']) != edge_data['source_incarnation_id']
                or live_by_id.get(edge_data['target_node']) != edge_data['target_incarnation_id']
            ):
                skipped_edges.append(str(edge_data['id']))
                continue
            graph.edges.append(
                Edge(
                    **{
                        key: edge_data[key]
                        for key in ('id', 'source_node', 'source_port', 'target_node', 'target_port')
                    }
                )
            )
        self._validate_graph(graph)
        runs = self.project_service.run_service
        if runs is not None:
            runs.interrupt_active_run_if_nodes_affected([node.id], graph)
        self.project_service.write_graph(graph)
        if node.kind == NodeKind.NOTEBOOK and manifest.get('notebook_source') is not None:
            project.paths.notebook_path(node.id).write_text(str(manifest['notebook_source']), encoding='utf-8')
        if node.kind == NodeKind.DASHBOARD and manifest.get('dashboard') is not None:
            atomic_write_text(
                project.paths.dashboard_path(node.id), json_dumps(manifest['dashboard'], pretty=True) + '\n'
            )
        project.state_db.restore_tombstone_state(tombstone_id, dict(manifest['state']), restored_at=utc_now_iso())
        self._reparse_notebooks({node.id} if node.kind == NodeKind.NOTEBOOK else set())
        self.restore_nodes_and_downstream_ready_if_lineage_matches([node.id])
        if runs is not None:
            runs.recheck_queue()
        skipped_dashboard_ids: list[str] = []
        if self.project_service.dashboard_service is not None:
            skipped_dashboard_ids = self.project_service.dashboard_service.restore_node_references(
                list(manifest.get('dashboard_references') or [])
            )
        response = {
            **self.project_service.graph_patch_payload(),
            'tombstone_mutation': {
                'mutation_id': str(uuid.uuid4()),
                'tombstone_id': tombstone_id,
                'incarnation_id': node.incarnation_id,
                'node_id': node.id,
                'expires_at': record['expires_at'],
                'skipped_edge_ids': skipped_edges,
                'skipped_dashboard_ids': skipped_dashboard_ids,
            },
        }
        if request_id:
            project.state_db.cache_mutation_response(request_id, response)
        return response

    def redo_tombstone(
        self, tombstone_id: str, incarnation_id: str, *, request_id: str | None = None
    ) -> dict[str, Any]:
        graph = self.project_service.graph()
        node = next((item for item in graph.nodes if item.incarnation_id == incarnation_id), None)
        original = self.project_service.require_project().state_db.get_tombstone(tombstone_id)
        if node is None or original is None or original['incarnation_id'] != incarnation_id:
            raise GraphValidationError('Tombstone incarnation conflict.')
        return self.apply_operations(
            int(graph.meta['graph_version']), [{'type': 'delete_node', 'node_id': node.id}], request_id=request_id
        )

    def _delete_execution_logs(self, node_id: str) -> None:
        logs_dir = self.project_service.require_project().paths.execution_logs_dir
        suffixes = (f'_{node_id}.stdout.log', f'_{node_id}.stderr.log')
        for path in logs_dir.iterdir():
            if not path.is_file() or not path.name.endswith(suffixes):
                continue
            try:
                path.unlink()
            except FileNotFoundError:
                continue

    def _reparse_notebooks(self, node_ids: set[str]) -> None:
        if not node_ids:
            return
        from bulletjournal.services.notebook_service import NotebookService  # local import to avoid cycle

        notebook_service = NotebookService(self.project_service)
        for node_id in sorted(node_ids):
            notebook_service.reparse_notebook(node_id)

    def _delete_notebook_output_cache(self, node_id: str) -> None:
        paths = self.project_service.require_project().paths
        marimo_dir = paths.notebooks_dir / '__marimo__'
        session_cache_path = marimo_dir / 'session' / f'{node_id}.py.json'
        with suppress(FileNotFoundError):
            session_cache_path.unlink()
        shutil.rmtree(marimo_dir / 'assets' / node_id, ignore_errors=True)

    def _validate_graph(self, graph: GraphData) -> None:
        validate_unique_node_ids(graph.nodes)
        validate_unique_edge_ids(graph.edges)
        validate_unique_target_ports(graph.edges)
        validate_acyclic(graph.nodes, graph.edges)

    @staticmethod
    def _layout_entry(node_id: str, operation: dict[str, Any]) -> LayoutEntry:
        return LayoutEntry(
            node_id=node_id,
            x=int(operation.get('x', 80)),
            y=int(operation.get('y', 80)),
            w=int(operation.get('w', 320)),
            h=int(operation.get('h', 220)),
        )

    @staticmethod
    def _validate_layout_grid_alignment(*, x: int, y: int, w: int, h: int) -> None:
        values = {'x': x, 'y': y, 'w': w, 'h': h}
        unaligned = [name for name, value in values.items() if value % GRID_SIZE]
        if unaligned:
            raise GraphValidationError(
                f'Layout {", ".join(unaligned)} values must be aligned to the {GRID_SIZE}px grid.'
            )


def _port_data_type(ports: list[dict[str, Any]], name: str) -> str | None:
    for port in ports:
        if port['name'] == name:
            return str(port['data_type'])
    return None


def _normalize_node_id_suffix(value: Any) -> str:
    if value is None:
        return ''
    normalized = re.sub(r'[^a-z0-9_]+', '_', str(value).strip().lower())
    normalized = re.sub(r'_+', '_', normalized).strip('_')
    return f'_{normalized}' if normalized else ''


def _pipeline_constant_artifact_name(raw_node: dict[str, Any]) -> str:
    template_node_id = str(raw_node.get('id') or 'constant').strip()
    explicit_name = raw_node.get('artifact_name')
    normalized_explicit = explicit_name.strip() if isinstance(explicit_name, str) and explicit_name.strip() else None
    ui = raw_node.get('ui')
    ui_name = None
    if isinstance(ui, dict):
        candidate = ui.get('artifact_name')
        ui_name = candidate.strip() if isinstance(candidate, str) and candidate.strip() else None
    if normalized_explicit and ui_name and normalized_explicit != ui_name:
        raise GraphValidationError(
            f'Constant node `{template_node_id}` defines conflicting artifact names '
            f'`{normalized_explicit}` and `{ui_name}`.'
        )
    resolved = normalized_explicit or ui_name
    if resolved is None:
        raise GraphValidationError(f'Constant node `{template_node_id}` must define `artifact_name`.')
    return resolved


def _constant_value_json(operation: dict[str, Any]) -> str | None:
    raw_value_json = operation.get('value_json')
    if isinstance(raw_value_json, str):
        return raw_value_json
    return None


def _coerce_organizer_ports(raw_ports: Any) -> list[dict[str, str]]:
    if not isinstance(raw_ports, list):
        raise GraphValidationError('Organizer ports must be a list.')
    ports: list[dict[str, str]] = []
    seen: set[str] = set()
    for raw_port in raw_ports:
        if not isinstance(raw_port, dict):
            raise GraphValidationError('Organizer ports must be objects.')
        key = str(raw_port.get('key') or '').strip()
        name = str(raw_port.get('name') or '').strip()
        data_type = str(raw_port.get('data_type') or '').strip()
        if not key or not name or not data_type:
            raise GraphValidationError('Organizer ports must define `key`, `name`, and `data_type`.')
        if key in seen:
            raise GraphValidationError(f'Organizer port key `{key}` is duplicated.')
        seen.add(key)
        ports.append({'key': key, 'name': name, 'data_type': data_type})
    return ports


AREA_TITLE_POSITIONS = {
    'top-left',
    'top-center',
    'top-right',
    'right-center',
    'bottom-right',
    'bottom-center',
    'bottom-left',
    'left-center',
}


def _coerce_area_ui(raw: Any) -> dict[str, Any]:
    ui = raw if isinstance(raw, dict) else {}
    title_position = str(ui.get('title_position') or 'top-left').strip()
    if title_position not in AREA_TITLE_POSITIONS:
        title_position = 'top-left'
    return {
        'frozen': bool(ui.get('frozen', False)),
        'title_position': title_position,
        'area_color': AreaColor(str(ui.get('area_color') or AreaColor.BLUE)).value,
        'area_filled': bool(ui.get('area_filled', True)),
    }
