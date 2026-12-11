from __future__ import annotations

from enum import StrEnum
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from bulletjournal.domain.enums import AreaColor, ArtifactState, NoteColor, RunMode


class StrictModel(BaseModel):
    model_config = ConfigDict(extra='forbid')


class NotebookInput(StrictModel):
    name: str = Field(pattern=r'^[a-z0-9_]+$')
    data_type: str
    description: str = ''
    default_to_none: bool = False


class AddNotebookNodeOperation(StrictModel):
    type: Literal['add_notebook_node']
    node_id: str
    title: str
    x: int = 80
    y: int = 80
    w: int = 320
    h: int = 220
    template_ref: str | None = None
    source_text: str | None = None
    inputs: list[NotebookInput] | None = None
    ui: dict[str, Any] | None = None


class AddConstantNodeOperation(StrictModel):
    type: Literal['add_constant_node']
    node_id: str
    title: str = 'Constant'
    x: int = 80
    y: int = 80
    w: int = 100
    h: int = 40
    data_type: str
    value: Any | None = None
    value_json: str | None = None
    ui: dict[str, Any] | None = None


class AddOrganizerNodeOperation(StrictModel):
    type: Literal['add_organizer_node']
    node_id: str
    title: str = 'Organizer'
    x: int = 80
    y: int = 80
    w: int = 160
    h: int = 120
    ui: dict[str, Any] | None = None


class AddAreaNodeOperation(StrictModel):
    type: Literal['add_area_node']
    node_id: str
    title: str = 'Area'
    x: int = 80
    y: int = 80
    w: int = 480
    h: int = 280
    ui: dict[str, Any] | None = None


class AddNoteNodeOperation(StrictModel):
    type: Literal['add_note_node']
    node_id: str
    title: str = 'Note'
    text: str = ''
    color: NoteColor = NoteColor.YELLOW
    x: int = 80
    y: int = 80
    w: int = 300
    h: int = 300


class UpdateNoteNodeOperation(StrictModel):
    type: Literal['update_note_node']
    node_id: str
    text: str
    color: NoteColor


class AddDashboardNodeOperation(StrictModel):
    type: Literal['add_dashboard_node']
    node_id: str
    title: str = 'Dashboard'
    x: int = 80
    y: int = 80
    w: int = 240
    h: int = 140
    ui: dict[str, Any] | None = None


class AddPipelineTemplateOperation(StrictModel):
    type: Literal['add_pipeline_template']
    template_ref: str
    x: int = 80
    y: int = 80
    node_id_suffix: str | None = None


class AddEdgeOperation(StrictModel):
    type: Literal['add_edge']
    source_node: str
    source_port: str
    target_node: str
    target_port: str


class RemoveEdgeOperation(StrictModel):
    type: Literal['remove_edge']
    edge_id: str


class UpdateNodeLayoutOperation(StrictModel):
    type: Literal['update_node_layout']
    node_id: str
    x: int
    y: int
    w: int | None = None
    h: int | None = None


class UpdateNodeTitleOperation(StrictModel):
    type: Literal['update_node_title']
    node_id: str
    title: str


class RenameNodeOperation(StrictModel):
    type: Literal['rename_node']
    node_id: str
    new_node_id: str
    title: str


class UpdateOrganizerPortsOperation(StrictModel):
    type: Literal['update_organizer_ports']
    node_id: str
    ports: list[dict[str, Any]]


class UpdateAreaStyleOperation(StrictModel):
    type: Literal['update_area_style']
    node_id: str
    title_position: str
    color: AreaColor
    filled: bool


class UpdateConstantNodeOperation(StrictModel):
    type: Literal['update_constant_node']
    node_id: str
    data_type: str


class DeleteNodeOperation(StrictModel):
    type: Literal['delete_node']
    node_id: str


class UpdateNodeFrozenOperation(StrictModel):
    type: Literal['update_node_frozen']
    node_id: str
    frozen: bool


GraphOperation = Annotated[
    AddNotebookNodeOperation
    | AddConstantNodeOperation
    | AddOrganizerNodeOperation
    | AddAreaNodeOperation
    | AddNoteNodeOperation
    | UpdateNoteNodeOperation
    | AddDashboardNodeOperation
    | AddPipelineTemplateOperation
    | AddEdgeOperation
    | RemoveEdgeOperation
    | UpdateNodeLayoutOperation
    | UpdateNodeTitleOperation
    | RenameNodeOperation
    | UpdateConstantNodeOperation
    | UpdateOrganizerPortsOperation
    | UpdateAreaStyleOperation
    | DeleteNodeOperation
    | UpdateNodeFrozenOperation,
    Field(discriminator='type'),
]


class GraphPatchRequest(StrictModel):
    graph_version: int
    operations: list[GraphOperation]
    request_id: str | None = None


class TombstoneMutationRequest(StrictModel):
    request_id: str


class TombstoneRedoRequest(TombstoneMutationRequest):
    incarnation_id: str


class RunAction(StrEnum):
    USE_STALE = 'use_stale'
    RUN_UPSTREAM = 'run_upstream'


class RunScope(StrEnum):
    NODE = 'node'
    ANCESTORS = 'ancestors'
    DESCENDANTS = 'descendants'


class RunNodeRequest(StrictModel):
    mode: RunMode
    action: RunAction | None = None
    scope: RunScope = Field(default=RunScope.NODE)


class FileUploadResponse(StrictModel):
    node_id: str
    artifact_name: str = 'file'
    state: str


class ConstantValueUpdateRequest(StrictModel):
    value: Any | None = None
    value_json: str | None = None
    clear: bool = False


class SnapshotResponse(StrictModel):
    server_time: str
    project: dict[str, Any]
    graph: dict[str, Any]
    validation_issues: list[dict[str, Any]]
    notices: list[dict[str, Any]]
    artifacts: list[dict[str, Any]]
    runs: list[dict[str, Any]]
    checkpoints: list[dict[str, Any]]
    templates: list[dict[str, Any]]


class NoticeDismissResponse(StrictModel):
    issue_id: str
    status: Literal['dismissed']


class RunAllRequest(StrictModel):
    mode: Literal[RunMode.RUN_STALE] = Field(default=RunMode.RUN_STALE)


class RunSelectionRequest(StrictModel):
    mode: Literal[RunMode.RUN_STALE] = Field(default=RunMode.RUN_STALE)
    node_ids: list[str]
    action: RunAction | None = None


class ControllerEnvironmentChangeRequest(StrictModel):
    reason: str
    mark_all_artifacts_stale: bool = True


class ArtifactStateChangeRequest(StrictModel):
    state: ArtifactState


class NodeOutputsStateChangeRequest(StrictModel):
    state: ArtifactState
    only_current_state: ArtifactState | None = None


class AssetAnnotationPatchRequest(StrictModel):
    is_favorite: bool | None = None
    note: str | None = None


class AssetPrepareRequest(StrictModel):
    asset_version_id: int | None = None
    modifier_overrides: dict[str, Any] = Field(default_factory=dict)
    transient_modifiers: dict[str, Any] = Field(default_factory=dict)
    panel_context: dict[str, Any] | None = None
    persisted_override_schema_hash: str | None = None


class DashboardSourceInput(StrictModel):
    node_id: str


class DashboardPanelInput(StrictModel):
    panel_id: str | None = None
    node_id: str
    asset_name: str
    visible: bool = True
    position: int | None = None
    panel_height: int | None = Field(default=None, ge=1)
    modifier_overrides: dict[str, Any] = Field(default_factory=dict)
    override_schema_hash: str | None = None


class DashboardCreateRequest(StrictModel):
    dashboard_id: str | None = None
    title: str
    sources: list[DashboardSourceInput]
    panels: list[DashboardPanelInput]
    x: int = 80
    y: int = 80


class DashboardPatchRequest(StrictModel):
    dashboard_version: int
    title: str | None = None
    sources: list[DashboardSourceInput] | None = None
    panels: list[DashboardPanelInput] | None = None


class SaveNotebookDashboardRequest(StrictModel):
    dashboard_id: str | None = None
    title: str | None = None
    panels: list[DashboardPanelInput] | None = None
