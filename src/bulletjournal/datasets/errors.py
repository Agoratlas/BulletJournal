"""Structured, bounded dataset diagnostics."""

from collections.abc import Iterable
from dataclasses import dataclass


@dataclass(frozen=True)
class ValidationIssue:
    code: str
    message: str
    column: str | None = None
    rows: tuple[int, ...] = ()
    primary_keys: tuple[object, ...] = ()

    def __post_init__(self):
        object.__setattr__(self, 'rows', tuple(self.rows)[:10])
        object.__setattr__(self, 'primary_keys', tuple(self.primary_keys)[:10])


class DatasetValidationError(ValueError):
    def __init__(
        self,
        message: str | Iterable[ValidationIssue],
        *,
        code: str = 'validation',
        column: str | None = None,
        rows: Iterable[int] = (),
        primary_keys: Iterable[object] = (),
        dataset_type: str | None = None,
        operation: str | None = None,
    ):
        self.issues = (
            (ValidationIssue(code, message, column, tuple(rows), tuple(primary_keys)),)
            if isinstance(message, str)
            else tuple(message)
        )
        self.dataset_type = dataset_type
        self.operation = operation
        prefix = ': '.join(x for x in (operation, dataset_type) if x)
        detail = '; '.join(
            f'{i.column + ": " if i.column else ""}{i.message}' + (f' (row positions {list(i.rows)})' if i.rows else '')
            for i in self.issues
        )
        super().__init__(f'{prefix}: {detail}' if prefix else detail)

    def with_context(self, dataset_type: str | None, operation: str):
        return type(self)(self.issues, dataset_type=dataset_type, operation=operation)
