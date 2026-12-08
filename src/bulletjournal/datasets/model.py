"""Immutable structural descriptions around deliberately mutable DataFrames."""

from collections.abc import Mapping
from dataclasses import dataclass, field
from types import MappingProxyType
from typing import Self

import pandas as pd

from .annotations import freeze_annotations, freeze_column_annotations, thaw
from .dtypes import LogicalType, infer_dtype, parse_dtype, physical_compatible
from .errors import DatasetValidationError

INHERIT = object()


def check_name(name):
    if not isinstance(name, str) or not name:
        raise DatasetValidationError('Column names must be non-empty strings', code='column_name')


@dataclass(frozen=True, init=False)
class Column:
    dtype: object
    required: bool
    nullable: bool
    unique: bool
    annotations: Mapping
    _logical: LogicalType = field(repr=False)

    def __init__(self, dtype, *, required=False, nullable=True, unique=False, annotations=None):
        logical = parse_dtype(dtype)
        if any(type(flag) is not bool for flag in (required, nullable, unique)):
            raise DatasetValidationError('Column flags must be booleans', code='description')
        if unique and not logical.scalar:
            raise DatasetValidationError('unique is supported only for scalar columns', code='description')
        for name, value in (
            ('dtype', logical.python_type()),
            ('_logical', logical),
            ('required', required),
            ('nullable', nullable),
            ('unique', unique),
            ('annotations', freeze_column_annotations(annotations)),
        ):
            object.__setattr__(self, name, value)

    def with_annotations(self, **updates) -> 'Column':
        return Column(
            self.dtype,
            required=self.required,
            nullable=self.nullable,
            unique=self.unique,
            annotations={**thaw(self.annotations), **updates},
        )

    def describe(self) -> dict[str, object]:
        return {
            'dtype': self._logical.describe(),
            'required': self.required,
            'nullable': self.nullable,
            'unique': self.unique,
            'annotations': thaw(self.annotations),
        }


def freeze_columns(columns):
    if columns is None:
        columns = {}
    if not isinstance(columns, Mapping):
        raise DatasetValidationError('columns must be a mapping', code='description')
    result = {}
    for name, column in columns.items():
        check_name(name)
        if not isinstance(column, Column):
            raise DatasetValidationError('Expected a Column descriptor', column=name, code='description')
        result[name] = column
    return MappingProxyType(result)


def check_refinement(name, column, inherited):
    if column._logical != inherited._logical:
        raise DatasetValidationError('Cannot change inherited logical dtype', column=name, code='schema')
    if (
        (inherited.required and not column.required)
        or (not inherited.nullable and column.nullable)
        or (inherited.unique and not column.unique)
    ):
        raise DatasetValidationError('Cannot weaken inherited structural guarantees', column=name, code='schema')


def check_key(primary_key, columns):
    if primary_key is None or primary_key is INHERIT:
        return
    check_name(primary_key)
    if primary_key not in columns or not columns[primary_key]._logical.scalar:
        raise DatasetValidationError(
            'Primary key must bind a described scalar column', column=primary_key, code='primary_key'
        )


@dataclass(frozen=True, init=False)
class Schema:
    columns: Mapping
    primary_key: object
    annotations: Mapping

    def __init__(self, *, columns=None, primary_key=INHERIT, annotations=None):
        columns = freeze_columns(columns)
        # A local schema may bind a column inherited from its Dataset parent.
        # Binding validity is checked after schema composition.
        if primary_key is not None and primary_key is not INHERIT:
            check_name(primary_key)
        object.__setattr__(self, 'columns', columns)
        object.__setattr__(self, 'primary_key', primary_key)
        object.__setattr__(self, 'annotations', freeze_annotations(annotations))


def get_dataset_ancestors(cls: type['Dataset']) -> tuple[type['Dataset'], ...]:
    """Base-first Dataset ancestry, isolated from registry/compatibility users."""
    return tuple(reversed([base for base in cls.__mro__ if issubclass(base, Dataset)]))


class Dataset:
    schema = Schema(primary_key=None)

    def __init_subclass__(cls, **kwargs):
        super().__init_subclass__(**kwargs)
        bases = [base for base in cls.__bases__ if issubclass(base, Dataset)]
        if len(bases) != 1:
            raise DatasetValidationError('Exactly one direct Dataset-derived base is supported', code='schema')
        inherited = bases[0].schema
        local = cls.__dict__.get('schema', Schema())
        if not isinstance(local, Schema):
            raise DatasetValidationError('schema must be a Schema', code='schema')
        columns = dict(inherited.columns)
        for name, column in local.columns.items():
            if name in columns:
                check_refinement(name, column, columns[name])
            columns[name] = column
        key = inherited.primary_key if local.primary_key is INHERIT else local.primary_key
        if inherited.primary_key is not None and key != inherited.primary_key:
            raise DatasetValidationError('Cannot clear or rebind inherited primary key', code='schema')
        check_key(key, columns)
        cls.schema = Schema(
            columns=columns,
            primary_key=key,
            annotations={**thaw(inherited.annotations), **thaw(local.annotations)},
        )

    def __init__(self, df: pd.DataFrame, *, columns=None, primary_key=INHERIT, annotations=None):
        if not isinstance(df, pd.DataFrame):
            raise DatasetValidationError('df must be a pandas DataFrame', code='shape')
        schema = type(self).schema
        Dataset._check_frame_names(df)
        for name, column in schema.columns.items():
            if column.required and name not in df:
                raise DatasetValidationError('Required column is absent', column=name, code='required')
        overrides = freeze_columns(columns)
        for name, column in overrides.items():
            if name not in df:
                raise DatasetValidationError('Descriptor for absent column', column=name, code='description')
            if name in schema.columns:
                check_refinement(name, column, schema.columns[name])
        effective = {}
        for name in df.columns:
            if name in overrides:
                effective[name] = overrides[name]
            elif name in schema.columns:
                effective[name] = schema.columns[name]
            else:
                try:
                    effective[name] = Column(infer_dtype(df[name].dtype))
                except DatasetValidationError as exc:
                    raise DatasetValidationError(str(exc), code='dtype', column=name) from exc
        key = schema.primary_key if primary_key is INHERIT else primary_key
        if schema.primary_key is not None and key != schema.primary_key:
            raise DatasetValidationError('Cannot clear or rebind class primary key', code='primary_key')
        check_key(key, effective)
        self._df = df
        self._columns = freeze_columns(effective)
        self._primary_key = key
        self._annotations = freeze_annotations({**thaw(schema.annotations), **thaw(freeze_annotations(annotations))})
        Dataset._validate_description(self)

    @property
    def df(self) -> pd.DataFrame:
        return self._df

    @property
    def columns(self) -> Mapping[str, Column]:
        return self._columns

    @property
    def primary_key(self) -> str | None:
        return self._primary_key

    @property
    def annotations(self) -> Mapping[str, object]:
        return self._annotations

    @staticmethod
    def _check_frame_names(df):
        if isinstance(df.columns, pd.MultiIndex) or not df.columns.is_unique:
            raise DatasetValidationError(
                'Columns must be distinct non-empty strings; MultiIndex is unsupported', code='column_name'
            )
        for name in df.columns:
            check_name(name)

    def _run_hooks(self, name):
        for ancestor in get_dataset_ancestors(type(self)):
            hook = ancestor.__dict__.get(name)
            if hook is not None:
                hook(self)

    def _check_described_columns(self):
        Dataset._check_frame_names(self.df)
        for name in self.df.columns:
            if name not in self.columns:
                raise DatasetValidationError('Undescribed column; use with_df', column=name, code='description')
        for name in self.columns:
            if name not in self.df.columns:
                raise DatasetValidationError('Described column is absent; use with_df', column=name, code='description')

    def _validate_description(self):
        from .registry import annotation_rules

        Dataset._check_described_columns(self)
        for name, column in self.columns.items():
            if not physical_compatible(column._logical, self.df[name].dtype):
                raise DatasetValidationError(
                    f'Physical dtype {self.df[name].dtype} does not satisfy {column._logical.describe()}',
                    column=name,
                    code='dtype',
                )
        Dataset._run_hooks(self, 'validate_description')
        for rule in annotation_rules():
            rule.validate_description(self)

    def validate(self) -> None:
        from .validation import validate_dataset_values

        Dataset._validate_description(self)
        validate_dataset_values(self)

    def describe(self) -> dict[str, object]:
        Dataset._check_described_columns(self)
        return {
            'type': type(self).__name__,
            'primary_key': self.primary_key,
            'annotations': thaw(self.annotations),
            'columns': {name: self.columns[name].describe() for name in self.df.columns},
        }

    def with_df(self, frame: pd.DataFrame, *, column_updates: Mapping[str, Column] | None = None) -> Self:
        from .registry import annotation_rules

        if not isinstance(frame, pd.DataFrame):
            raise DatasetValidationError('df must be a pandas DataFrame', code='shape')
        retained = {name: column for name, column in self.columns.items() if name in frame}
        annotations = thaw(self.annotations)
        for rule in annotation_rules():
            for key in rule.column_bindings:
                name = annotations.get(key)
                if isinstance(name, str) and name in self.columns and name not in retained:
                    annotations[key] = None
        return type(self)(
            frame,
            columns={**retained, **freeze_columns(column_updates)},
            primary_key=self.primary_key,
            annotations=annotations,
        )

    def with_annotations(self, **updates) -> Self:
        return type(self)(
            self.df,
            columns=self.columns,
            primary_key=self.primary_key,
            annotations={**thaw(self.annotations), **updates},
        )
