"""Typed, validated, single-DataFrame datasets and their Parquet persistence."""

from .annotations import AnnotationValue
from .codec import read_dataset, write_dataset
from .errors import DatasetValidationError, ValidationIssue
from .model import Column, Dataset, Schema, get_dataset_ancestors
from .registry import (
    AnnotationRules,
    discover_dataset_types,
    get_dataset_type,
    get_dataset_types,
    register_annotation_rules,
    register_dataset_type,
)

__all__ = [
    'AnnotationRules',
    'AnnotationValue',
    'Column',
    'Dataset',
    'DatasetValidationError',
    'Schema',
    'ValidationIssue',
    'discover_dataset_types',
    'get_dataset_ancestors',
    'get_dataset_type',
    'get_dataset_types',
    'read_dataset',
    'register_annotation_rules',
    'register_dataset_type',
    'write_dataset',
]
