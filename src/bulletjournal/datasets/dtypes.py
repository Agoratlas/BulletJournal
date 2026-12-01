"""Closed recursive logical dtype vocabulary (never evaluates stored strings)."""

import types
from dataclasses import dataclass
from datetime import datetime
from typing import Union, get_args, get_origin

import pandas as pd
from pandas.api import types as pt

from .errors import DatasetValidationError

SCALARS = {str: 'str', int: 'int', float: 'float', bool: 'bool', datetime: 'datetime'}
PYTHON_SCALARS = {value: key for key, value in SCALARS.items()}


@dataclass(frozen=True)
class LogicalType:
    kind: str
    item: 'LogicalType | None' = None
    key: 'LogicalType | None' = None
    nullable: bool = False

    @property
    def scalar(self):
        return self.kind not in ('list', 'dict')

    def describe(self):
        if self.scalar:
            return self.kind
        if self.kind == 'list':
            return {'kind': 'list', 'item': self.item.describe(), 'nullable_items': self.nullable}
        return {
            'kind': 'dict',
            'key': self.key.describe(),
            'value': self.item.describe(),
            'nullable_values': self.nullable,
        }

    def python_type(self):
        if self.kind == 'number':
            return int | float
        if self.scalar:
            return PYTHON_SCALARS[self.kind]
        item = self.item.python_type()
        if self.nullable:
            item = item | None
        return list[item] if self.kind == 'list' else dict[self.key.python_type(), item]


def parse_dtype(dtype, *, nested=False):
    try:
        if dtype in SCALARS:
            return LogicalType(SCALARS[dtype])
    except TypeError:
        pass
    origin, args = get_origin(dtype), get_args(dtype)
    if origin in (Union, types.UnionType):
        if not nested and len(args) == 2 and set(args) == {int, float}:
            return LogicalType('number')
        raise DatasetValidationError(f'Unsupported dtype union: {dtype}', code='dtype')
    if origin in (list, dict) and len(args) == (1 if origin is list else 2):
        child = args[-1]
        child_args = get_args(child)
        nullable = get_origin(child) in (Union, types.UnionType) and len(child_args) == 2 and type(None) in child_args
        if nullable:
            child = next(arg for arg in child_args if arg is not type(None))
        item = parse_dtype(child, nested=True)
        key = parse_dtype(args[0], nested=True) if origin is dict else None
        if key and not key.scalar:
            raise DatasetValidationError('Dictionary keys must be scalar', code='dtype')
        return LogicalType('list' if origin is list else 'dict', item, key, nullable)
    raise DatasetValidationError(f'Unsupported column dtype: {dtype}', code='dtype')


def dtype_from_description(value, *, nested=False):
    if isinstance(value, str) and value in PYTHON_SCALARS:
        return LogicalType(value)
    if value == 'number' and not nested:
        return LogicalType('number')
    if isinstance(value, dict):
        kind = value.get('kind')
        expected = {'kind', 'item', 'nullable_items'} if kind == 'list' else {'kind', 'key', 'value', 'nullable_values'}
        if kind in ('list', 'dict') and set(value) == expected:
            nullable = value['nullable_items' if kind == 'list' else 'nullable_values']
            if type(nullable) is bool:
                item = dtype_from_description(value['item' if kind == 'list' else 'value'], nested=True)
                key = dtype_from_description(value['key'], nested=True) if kind == 'dict' else None
                if key is None or key.scalar:
                    return LogicalType(kind, item, key, nullable)
    raise DatasetValidationError('Malformed or unsupported logical dtype', code='dtype')


def infer_dtype(dtype):
    if pt.is_object_dtype(dtype):
        raise DatasetValidationError('Object/nested columns need an explicit Column specification', code='dtype')
    if pt.is_bool_dtype(dtype):
        return bool
    if pt.is_integer_dtype(dtype):
        return int
    if pt.is_float_dtype(dtype):
        return float
    if isinstance(dtype, pd.DatetimeTZDtype):
        return datetime
    if isinstance(dtype, pd.StringDtype):
        return str
    raise DatasetValidationError(f'Cannot infer supported logical dtype from {dtype}', code='dtype')


def physical_compatible(logical, dtype):
    kind = logical.kind
    if kind in ('list', 'dict'):
        return pt.is_object_dtype(dtype)
    if kind == 'str':
        return pt.is_object_dtype(dtype) or isinstance(dtype, pd.StringDtype)
    if kind == 'bool':
        return pt.is_bool_dtype(dtype)
    if kind == 'datetime':
        return isinstance(dtype, pd.DatetimeTZDtype) and str(dtype.tz) == 'UTC'
    integer = pt.is_integer_dtype(dtype) and not pt.is_unsigned_integer_dtype(dtype) and dtype.itemsize <= 8
    floating = pt.is_float_dtype(dtype) and dtype.itemsize in (4, 8)
    return {'int': integer, 'float': floating, 'number': integer or floating}[kind]
