from __future__ import annotations

from enum import StrEnum


class NodeKind(StrEnum):
    NOTEBOOK = 'notebook'
    CONSTANT = 'constant'
    ORGANIZER = 'organizer'
    AREA = 'area'
    NOTE = 'note'
    DASHBOARD = 'dashboard'


class AreaColor(StrEnum):
    RED = 'red'
    ORANGE = 'orange'
    YELLOW = 'yellow'
    GREEN = 'green'
    BLUE = 'blue'
    PURPLE = 'purple'
    WHITE = 'white'
    BLACK = 'black'

    @classmethod
    def _missing_(cls, value):
        # Area styles historically trim color names and fall back to blue for unknown strings.
        if isinstance(value, str):
            return next((color for color in cls if color.value == value.strip()), cls.BLUE)
        return None


class NoteColor(StrEnum):
    YELLOW = 'yellow'
    PEACH = 'peach'
    CORAL = 'coral'
    PINK = 'pink'
    LAVENDER = 'lavender'
    BLUE = 'blue'
    MINT = 'mint'
    LIME = 'lime'


class ArtifactRole(StrEnum):
    OUTPUT = 'output'


class ArtifactState(StrEnum):
    READY = 'ready'
    STALE = 'stale'
    PENDING = 'pending'


class RunMode(StrEnum):
    RUN_STALE = 'run_stale'
    RUN_ALL = 'run_all'
    EDIT_RUN = 'edit_run'


class LineageMode(StrEnum):
    MANAGED = 'managed'
    INTERACTIVE_HEURISTIC = 'interactive_heuristic'
    MANUAL_OVERRIDE = 'manual_override'


class ValidationSeverity(StrEnum):
    ERROR = 'error'
    WARNING = 'warning'


class StorageKind(StrEnum):
    JSON = 'json'
    PARQUET = 'parquet'
    FILE = 'file'
    PICKLE = 'pickle'


class RunStatus(StrEnum):
    QUEUED = 'queued'
    RUNNING = 'running'
    SUCCEEDED = 'succeeded'
    FAILED = 'failed'
    CANCELLED = 'cancelled'
    ABORTED_ON_RESTART = 'aborted_on_restart'
