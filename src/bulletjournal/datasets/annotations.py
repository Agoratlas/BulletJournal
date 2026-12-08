"""Explicit helper normalization and recursively immutable JSON values."""

import math
from collections.abc import Mapping
from enum import Enum
from types import MappingProxyType

from .errors import DatasetValidationError


class AnnotationValue:
    key: str | None = None
    repeatable = False

    def to_json(self):
        return self.to_dict()

    def to_dict(self) -> dict:
        """Return an ordinary JSON object, without further annotation helpers."""
        raise NotImplementedError


def freeze(value, path='annotations', *, helpers=True, _seen=None):
    if _seen is None:
        _seen = set()
    if isinstance(value, MappingProxyType) and helpers:
        value = thaw(value)
    if isinstance(value, AnnotationValue) and helpers:
        try:
            value = value.to_json()
        except Exception as exc:
            raise DatasetValidationError(f'{path}: annotation helper failed: {exc}', code='annotation') from exc
        return freeze(value, path, helpers=False, _seen=_seen)
    if isinstance(value, Enum) and isinstance(value.value, str):
        return value.value
    if value is None or type(value) in (str, bool, int):
        return value
    if type(value) is float and math.isfinite(value):
        return value
    if isinstance(value, Mapping):
        if not helpers and type(value) is not dict:
            raise DatasetValidationError(f'{path}: helper result must contain ordinary JSON objects', code='annotation')
        if id(value) in _seen:
            raise DatasetValidationError(f'{path}: cyclic annotation object', code='annotation')
        _seen.add(id(value))
        result = {}
        for key, item in value.items():
            if not isinstance(key, str):
                raise DatasetValidationError(f'{path}: JSON object keys must be strings', code='annotation')
            result[key] = freeze(item, f'{path}.{key}', helpers=helpers, _seen=_seen)
        _seen.remove(id(value))
        return MappingProxyType(result)
    if isinstance(value, list):
        if id(value) in _seen:
            raise DatasetValidationError(f'{path}: cyclic annotation array', code='annotation')
        _seen.add(id(value))
        result = tuple(freeze(item, f'{path}[{i}]', helpers=helpers, _seen=_seen) for i, item in enumerate(value))
        _seen.remove(id(value))
        return result
    raise DatasetValidationError(
        f'{path}: unsupported JSON annotation value {type(value).__name__}',
        code='annotation',
    )


def freeze_annotations(value, path='annotations'):
    if value is None:
        value = {}
    if not isinstance(value, Mapping):
        raise DatasetValidationError(f'{path}: annotations must be a string-keyed mapping', code='annotation')
    return freeze(value, path)


def freeze_column_annotations(value):
    if not isinstance(value, list):
        return freeze_annotations(value)
    named = {}
    for index, item in enumerate(value):
        if not isinstance(item, AnnotationValue) or not isinstance(item.key, str) or not item.key.strip():
            raise DatasetValidationError(f'annotations[{index}]: expected a named annotation helper', code='annotation')
        if item.repeatable and (item.key not in named or isinstance(named[item.key], list)):
            named.setdefault(item.key, []).append(item)
        elif item.key in named:
            raise DatasetValidationError(f'annotations[{index}]: duplicate {item.key!r}', code='annotation')
        else:
            named[item.key] = item
    return freeze_annotations(named)


def thaw(value):
    if isinstance(value, Mapping):
        return {key: thaw(item) for key, item in value.items()}
    if isinstance(value, tuple):
        return [thaw(item) for item in value]
    return value
