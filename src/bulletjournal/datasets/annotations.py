"""Typed provider annotations and immutable, provider-independent JSON metadata."""

import json
import math
from collections.abc import Mapping, MutableMapping
from enum import Enum
from functools import cache
from types import MappingProxyType
from typing import ClassVar
from uuid import UUID

from pydantic import BaseModel, ConfigDict, TypeAdapter, ValidationError

from .errors import DatasetValidationError


class AnnotationValue(BaseModel):
    """Provider value. Use tuples and immutable mappings for nested fields."""

    model_config = ConfigDict(
        strict=True, frozen=True, extra='forbid', allow_inf_nan=False, revalidate_instances='always'
    )
    key: ClassVar[str | None] = None

    @property
    def model_fields_set(self) -> set[str]:
        """Keep serializers' distinction between omitted and explicit fields immutable."""
        return super().model_fields_set.copy()


def annotation_key(annotation: type[AnnotationValue]) -> str:
    if isinstance(annotation, type) and issubclass(annotation, AnnotationValue):
        key = annotation.key
        if isinstance(key, str) and key.strip() and key != 'metadata':
            return key
    raise DatasetValidationError('Expected an annotation class with a nonblank key', code='annotation')


class _FrozenArray(tuple):
    """Distinguish a copied metadata array from an unsupported Python tuple."""

    __slots__ = ()


def _freeze_json(value, path, seen):
    if isinstance(value, Enum) and isinstance(value.value, str):
        return value.value
    if value is None or type(value) in (str, bool, int, _FrozenArray):
        return value
    if type(value) is float and math.isfinite(value):
        return value
    if id(value) in seen:
        raise DatasetValidationError(f'{path}: cyclic annotation value', code='annotation')
    seen.add(id(value))
    if isinstance(value, Mapping):
        result = {}
        for key, item in value.items():
            if not isinstance(key, str):
                raise DatasetValidationError(f'{path}: JSON object keys must be strings', code='annotation')
            result[key] = _freeze_json(item, f'{path}.{key}', seen)
        frozen = MappingProxyType(result)
    elif isinstance(value, list):
        frozen = _FrozenArray(_freeze_json(item, f'{path}[{i}]', seen) for i, item in enumerate(value))
    else:
        raise DatasetValidationError(f'{path}: unsupported JSON value {type(value).__name__}', code='annotation')
    seen.remove(id(value))
    return frozen


def _check_immutable(value, path):
    # Frozen Pydantic models can still expose mutable containers through fields.
    if isinstance(value, Enum) and isinstance(value.value, str):
        return
    if isinstance(value, str | int | UUID | None) or (isinstance(value, float) and math.isfinite(value)):
        return
    if isinstance(value, BaseModel) and value.model_config.get('frozen'):
        for name in type(value).model_fields:
            _check_immutable(getattr(value, name), f'{path}.{name}')
    elif isinstance(value, tuple):
        for i, item in enumerate(value):
            _check_immutable(item, f'{path}[{i}]')
    elif isinstance(value, Mapping) and not isinstance(value, MutableMapping):
        for key, item in value.items():
            _check_immutable(item, f'{path}.{key}')
    else:
        raise DatasetValidationError(
            f'{path}: expected a finite scalar, frozen model, tuple or immutable mapping', code='annotation'
        )


@cache
def _adapter(kind):
    return TypeAdapter(kind)


def _validate(kind, value, path):
    adapter = _adapter(kind)
    try:
        try:
            # Use the model's strict config: a call-level override would also
            # force Mapping fields to require dict, rejecting frozen proxies.
            if isinstance(kind, type) and issubclass(kind, AnnotationValue):
                return adapter.validate_python(value)
            return adapter.validate_python(value, strict=True)
        except ValidationError:
            if not isinstance(value, str | dict | list):
                raise
            # Strict JSON permits UUID strings and arrays for tuples. Check keys
            # before json.dumps can silently stringify them.
            _freeze_json(value, path, set())
            return adapter.validate_json(json.dumps(value, allow_nan=False), strict=True)
    except (ValueError, TypeError) as exc:
        raise DatasetValidationError(f'{path}: {exc}', code='annotation') from exc


def freeze_annotations(value, *, scope='dataset', schema=False, defaults=None):
    if value is None:
        value = {}
    if not isinstance(value, Mapping):
        raise DatasetValidationError('annotations must be a string-keyed mapping', code='annotation')
    values = {**(defaults or {}), **value}
    if not values:
        return MappingProxyType(values)

    from .registry import annotation_types

    # Providers build schemas during import. Typed columns and class defaults
    # can wait for registration until the first dataset is constructed.
    declarations = scope == 'column' and all(
        key == 'metadata' or isinstance(item, AnnotationValue) for key, item in values.items()
    )
    types = annotation_types(scope, discover=not (schema or declarations))
    for key, item in values.items():
        path = f'annotations.{key}'
        if not isinstance(key, str) or not key.strip():
            raise DatasetValidationError(f'{path}: expected a nonblank string key', code='annotation')
        if key == 'metadata':
            values[key] = _freeze_json(item, path, set())
            continue
        if key not in types and not (schema or (declarations and annotation_key(type(item)) == key)):
            raise DatasetValidationError(
                f'{path}: unknown {scope} annotation; install its provider or use metadata', code='annotation'
            )
        if key in types or isinstance(item, AnnotationValue):
            values[key] = _validate(types.get(key, type(item)), item, path)
        _check_immutable(values[key], path)
    return MappingProxyType(values)


def freeze_column_annotations(value):
    if isinstance(value, list):
        named = {}
        for index, item in enumerate(value):
            key = annotation_key(type(item))
            if key in named:
                raise DatasetValidationError(f'annotations[{index}]: duplicate {key!r}', code='annotation')
            named[key] = item
        value = named
    return freeze_annotations(value, scope='column')


def thaw(value):
    """Produce detached JSON, sorting only annotation objects, never physical columns."""
    if isinstance(value, BaseModel):
        value = value.model_dump(mode='json')
    if isinstance(value, Mapping):
        return {key.value if isinstance(key, Enum) else key: thaw(value[key]) for key in sorted(value)}
    if isinstance(value, tuple | list):
        return [thaw(item) for item in value]
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, Enum):
        return value.value
    return value
