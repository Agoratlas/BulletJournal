"""Installed, canonical dataset type discovery without notebook execution."""

import warnings
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from importlib import metadata
from threading import RLock
from types import MappingProxyType

from .annotations import AnnotationValue
from .errors import DatasetValidationError
from .model import Dataset, Schema, check_key, check_refinement, freeze_columns, get_dataset_ancestors

_types = {'Dataset': Dataset}
_discovered = False
_discovering = False
_lock = RLock()


@dataclass(frozen=True)
class AnnotationRules:
    """Provider checks for every dataset, including a plain Dataset.

    Dataset keys in column_bindings bind physical names and clear on column removal.
    """

    validate_description: Callable[[Dataset], None]
    validate_values: Callable[[Dataset], None]
    column_bindings: tuple[str, ...] = ()
    dataset_annotations: Mapping[str, object] = field(default_factory=dict)
    column_annotations: Mapping[str, type[AnnotationValue]] = field(default_factory=dict)

    def __post_init__(self):
        object.__setattr__(self, 'column_bindings', tuple(self.column_bindings))
        object.__setattr__(self, 'dataset_annotations', MappingProxyType(dict(self.dataset_annotations)))
        object.__setattr__(self, 'column_annotations', MappingProxyType(dict(self.column_annotations)))


_rules: dict[str, AnnotationRules] = {}


def register_annotation_rules(provider: str, rules: AnnotationRules) -> None:
    with _lock:
        if provider in _rules and _rules[provider] != rules:
            raise DatasetValidationError(f'Conflicting annotation rules for {provider}', code='registry')
        for scope in ('dataset', 'column'):
            known = annotation_types(scope, discover=False)
            for key, kind in getattr(rules, f'{scope}_annotations').items():
                if not isinstance(key, str) or not key.strip() or key == 'metadata':
                    raise DatasetValidationError(f'Invalid {scope} annotation key {key!r}', code='registry')
                if key in known and known[key] != kind:
                    raise DatasetValidationError(f'Conflicting {scope} annotation {key!r}', code='registry')
                if scope == 'column' and not (
                    isinstance(kind, type) and issubclass(kind, AnnotationValue) and kind.key == key
                ):
                    raise DatasetValidationError(f'Expected AnnotationValue with key {key!r}', code='registry')
        _rules[provider] = rules


def annotation_types(scope: str, *, discover: bool = True):
    if discover:
        discover_dataset_types()
    with _lock:
        return {k: v for rules in _rules.values() for k, v in getattr(rules, f'{scope}_annotations').items()}


def annotation_rules():
    discover_dataset_types()
    with _lock:
        return tuple(_rules.values())


def register_dataset_type(cls: type[Dataset]) -> type[Dataset]:
    """Register a public class by its name; identical registration is idempotent."""
    if not isinstance(cls, type) or not issubclass(cls, Dataset):
        raise DatasetValidationError('Registered types must subclass Dataset', code='registry')
    if not isinstance(cls.schema, Schema):
        raise DatasetValidationError('Dataset class has an invalid schema', code='registry')
    freeze_columns(cls.schema.columns)
    check_key(cls.schema.primary_key, cls.schema.columns)
    if cls is not Dataset:
        bases = [base for base in cls.__bases__ if issubclass(base, Dataset)]
        if len(bases) != 1:
            raise DatasetValidationError('Multiple Dataset bases are unsupported', code='registry')
        parent = bases[0].schema
        for name, inherited in parent.columns.items():
            if name not in cls.schema.columns:
                raise DatasetValidationError('Missing inherited column', column=name, code='registry')
            check_refinement(name, cls.schema.columns[name], inherited)
        if parent.primary_key is not None and cls.schema.primary_key != parent.primary_key:
            raise DatasetValidationError('Cannot change inherited primary key', code='registry')
    with _lock:
        previous = _types.get(cls.__name__)
        if previous is not None and previous is not cls:
            raise DatasetValidationError(f'Duplicate dataset type identifier {cls.__name__}', code='registry')
        _types[cls.__name__] = cls
    return cls


def discover_dataset_types() -> dict[str, type[Dataset]]:
    """Discover providers once; unavailable imports warn, conflicting IDs fail."""
    global _discovered, _discovering
    with _lock:
        if _discovered or _discovering:
            return dict(_types)
        _discovering = True
        try:
            for entry in sorted(
                metadata.entry_points(group='bulletjournal.datasets'), key=lambda ep: (ep.name, ep.value)
            ):
                try:
                    classes = tuple(entry.load()())
                except DatasetValidationError:
                    raise
                except Exception as exc:
                    warnings.warn(
                        f'Unable to discover dataset provider {entry.name}: {exc}. Install or repair its dependencies.',
                        RuntimeWarning,
                        stacklevel=2,
                    )
                    continue
                for cls in classes:
                    register_dataset_type(cls)
            _discovered = True
        finally:
            _discovering = False
        return dict(_types)


def get_dataset_types() -> dict[str, type[Dataset]]:
    """Return a fresh canonical name-to-class catalog of installed types."""
    return discover_dataset_types()


def get_dataset_type(name: str) -> type[Dataset]:
    """Resolve a concrete name, or fail with actionable missing-provider context."""
    catalog = get_dataset_types()
    try:
        return catalog[name]
    except (KeyError, TypeError) as exc:
        raise DatasetValidationError(
            f'Unknown dataset type {name!r}; install the dataset provider defining this type.', code='unknown_type'
        ) from exc


__all__ = [
    'AnnotationRules',
    'discover_dataset_types',
    'get_dataset_ancestors',
    'get_dataset_type',
    'get_dataset_types',
    'register_annotation_rules',
    'register_dataset_type',
]
