"""Deterministic explicit Arrow/Parquet codec for typed datasets."""

import json
from pathlib import Path
from typing import BinaryIO

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
from pandas.api.types import is_integer_dtype

from .dtypes import dtype_from_description
from .errors import DatasetValidationError
from .model import Column, Dataset
from .registry import get_dataset_type
from .validation import is_missing, valid_scalar, validate_dataset_values

METADATA_KEY = b'bulletjournal.dataset'
_SCALAR_ARROW = {
    'str': pa.string(),
    'int': pa.int64(),
    'float': pa.float64(),
    'bool': pa.bool_(),
    'datetime': pa.timestamp('ns', tz='UTC'),
}


def arrow_dtype(logical, number_type=None):
    if logical.kind == 'number':
        if number_type not in (pa.int64(), pa.float64()):
            raise DatasetValidationError(
                'number must have int64 or float64 physical representation', code='physical_schema'
            )
        return number_type
    if logical.scalar:
        return _SCALAR_ARROW[logical.kind]
    child = arrow_dtype(logical.item)
    if logical.kind == 'list':
        return pa.list_(pa.field('element', child, nullable=logical.nullable))
    return pa.map_(arrow_dtype(logical.key), pa.field('value', child, nullable=logical.nullable))


def _description_bytes(dataset):
    return json.dumps(dataset.describe(), ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode('utf-8')


def _encode_value(value, logical):
    if is_missing(value):
        return None
    if logical.scalar:
        if logical.kind == 'datetime':
            return pd.Timestamp(value).as_unit('ns')
        return value
    if logical.kind == 'list':
        return [_encode_value(item, logical.item) for item in value]
    return [(_encode_value(key, logical.key), _encode_value(item, logical.item)) for key, item in value.items()]


def write_dataset(dataset: Dataset, destination: str | Path | BinaryIO) -> None:
    """Validate and write one typed Parquet file, without serializing its index.

    Nonempty frames must have at least one physical column: Parquet cannot
    preserve rows in a zero-column table. Zero-row, zero-column datasets are
    supported. Unsupported shapes fail before any payload bytes are written.
    """
    if not isinstance(dataset, Dataset):
        raise DatasetValidationError('write_dataset requires a Dataset', code='codec', operation='write')
    try:
        # Full boundary validation is mandatory even if a notebook subclass
        # overrides the public convenience method. Provider extension points
        # are the ancestor-dispatched description/semantics hooks.
        Dataset.validate(dataset)
        if not len(dataset.df.columns) and len(dataset.df):
            raise DatasetValidationError(
                'Nonempty zero-column DataFrames cannot be preserved in Parquet; '
                'add a physical column before publication',
                code='shape',
            )
        registered = get_dataset_type(type(dataset).__name__)
        if registered is not type(dataset):
            raise DatasetValidationError('Concrete dataset class does not match registered identifier', code='registry')
        fields, arrays = [], []
        for name in dataset.df.columns:
            column = dataset.columns[name]
            number = pa.int64() if is_integer_dtype(dataset.df[name].dtype) else pa.float64()
            dtype = arrow_dtype(column._logical, number)
            fields.append(pa.field(name, dtype, nullable=column.nullable and name != dataset.primary_key))
            arrays.append(
                pa.array(
                    [_encode_value(value, column._logical) for value in dataset.df[name]], type=dtype, from_pandas=True
                )
            )
        schema = pa.schema(fields, metadata={METADATA_KEY: _description_bytes(dataset)})
        table = pa.Table.from_arrays(arrays, schema=schema)
        pq.write_table(
            table,
            destination,
            version='2.6',
            compression='zstd',
            compression_level=1,
            use_dictionary=True,
            write_statistics=True,
            row_group_size=1_048_576,
            store_schema=True,
        )
    except DatasetValidationError as exc:
        raise exc.with_context(type(dataset).__name__, 'write') from exc
    except (pa.ArrowException, TypeError, ValueError, OverflowError) as exc:
        raise DatasetValidationError(
            f'Unable to encode dataset: {exc}', code='codec', dataset_type=type(dataset).__name__, operation='write'
        ) from exc


def _no_duplicate_json_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise DatasetValidationError(f'Duplicate description key {key!r}', code='description')
        result[key] = value
    return result


def _parse_description(raw):
    try:
        description = json.loads(
            raw.decode('utf-8'),
            object_pairs_hook=_no_duplicate_json_keys,
            parse_constant=lambda value: (_ for _ in ()).throw(ValueError(f'Nonfinite JSON {value}')),
        )
    except (ValueError, UnicodeError) as exc:
        raise DatasetValidationError(f'Invalid dataset description JSON: {exc}', code='description') from exc
    if not isinstance(description, dict) or set(description) != {'type', 'primary_key', 'annotations', 'columns'}:
        raise DatasetValidationError('Malformed dataset description', code='description')
    if (
        not isinstance(description['type'], str)
        or not isinstance(description['columns'], dict)
        or not isinstance(description['annotations'], dict)
        or (description['primary_key'] is not None and not isinstance(description['primary_key'], str))
    ):
        raise DatasetValidationError('Malformed dataset type/columns', code='description')
    return description


def _parse_columns(specs):
    columns = {}
    for name, spec in specs.items():
        if not isinstance(spec, dict) or set(spec) != {'dtype', 'required', 'nullable', 'unique', 'annotations'}:
            raise DatasetValidationError('Malformed column specification', column=name, code='description')
        if not isinstance(spec['annotations'], dict):
            raise DatasetValidationError('Column annotations must be a JSON object', column=name, code='description')
        try:
            logical = dtype_from_description(spec['dtype'])
            columns[name] = Column(
                logical.python_type(),
                required=spec['required'],
                nullable=spec['nullable'],
                unique=spec['unique'],
                annotations=spec['annotations'],
            )
        except DatasetValidationError as exc:
            raise DatasetValidationError(str(exc), column=name, code=exc.issues[0].code) from exc
    return columns


def _decode_value(value, logical, nullable, path):
    if is_missing(value):
        if not nullable:
            raise DatasetValidationError(f'{path}: unexpected null', code='physical_schema')
        return None
    if logical.scalar:
        if logical.kind == 'datetime':
            value = pd.Timestamp(value).as_unit('ns')
        if not valid_scalar(value, logical.kind):
            raise DatasetValidationError(f'{path}: invalid scalar value', code='physical_schema')
        return value
    if logical.kind == 'list':
        if not isinstance(value, list):
            raise DatasetValidationError(f'{path}: invalid Arrow list', code='physical_schema')
        return [
            _decode_value(item, logical.item, logical.nullable, f'{path}[{index}]') for index, item in enumerate(value)
        ]
    result = {}
    if not isinstance(value, list):
        raise DatasetValidationError(f'{path}: invalid Arrow map', code='physical_schema')
    for index, (key, item) in enumerate(value):
        key = _decode_value(key, logical.key, False, f'{path}.key[{index}]')
        if key in result:
            raise DatasetValidationError(f'{path}: duplicate map key under Python equality', code='map_key')
        result[key] = _decode_value(item, logical.item, logical.nullable, f'{path}.value[{index}]')
    return result


def read_dataset(source: str | Path | BinaryIO) -> Dataset:
    concrete_name = None
    try:
        # A dataset is exactly one file, not a directory/hive dataset whose
        # partition columns or inferred schema could alter the description.
        table = pq.ParquetFile(source).read()
        metadata = table.schema.metadata or {}
        if METADATA_KEY not in metadata:
            raise DatasetValidationError(
                'Parquet has no bulletjournal.dataset description; import this plain table explicitly as a DataFrame',
                code='description',
            )
        description = _parse_description(metadata[METADATA_KEY])
        concrete_name = description['type']
        cls = get_dataset_type(concrete_name)
        columns = _parse_columns(description['columns'])
        if len(set(table.column_names)) != len(table.column_names):
            raise DatasetValidationError('Duplicate physical columns', code='physical_schema')
        frame_columns = {}
        for name in columns.keys() - set(table.column_names):
            raise DatasetValidationError('Descriptor for absent physical column', column=name, code='physical_schema')
        for field in table.schema:
            if field.name not in columns:
                raise DatasetValidationError('Undescribed physical column', column=field.name, code='physical_schema')
            column = columns[field.name]
            expected = arrow_dtype(column._logical, field.type if column._logical.kind == 'number' else None)
            nullable = column.nullable and field.name != description['primary_key']
            if field.type != expected or field.nullable != nullable:
                raise DatasetValidationError(
                    f'Physical Arrow schema does not match description: expected {expected} '
                    f'(nullable={nullable}), got {field}',
                    column=field.name,
                    code='physical_schema',
                )
            values = [
                _decode_value(value, column._logical, nullable, f'{field.name}[{row}]')
                for row, value in enumerate(table[field.name].to_pylist())
            ]
            kind = column._logical.kind
            dtype = {
                'str': 'string',
                'int': 'Int64',
                'float': 'Float64',
                'bool': 'boolean',
                'datetime': 'datetime64[ns, UTC]',
                'list': 'object',
                'dict': 'object',
                'number': 'Int64' if pa.types.is_integer(field.type) else 'Float64',
            }[kind]
            frame_columns[field.name] = pd.Series(values, dtype=dtype)
        frame = pd.DataFrame(frame_columns, index=pd.RangeIndex(table.num_rows))
        persisted = set(description['annotations'])
        dataset = cls(
            frame, columns=columns, primary_key=description['primary_key'], annotations=description['annotations']
        )
        # Defaults generated for new instances must never replace lost persisted values.
        missing = dataset.annotations.keys() - persisted
        if missing:
            raise DatasetValidationError(f'Missing persisted dataset annotations: {sorted(missing)}', code='annotation')
        validate_dataset_values(dataset)
        return dataset
    except DatasetValidationError as exc:
        raise exc.with_context(concrete_name, 'read') from exc
    except (pa.ArrowException, TypeError, ValueError, OverflowError) as exc:
        raise DatasetValidationError(
            f'Unable to decode dataset: {exc}', code='codec', dataset_type=concrete_name, operation='read'
        ) from exc
