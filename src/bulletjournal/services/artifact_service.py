from __future__ import annotations

import io
import json
import mimetypes
import uuid
from csv import reader
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pandas as pd

from bulletjournal.datasets import Dataset, DatasetValidationError
from bulletjournal.domain.enums import ArtifactRole, ArtifactState, LineageMode, NodeKind, StorageKind
from bulletjournal.domain.errors import InvalidRequestError, NotFoundError
from bulletjournal.domain.graph_bindings import resolve_input_binding
from bulletjournal.domain.hashing import combine_hashes, hash_json
from bulletjournal.domain.models import constant_artifact_name, constant_data_type
from bulletjournal.domain.type_system import is_tabular
from bulletjournal.services.graph_service import GraphService
from bulletjournal.services.project_service import synchronized_with_execution
from bulletjournal.storage.project_lock import ProjectLock
from bulletjournal.utils import utc_now_iso

DATAFRAME_CSV_DOWNLOAD_MAX_BYTES = 100_000_000


class ArtifactService:
    def __init__(self, project_service) -> None:
        self.project_service = project_service

    def list_artifacts(self) -> list[dict[str, Any]]:
        return self.project_service.require_project().state_db.list_artifact_heads()

    def get_artifact(self, node_id: str, artifact_name: str) -> dict[str, Any]:
        head = self.project_service.require_project().state_db.get_artifact_head(node_id, artifact_name)
        if head is None:
            raise NotFoundError(f'Unknown artifact `{node_id}/{artifact_name}`.')
        return head

    def get_constant_value(self, node_id: str) -> Any:
        node = self.project_service.get_node(node_id)
        if node.kind != NodeKind.CONSTANT:
            raise InvalidRequestError(f'Node `{node_id}` is not a constant block.')
        data_type = constant_data_type(node)
        if data_type == 'file' or is_tabular(data_type):
            raise InvalidRequestError(f'Constant block `{node_id}` does not have a JSON-copyable value.')
        head = self.get_artifact(node_id, constant_artifact_name(node))
        artifact_hash = head.get('artifact_hash')
        if artifact_hash is None:
            raise InvalidRequestError(f'Constant block `{node_id}` has no value.')
        return self.project_service.require_project().object_store.load_value(str(artifact_hash), data_type)

    def get_execution_logs(self, node_id: str) -> dict[str, Any]:
        execution_meta = self.project_service.require_project().state_db.list_orchestrator_execution_meta().get(node_id)
        if execution_meta is None:
            raise NotFoundError(f'No execution metadata found for node `{node_id}`.')
        return {'node_id': node_id, 'stdout': execution_meta.get('stdout'), 'stderr': execution_meta.get('stderr')}

    def get_execution_log(self, node_id: str, stream: str) -> dict[str, Any]:
        if stream not in {'stdout', 'stderr'}:
            raise InvalidRequestError(f'Unknown execution log stream `{stream}`. Expected `stdout` or `stderr`.')
        project = self.project_service.require_project()
        execution_meta = project.state_db.list_orchestrator_execution_meta().get(node_id)
        if execution_meta is None:
            raise NotFoundError(f'No execution metadata found for node `{node_id}`.')
        summary = execution_meta.get(stream)
        if summary is None:
            raise NotFoundError(f'No `{stream}` execution log found for node `{node_id}`.')
        run_id = execution_meta.get('run_id')
        log_path = project.paths.execution_logs_dir / f'{run_id}_{node_id}.{stream}.log'
        if not isinstance(run_id, str) or not run_id or not log_path.is_file():
            raise NotFoundError(f'No `{stream}` execution log found for node `{node_id}`.')
        return {'node_id': node_id, 'stream': stream, **summary, 'filename': log_path.name}

    @synchronized_with_execution
    def upload_file(
        self,
        node_id: str,
        filename: str,
        content: bytes,
        mime_type: str | None = None,
        *,
        dataframe_format: str | None = None,
    ) -> dict[str, Any]:
        node = self.project_service.get_node(node_id)
        blockers = self.project_service.frozen_block_blockers_for_stale_roots([node_id])
        if blockers:
            raise InvalidRequestError(self.project_service.freeze_block_message(blockers))
        if node.kind != NodeKind.CONSTANT:
            raise InvalidRequestError(f'Node `{node_id}` does not support file uploads.')
        if '\0' in filename:
            raise InvalidRequestError('Upload filenames cannot contain null characters.')
        data_type = constant_data_type(node)
        if data_type == 'file':
            persisted = self._persist_uploaded_file(filename=filename, content=content)
        elif data_type == 'pandas.DataFrame':
            persisted = self._persist_uploaded_dataframe(
                filename=filename,
                content=content,
                dataframe_format=dataframe_format or 'csv_comma',
            )
        elif is_tabular(data_type):
            if Path(filename).suffix.lower() != '.parquet' or dataframe_format not in {None, 'parquet'}:
                raise InvalidRequestError('Dataset uploads require a typed `.parquet` file.')
            try:
                persisted = self.project_service.require_project().object_store.persist_dataset_parquet(
                    content, data_type
                )
            except (DatasetValidationError, TypeError) as exc:
                raise InvalidRequestError(f'Failed to import Dataset: {exc}') from exc
            mime_type = 'application/vnd.apache.parquet'
        else:
            raise InvalidRequestError(
                f'Constant block `{node_id}` expects `{data_type}` and cannot accept uploaded files.'
            )
        upload_warning = persisted.pop('upload_warning', None)
        artifact_name = constant_artifact_name(node)
        previous = self.project_service.require_project().state_db.get_artifact_head(node_id, artifact_name)
        if (
            previous
            and previous['state'] == ArtifactState.READY.value
            and previous['artifact_hash'] == persisted['artifact_hash']
            and previous['data_type'] == persisted['data_type']
            and (previous['preview'] or {}).get('original_filename') == filename
            and (mime_type is None or previous['mime_type'] == mime_type)
        ):
            result = previous
        else:
            result = self._save_managed_artifact(
                node_id=node_id,
                artifact_name=artifact_name,
                persisted=persisted,
                source_hash=f'constant:{data_type}',
                mime_type=mime_type,
                original_filename=filename,
            )
        self.project_service.dismiss_undefined_constant_notice(node_id)
        if upload_warning:
            result['upload_warning'] = upload_warning
        return result

    def set_constant_value(
        self,
        node_id: str,
        value: Any,
        *,
        value_json: str | None = None,
        propagate_downstream_stale: bool = True,
        interrupt_active_run: bool = True,
    ) -> dict[str, Any]:
        node = self.project_service.get_node(node_id)
        if node.kind != NodeKind.CONSTANT:
            raise InvalidRequestError(f'Node `{node_id}` is not a constant block.')
        blockers = self.project_service.frozen_block_blockers_for_stale_roots([node_id])
        if blockers:
            raise InvalidRequestError(self.project_service.freeze_block_message(blockers))
        data_type = constant_data_type(node)
        if data_type == 'file' or is_tabular(data_type):
            raise InvalidRequestError(
                f'Constant block `{node_id}` expects `{data_type}` and must be populated from an uploaded file.'
            )
        value = _resolve_constant_value(data_type=data_type, value=value, value_json=value_json)
        if value is None:
            raise InvalidRequestError(
                'Constant blocks cannot have a null value. Clear the value to leave the block unset.'
            )
        if data_type == 'pandas.Series' and isinstance(value, list):
            value = pd.Series(value)
        try:
            persisted = self.project_service.require_project().object_store.persist_value(value, data_type)
        except TypeError as exc:
            raise InvalidRequestError(str(exc)) from exc
        result = self._save_managed_artifact(
            node_id=node_id,
            artifact_name=constant_artifact_name(node),
            persisted=persisted,
            source_hash=f'constant:{data_type}',
            propagate_downstream_stale=propagate_downstream_stale,
            interrupt_active_run=interrupt_active_run,
        )
        self.project_service.dismiss_undefined_constant_notice(node_id)
        return result

    @synchronized_with_execution
    def clear_constant_value(
        self,
        node_id: str,
        *,
        propagate_downstream_stale: bool = True,
        interrupt_active_run: bool = True,
    ) -> dict[str, Any]:
        node = self.project_service.get_node(node_id)
        if node.kind != NodeKind.CONSTANT:
            raise InvalidRequestError(f'Node `{node_id}` is not a constant block.')
        blockers = self.project_service.frozen_block_blockers_for_stale_roots([node_id])
        if blockers:
            raise InvalidRequestError(self.project_service.freeze_block_message(blockers))
        artifact_name = constant_artifact_name(node)
        project = self.project_service.require_project()
        incarnation = project.state_db.live_incarnation(node_id)
        if incarnation is None:
            raise InvalidRequestError(f'Node `{node_id}` has no live incarnation.')
        project.state_db.advance_node_incarnation(str(incarnation['incarnation_id']))
        project.state_db.delete_artifact_state(node_id, artifact_name)
        project.state_db.ensure_artifact_head(node_id, artifact_name, ArtifactState.PENDING)
        self.project_service.record_undefined_constant_notice(node)
        if propagate_downstream_stale:
            GraphService(self.project_service).mark_downstream_stale([node_id])
        if interrupt_active_run:
            self._interrupt_affected_runs(node_id)
        return self.get_artifact(node_id, artifact_name)

    def _persist_uploaded_file(self, *, filename: str, content: bytes) -> dict[str, Any]:
        project = self.project_service.require_project()
        temp_path = project.object_store.create_temp_file(Path(filename).suffix)
        try:
            temp_path.write_bytes(content)
            return project.object_store.persist_file(temp_path, extension=Path(filename).suffix)
        finally:
            if temp_path.exists():
                temp_path.unlink()

    def _persist_uploaded_dataframe(
        self, *, filename: str, content: bytes, dataframe_format: str = 'csv_comma'
    ) -> dict[str, Any]:
        suffix = Path(filename).suffix.lower()
        separators = {
            'csv_comma': ',',
            'csv_semicolon': ';',
            'csv_tab': '\t',
        }
        try:
            if dataframe_format == 'parquet':
                if suffix != '.parquet':
                    raise InvalidRequestError('Parquet DataFrame uploads must use a `.parquet` file.')
                frame = pd.read_parquet(io.BytesIO(content))
            elif dataframe_format == 'xlsx':
                if suffix != '.xlsx':
                    raise InvalidRequestError('XLSX DataFrame uploads must use a `.xlsx` file.')
                workbook = pd.ExcelFile(io.BytesIO(content))
                if len(workbook.sheet_names) > 1:
                    # The first worksheet is the only one that can become a DataFrame.
                    first_sheet = workbook.sheet_names[0]
                else:
                    first_sheet = 0
                raw_rows = _xlsx_rows(content, first_sheet)
                header, rows = _validated_tabular_rows(raw_rows)
                frame = pd.DataFrame(rows, columns=header)
            else:
                if suffix != '.csv':
                    raise InvalidRequestError('CSV DataFrame uploads must use a `.csv` file.')
                separator = separators.get(dataframe_format)
                if separator is None:
                    raise InvalidRequestError(
                        'DataFrame upload format must be `parquet`, `csv_comma`, `csv_semicolon`, `csv_tab`, or `xlsx`.'
                    )
                raw_rows = list(reader(io.StringIO(content.decode('utf-8-sig')), delimiter=separator))
                header, rows = _validated_tabular_rows(raw_rows)
                frame = pd.DataFrame(rows, columns=header)
        except InvalidRequestError:
            raise
        except Exception as exc:  # pragma: no cover - pandas error surface varies by version
            format_label = {'parquet': 'Parquet', 'xlsx': 'XLSX'}.get(dataframe_format, 'CSV')
            raise InvalidRequestError(f'Failed to parse {format_label} upload for constant block: {exc}.') from exc
        try:
            persisted = self.project_service.require_project().object_store.persist_value(frame, 'pandas.DataFrame')
            if dataframe_format == 'xlsx' and len(workbook.sheet_names) > 1:
                persisted['upload_warning'] = (
                    f'Only the first worksheet (`{workbook.sheet_names[0]}`) was imported; '
                    f'{len(workbook.sheet_names) - 1} additional worksheet(s) were ignored.'
                )
            return persisted
        except Exception as exc:  # pragma: no cover - parquet backend error surface varies by version
            format_label = {'parquet': 'Parquet', 'xlsx': 'XLSX'}.get(dataframe_format, 'CSV')
            raise InvalidRequestError(f'Failed to store {format_label} upload for constant block: {exc}.') from exc

    @synchronized_with_execution
    def _save_managed_artifact(
        self,
        *,
        node_id: str,
        artifact_name: str,
        persisted: dict[str, Any],
        source_hash: str,
        mime_type: str | None = None,
        original_filename: str | None = None,
        propagate_downstream_stale: bool = True,
        interrupt_active_run: bool = True,
    ) -> dict[str, Any]:
        project = self.project_service.require_project()
        incarnation = project.state_db.live_incarnation(node_id)
        if incarnation is None:
            raise InvalidRequestError(f'Node `{node_id}` has no live incarnation.')
        project.state_db.advance_node_incarnation(str(incarnation['incarnation_id']))
        run_id = f'upload:{node_id}:{utc_now_iso()}'
        publication = project.state_db.begin_publication(
            run_id=run_id,
            node_id=node_id,
            source_hash=source_hash,
            graph_version=int(self.project_service.graph().meta['graph_version']),
        )
        filename = original_filename or artifact_name
        mime_type = mime_type or persisted.get('mime_type') or mimetypes.guess_type(filename)[0]
        preview = {**(persisted.get('preview') or {}), 'uploaded_at': utc_now_iso()}
        if original_filename:
            preview['original_filename'] = original_filename
        project.state_db.upsert_artifact_object(
            persisted['artifact_hash'],
            persisted['storage_kind'],
            persisted['data_type'],
            persisted['size_bytes'],
            persisted.get('extension'),
            mime_type,
            preview,
        )
        previous = project.state_db.get_artifact_head(node_id, artifact_name)
        version_id = project.state_db.create_artifact_version(
            node_id=node_id,
            artifact_name=artifact_name,
            role=ArtifactRole.OUTPUT,
            artifact_hash=persisted['artifact_hash'],
            source_hash=source_hash,
            upstream_code_hash=persisted['artifact_hash'],
            upstream_data_hash=persisted['artifact_hash'],
            run_id=run_id,
            lineage_mode=LineageMode.MANAGED,
            warnings=[],
            state=ArtifactState.READY,
            publication_id=str(publication['publication_id']),
            # The same bytes can be uploaded as a File and as a typed value.
            upload_metadata={
                'data_type': persisted['data_type'],
                'storage_kind': persisted['storage_kind'],
                'extension': persisted.get('extension'),
                'mime_type': mime_type,
                'preview': preview,
            }
            if original_filename
            else None,
        )
        graph = self.project_service.graph()
        from bulletjournal.execution.planner import downstream_closure

        with ProjectLock(project.paths.project_lock_path).exclusive():
            committed = project.state_db.commit_publication(
                str(publication['publication_id']),
                current_source_hash=source_hash,
                downstream_node_ids=downstream_closure(graph, node_id),
            )
        if not committed:
            raise InvalidRequestError('The upload was superseded by a newer block generation.')
        old_state = None if previous is None else previous['state']
        self.project_service.event_service.publish(
            'artifact.state_changed',
            project_id=project.metadata.project_id,
            graph_version=int(self.project_service.graph().meta['graph_version']),
            payload={
                'node_id': node_id,
                'artifact_name': artifact_name,
                'old_state': old_state,
                'new_state': ArtifactState.READY.value,
                'version_id': version_id,
            },
        )
        if interrupt_active_run:
            self._interrupt_affected_runs(node_id)
        return self.get_artifact(node_id, artifact_name)

    def _interrupt_affected_runs(self, node_id: str) -> None:
        runs = self.project_service.run_service
        if runs is not None and runs.interrupt_active_run_if_nodes_affected([node_id], self.project_service.graph()):
            runs.recheck_queue()

    @synchronized_with_execution
    def set_artifact_state(
        self,
        node_id: str,
        artifact_name: str,
        *,
        state: ArtifactState,
        propagate_downstream_stale: bool = True,
    ) -> dict[str, Any]:
        head = self.get_artifact(node_id, artifact_name)
        if head.get('current_version_id') is None:
            raise InvalidRequestError(
                f'Artifact `{node_id}/{artifact_name}` is pending and cannot be marked {state.value}.'
            )
        current_state = str(head['state'])
        if current_state == state.value:
            return head
        project = self.project_service.require_project()
        lineage = self._manual_override_lineage(node_id, artifact_name, head, state)
        version_id = project.state_db.create_manual_artifact_override(
            node_id=node_id,
            artifact_name=artifact_name,
            source_hash=lineage['source_hash'],
            upstream_code_hash=lineage['upstream_code_hash'],
            upstream_data_hash=lineage['upstream_data_hash'],
            state=state,
            override_kind=f'mark_{state.value}',
        )
        self.project_service.event_service.publish(
            'artifact.state_changed',
            project_id=project.metadata.project_id,
            graph_version=int(self.project_service.graph().meta['graph_version']),
            payload={
                'node_id': node_id,
                'artifact_name': artifact_name,
                'old_state': current_state,
                'new_state': state.value,
                'version_id': version_id,
            },
        )
        if state == ArtifactState.STALE and propagate_downstream_stale:
            GraphService(self.project_service).mark_downstream_stale([node_id])
        elif state == ArtifactState.READY:
            GraphService(self.project_service).restore_nodes_and_downstream_ready_if_lineage_matches([node_id])
        if propagate_downstream_stale:
            self._interrupt_affected_runs(node_id)
        return self.get_artifact(node_id, artifact_name)

    @synchronized_with_execution
    def set_node_output_states(
        self,
        node_id: str,
        *,
        state: ArtifactState,
        only_current_state: ArtifactState | None = None,
    ) -> dict[str, Any]:
        if state == ArtifactState.READY and not self._node_inputs_are_ready(node_id):
            raise InvalidRequestError(
                f'Node `{node_id}` has stale or pending inputs. Its outputs cannot be marked ready.'
            )
        node = self.project_service.get_node(node_id)
        interface = (
            {'outputs': []}
            if node.kind not in {NodeKind.CONSTANT, NodeKind.NOTEBOOK}
            else self.project_service.latest_interface(node_id)
        )
        if interface is None:
            raise InvalidRequestError(f'Node `{node_id}` does not have a parsed interface yet.')
        project = self.project_service.require_project()
        changed_artifacts: list[str] = []
        for port in interface.get('outputs', []):
            artifact_name = str(port['name'])
            head = project.state_db.get_artifact_head(node_id, artifact_name)
            if head is None or head.get('current_version_id') is None:
                continue
            current_state = ArtifactState(str(head['state']))
            if only_current_state is not None and current_state != only_current_state:
                continue
            if current_state == state:
                continue
            self.set_artifact_state(
                node_id,
                artifact_name,
                state=state,
                propagate_downstream_stale=False,
            )
            changed_artifacts.append(artifact_name)
        changed_assets: list[str] = []
        for head in project.state_db.list_asset_heads(node_id=node_id):
            if head.get('current_asset_version_id') is None:
                continue
            current_state = ArtifactState(str(head['state']))
            if only_current_state is not None and current_state != only_current_state:
                continue
            if current_state == state:
                continue
            asset_name = str(head['asset_name'])
            if state == ArtifactState.READY:
                self._assert_asset_objects_valid(head)
            lineage = self._manual_override_lineage(node_id, asset_name, head, state)
            version_id = project.state_db.create_manual_asset_override(
                node_id=node_id,
                asset_name=asset_name,
                source_hash=lineage['source_hash'],
                upstream_code_hash=lineage['upstream_code_hash'],
                upstream_data_hash=lineage['upstream_data_hash'],
                state=state,
                override_kind=f'mark_{state.value}',
            )
            self.project_service.event_service.publish(
                'asset.state_changed',
                project_id=project.metadata.project_id,
                graph_version=int(self.project_service.graph().meta['graph_version']),
                payload={
                    'node_id': node_id,
                    'asset_name': asset_name,
                    'old_state': current_state.value,
                    'new_state': state.value,
                    'version_id': version_id,
                },
            )
            changed_assets.append(asset_name)
        if (changed_artifacts or changed_assets) and state == ArtifactState.STALE:
            GraphService(self.project_service).mark_downstream_stale([node_id])
        elif (changed_artifacts or changed_assets) and state == ArtifactState.READY:
            GraphService(self.project_service).restore_nodes_and_downstream_ready_if_lineage_matches([node_id])
        if changed_artifacts or changed_assets:
            self._interrupt_affected_runs(node_id)
        return {
            'node_id': node_id,
            'artifact_names': changed_artifacts,
            'asset_names': changed_assets,
            'state': state.value,
            'only_current_state': None if only_current_state is None else only_current_state.value,
        }

    def _node_inputs_are_ready(self, node_id: str) -> bool:
        node = self.project_service.get_node(node_id)
        if node.kind != NodeKind.NOTEBOOK:
            return True
        interface = self.project_service.latest_interface(node_id)
        if interface is None:
            return False
        graph = self.project_service.graph()
        state_db = self.project_service.require_project().state_db
        for port in interface.get('inputs', []):
            binding = resolve_input_binding(graph, node_id=node_id, input_name=str(port['name']))
            if binding is None:
                if bool(port.get('has_default', False)):
                    continue
                return False
            head = state_db.get_artifact_head(binding[0], binding[1])
            if head is None or head.get('current_version_id') is None:
                return False
            if head.get('state') != ArtifactState.READY.value:
                return False
        return True

    def _manual_override_lineage(
        self,
        node_id: str,
        output_name: str,
        head: dict[str, Any],
        state: ArtifactState,
    ) -> dict[str, str]:
        if state == ArtifactState.STALE:
            token = f'manual_override:stale:{uuid.uuid4()}'
            source_hash = head.get('source_hash')
            if not isinstance(source_hash, str) or not source_hash:
                raise InvalidRequestError(f'Artifact `{node_id}/{output_name}` has invalid lineage metadata.')
            return {'source_hash': source_hash, 'upstream_data_hash': token, 'upstream_code_hash': token}

        node = self.project_service.get_node(node_id)
        if node.kind == NodeKind.CONSTANT:
            artifact_hash = head.get('artifact_hash')
            source_hash = head.get('source_hash')
            if (
                not isinstance(artifact_hash, str)
                or not artifact_hash
                or not isinstance(source_hash, str)
                or not source_hash
            ):
                raise InvalidRequestError(f'Constant `{node_id}` has invalid lineage metadata.')
            return {
                'source_hash': source_hash,
                'upstream_data_hash': artifact_hash,
                'upstream_code_hash': artifact_hash,
            }

        interface = self.project_service.latest_interface(node_id)
        if interface is None or not isinstance(interface.get('source_hash'), str):
            raise InvalidRequestError(f'Node `{node_id}` does not have a parsed interface yet.')
        source_hash = str(interface['source_hash'])
        graph = self.project_service.graph()
        data_hashes: list[str] = []
        code_hashes: list[str] = []
        state_db = self.project_service.require_project().state_db
        for port in interface.get('inputs', []):
            binding = resolve_input_binding(graph, node_id=node_id, input_name=str(port['name']))
            if binding is None:
                if not bool(port.get('has_default', False)):
                    raise InvalidRequestError(f'Node `{node_id}` has an unbound input.')
                data_hashes.append(hash_json(port.get('default')))
                code_hashes.append('default')
                continue
            upstream = state_db.get_artifact_head(*binding)
            if upstream is None or upstream.get('current_version_id') is None:
                raise InvalidRequestError(
                    f'Node `{node_id}` has stale or pending inputs. Its outputs cannot be marked ready.'
                )
            if upstream.get('state') != ArtifactState.READY.value:
                raise InvalidRequestError(
                    f'Node `{node_id}` has stale or pending inputs. Its outputs cannot be marked ready.'
                )
            artifact_hash = upstream.get('artifact_hash')
            upstream_code_hash = upstream.get('upstream_code_hash')
            if not isinstance(artifact_hash, str) or not isinstance(upstream_code_hash, str):
                raise InvalidRequestError(f'Node `{node_id}` has invalid upstream lineage.')
            data_hashes.append(artifact_hash)
            code_hashes.append(upstream_code_hash)
        logical_output = f'{node_id}/{output_name}'
        return {
            'source_hash': source_hash,
            'upstream_data_hash': combine_hashes([source_hash, logical_output, *data_hashes]),
            'upstream_code_hash': combine_hashes([source_hash, logical_output, *code_hashes]),
        }

    def _assert_asset_objects_valid(self, head: dict[str, Any]) -> None:
        project = self.project_service.require_project()
        for item in head.get('objects', []):
            artifact_hash = item.get('artifact_hash')
            if not isinstance(artifact_hash, str) or not artifact_hash:
                raise InvalidRequestError('Asset has an invalid object reference.')
            record = project.state_db.get_object_record(artifact_hash)
            if record is None or record.get('gc_state') != 'active':
                raise InvalidRequestError('Asset object is unavailable and cannot be marked ready.')
            try:
                project.object_store.verify_object(artifact_hash, int(record['size_bytes']))
            except (OSError, ValueError):
                raise InvalidRequestError('Asset object is invalid and cannot be marked ready.') from None

    def download_file(self, node_id: str, artifact_name: str, *, download_format: str | None = None) -> dict[str, Any]:
        head = self.get_artifact(node_id, artifact_name)
        if not head.get('artifact_hash'):
            raise FileNotFoundError(f'Artifact `{node_id}/{artifact_name}` is pending.')
        project = self.project_service.require_project()
        project.state_db.touch_artifact_object(str(head['artifact_hash']))
        if download_format == 'csv':
            return self._download_dataframe_csv(project, head)
        if download_format == 'xlsx':
            return self._download_dataframe_xlsx(project, head)
        if download_format not in {None, 'parquet'}:
            raise InvalidRequestError(f'Unknown artifact download format `{download_format}`.')
        filename = self._download_filename(head)
        lease_id = project.state_db.acquire_object_lease(
            str(head['artifact_hash']),
            'download',
            str(uuid.uuid4()),
            expires_at=(datetime.now(tz=UTC) + timedelta(hours=1)).isoformat().replace('+00:00', 'Z'),
        )
        return {
            'kind': 'path',
            'path': project.object_store.load_file_path(str(head['artifact_hash'])),
            'filename': filename,
            'mime_type': self._download_mime_type(head, filename),
            'lease_id': lease_id,
        }

    def _download_dataframe_csv(self, project, head: dict[str, Any]) -> dict[str, Any]:
        if not is_tabular(head.get('data_type')):
            raise InvalidRequestError('CSV downloads are only available for DataFrame artifacts.')
        self._validate_dataframe_download_size(head, label='CSV')
        frame = project.object_store.load_value(str(head['artifact_hash']), str(head['data_type']))
        if isinstance(frame, Dataset):
            frame = frame.df
        csv_bytes = frame.to_csv(index=False).encode('utf-8')
        return {
            'kind': 'bytes',
            'content': csv_bytes,
            'filename': f'{self._download_stem(head)}.csv',
            'mime_type': 'text/csv; charset=utf-8',
        }

    def _download_dataframe_xlsx(self, project, head: dict[str, Any]) -> dict[str, Any]:
        if not is_tabular(head.get('data_type')):
            raise InvalidRequestError('XLSX downloads are only available for DataFrame artifacts.')
        self._validate_dataframe_download_size(head, label='XLSX')
        frame = project.object_store.load_value(str(head['artifact_hash']), str(head['data_type']))
        if isinstance(frame, Dataset):
            frame = frame.df.copy()
            # Excel cannot represent timezone-aware timestamps. Retain UTC
            # explicitly in this ordinary, non-semantic table export.
            for name in frame.columns:
                if isinstance(frame[name].dtype, pd.DatetimeTZDtype):
                    frame[name] = frame[name].map(lambda value: None if pd.isna(value) else value.isoformat())
        buffer = io.BytesIO()
        frame.to_excel(buffer, index=False, engine='openpyxl')
        return {
            'kind': 'bytes',
            'content': buffer.getvalue(),
            'filename': f'{self._download_stem(head)}.xlsx',
            'mime_type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        }

    @staticmethod
    def _validate_dataframe_download_size(head: dict[str, Any], *, label: str) -> None:
        size_bytes = int(head.get('size_bytes') or 0)
        if size_bytes > DATAFRAME_CSV_DOWNLOAD_MAX_BYTES:
            raise InvalidRequestError(f'{label} downloads are limited to DataFrame artifacts no larger than 100 MB.')

    @staticmethod
    def _download_filename(head: dict[str, Any]) -> str:
        stem = ArtifactService._download_stem(head)
        extension = ArtifactService._download_extension(head)
        if extension and stem.lower().endswith(extension.lower()):
            return stem
        return f'{stem}{extension}'

    @staticmethod
    def _download_stem(head: dict[str, Any]) -> str:
        node_id = str(head.get('node_id') or 'notebook')
        artifact_name = str(head.get('artifact_name') or 'artifact')
        return ArtifactService._sanitize_filename_stem(f'{node_id}_{artifact_name}')

    @staticmethod
    def _sanitize_filename_stem(value: str) -> str:
        candidate = ''.join(char if char.isalnum() or char in {'-', '_', ' '} else '_' for char in value).strip()
        candidate = ' '.join(candidate.split())
        return candidate or 'artifact'

    @staticmethod
    def _download_extension(head: dict[str, Any]) -> str:
        extension = head.get('extension')
        if isinstance(extension, str) and extension:
            return extension if extension.startswith('.') else f'.{extension}'
        mime_type = head.get('mime_type')
        if isinstance(mime_type, str) and mime_type:
            guessed = mimetypes.guess_extension(mime_type, strict=False)
            if guessed:
                return guessed
        storage_kind = head.get('storage_kind')
        if storage_kind == StorageKind.JSON.value:
            return '.json'
        if storage_kind == StorageKind.PARQUET.value:
            return '.parquet'
        if storage_kind == StorageKind.PICKLE.value:
            return '.pkl.gz'
        if storage_kind == StorageKind.FILE.value:
            return '.bin'
        return '.bin'

    @staticmethod
    def _download_mime_type(head: dict[str, Any], filename: str) -> str:
        mime_type = head.get('mime_type')
        if isinstance(mime_type, str) and mime_type:
            return mime_type
        guessed, _ = mimetypes.guess_type(filename)
        return guessed or 'application/octet-stream'


def _resolve_constant_value(*, data_type: str, value: Any, value_json: str | None) -> Any:
    if value_json is not None:
        try:
            value = json.loads(value_json, object_pairs_hook=_unique_json_object)
        except json.JSONDecodeError as exc:
            raise InvalidRequestError(f'Constant value must be valid JSON: {exc.msg}.') from exc
    if data_type == 'float' and isinstance(value, int) and not isinstance(value, bool):
        return float(value)
    return value


def _unique_json_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise InvalidRequestError(f'Constant value has duplicate object key `{key}`.')
        result[key] = value
    return result


def _xlsx_rows(content: bytes, sheet_name: str | int) -> list[list[Any]]:
    workbook = pd.ExcelFile(io.BytesIO(content))
    frame = pd.read_excel(workbook, sheet_name=sheet_name, header=None, dtype=object)
    return frame.where(frame.notna(), None).values.tolist()


def _validated_tabular_rows(raw_rows: list[list[Any]]) -> tuple[list[str], list[list[Any]]]:
    if not raw_rows:
        raise InvalidRequestError('DataFrame upload must include a header row.')
    header_row = raw_rows[0]
    rightmost_header = max((index for index, value in enumerate(header_row) if _cell_is_nonempty(value)), default=-1)
    if rightmost_header < 0:
        raise InvalidRequestError('DataFrame upload must include a header with column names.')
    header = header_row[: rightmost_header + 1]
    index_column = not _cell_is_nonempty(header[0])
    column_names = [str(value).strip() for value in header[index_column:]]
    if any(not name for name in column_names):
        empty_column = next(index for index, name in enumerate(column_names, start=int(index_column)) if not name)
        raise InvalidRequestError(
            f'DataFrame header cell {_cell_name(1, empty_column + 1)} must have a nonempty column name.'
        )
    if len(set(column_names)) != len(column_names):
        duplicate = next(name for name in column_names if column_names.count(name) > 1)
        raise InvalidRequestError(f'DataFrame header has duplicate column name `{duplicate}`.')

    rows: list[list[Any]] = []
    for row_number, row in enumerate(raw_rows[1:], start=2):
        values = list(row)
        if not any(_cell_is_nonempty(value) for value in values):
            for remaining_row_number, remaining in enumerate(raw_rows[row_number:], start=row_number + 1):
                cell = _first_nonempty_cell(remaining)
                if cell is not None:
                    cell_name = _cell_name(remaining_row_number, cell + 1)
                    raise InvalidRequestError(
                        f'DataFrame upload contains data after its first empty row at {cell_name}.'
                    )
            break
        extra_cell = _first_nonempty_cell(values[rightmost_header + 1 :])
        if extra_cell is not None:
            cell_name = _cell_name(row_number, rightmost_header + extra_cell + 2)
            raise InvalidRequestError(f'DataFrame upload contains data to the right of its header at {cell_name}.')
        rows.append((values[: rightmost_header + 1] + [None] * (rightmost_header + 1))[: rightmost_header + 1])
    if index_column:
        rows = [row[1:] for row in rows]
    return column_names, rows


def _cell_is_nonempty(value: Any) -> bool:
    return value is not None and (not isinstance(value, str) or value != '')


def _first_nonempty_cell(values: list[Any], offset: int = 0) -> int | None:
    return next((offset + index for index, value in enumerate(values) if _cell_is_nonempty(value)), None)


def _cell_name(row: int, column: int) -> str:
    letters = ''
    while column:
        column, remainder = divmod(column - 1, 26)
        letters = chr(ord('A') + remainder) + letters
    return f'{letters}{row}'
