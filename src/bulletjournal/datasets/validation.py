"""Full value checks, independent of provider semantics."""

from datetime import datetime

import numpy as np
import pandas as pd

from .errors import DatasetValidationError, ValidationIssue
from .model import Dataset
from .registry import annotation_rules


def validate_dataset_values(dataset):
    validate_values(dataset)
    for rule in annotation_rules():
        rule.validate_values(dataset)
    Dataset._run_hooks(dataset, 'validate_semantics')


def is_missing(value):
    if value is None or value is pd.NA or value is pd.NaT:
        return True
    if isinstance(value, float | np.floating):
        return bool(np.isnan(value))
    if isinstance(value, np.datetime64):
        return bool(np.isnat(value))
    return False


def valid_scalar(value, kind):
    if kind == 'str':
        return isinstance(value, str)
    if kind == 'bool':
        return isinstance(value, bool | np.bool_)
    if kind == 'int':
        return (
            isinstance(value, int | np.integer) and not isinstance(value, bool | np.bool_) and -(2**63) <= value < 2**63
        )
    if kind == 'float':
        return isinstance(value, float | np.floating)
    if kind == 'number':
        return valid_scalar(value, 'int') or valid_scalar(value, 'float')
    if kind == 'datetime':
        if not isinstance(value, datetime) or value.tzinfo is None or str(value.tzinfo) != 'UTC':
            return False
        try:
            pd.Timestamp(value).as_unit('ns')
            return True
        except (ValueError, OverflowError):
            return False
    return False


def value_problem(value, logical, nullable, path='cell'):
    if is_missing(value):
        return None if nullable else f'{path}: null is not permitted'
    if logical.scalar:
        return None if valid_scalar(value, logical.kind) else f'{path}: expected {logical.kind}'
    if logical.kind == 'list':
        if not isinstance(value, list):
            return f'{path}: expected Python list'
        for index, item in enumerate(value):
            problem = value_problem(item, logical.item, logical.nullable, f'{path}[{index}]')
            if problem:
                return problem
    else:
        if not isinstance(value, dict):
            return f'{path}: expected Python dict'
        for index, (key, item) in enumerate(value.items()):
            problem = value_problem(key, logical.key, False, f'{path}.key[{index}]') or value_problem(
                item, logical.item, logical.nullable, f'{path}.value[{index}]'
            )
            if problem:
                return problem
    return None


def validate_values(dataset):
    issues = []
    for name in dataset.df.columns:
        column = dataset.columns[name]
        series = dataset.df[name]
        nullable = column.nullable and name != dataset.primary_key
        bad_rows, messages = [], []
        logical = column._logical
        metadata_proves_values = logical.scalar and not pd.api.types.is_object_dtype(series.dtype)
        if logical.kind == 'datetime' and series.dtype.unit != 'ns':
            metadata_proves_values = False  # Check nanosecond representability.
        if metadata_proves_values:
            if not nullable:
                bad_rows = [int(row) for row in np.flatnonzero(series.isna().to_numpy())[:10]]
                if bad_rows:
                    messages.append('cell: null is not permitted')
        else:
            for row, value in enumerate(series):
                problem = value_problem(value, logical, nullable)
                if problem:
                    bad_rows.append(row)
                    if problem not in messages:
                        messages.append(problem)
                    if len(bad_rows) == 10:
                        break
        if bad_rows:
            keys = ()
            if dataset.primary_key in dataset.df.columns:
                keys = tuple(dataset.df[dataset.primary_key].iloc[bad_rows])
            issues.append(ValidationIssue('value', '; '.join(messages), name, tuple(bad_rows), keys))
        if not bad_rows and (column.unique or name == dataset.primary_key):
            valid = ~series.isna()
            duplicates = series[valid].duplicated(keep=False)
            positions = np.flatnonzero(valid.to_numpy())[duplicates.to_numpy()][:10]
            if len(positions):
                keys = (
                    tuple(dataset.df[dataset.primary_key].iloc[positions])
                    if dataset.primary_key in dataset.df.columns
                    else ()
                )
                issues.append(
                    ValidationIssue(
                        'unique', 'Non-null values must be unique', name, tuple(int(i) for i in positions), keys
                    )
                )
    if issues:
        raise DatasetValidationError(issues, dataset_type=type(dataset).__name__)
