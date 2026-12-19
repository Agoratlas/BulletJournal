"""Focused contracts for immutable dataset descriptions and typed persistence."""

import io
import json
from collections.abc import Mapping
from dataclasses import FrozenInstanceError, replace
from datetime import UTC, datetime
from enum import Enum
from types import MappingProxyType, SimpleNamespace
from typing import Any
from uuid import UUID, uuid4

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from pydantic import ValidationError, field_serializer, field_validator, model_serializer, model_validator

from bulletjournal.datasets import (
    AnnotationRules,
    AnnotationValue,
    Column,
    Dataset,
    DatasetValidationError,
    Schema,
    get_dataset_ancestors,
    get_dataset_type,
    get_dataset_types,
    read_dataset,
    register_annotation_rules,
    register_dataset_type,
    registry,
    write_dataset,
)
from bulletjournal.datasets.codec import METADATA_KEY, _description_bytes, arrow_dtype


@pytest.fixture(autouse=True)
def isolated_registry(monkeypatch):
    monkeypatch.setattr(registry, '_rules', {})
    monkeypatch.setattr(registry, '_types', {'Dataset': Dataset})
    monkeypatch.setattr(registry, '_discovered', True)
    monkeypatch.setattr(registry, '_discovering', False)


def roundtrip(dataset):
    buffer = io.BytesIO()
    write_dataset(dataset, buffer)
    buffer.seek(0)
    return read_dataset(buffer)


class Measure(AnnotationValue):
    key = 'measure'
    label: str
    inputs: tuple[str, ...] = ()


class Marker(AnnotationValue):
    key = 'marker'


def no_checks(dataset):
    pass


RULES = AnnotationRules(
    dataset_annotations={'identifier': UUID, 'enabled': bool, 'choice': str | None, 'measure': Measure},
    column_annotations={'measure': Measure, 'marker': Marker},
    validate_description=no_checks,
    validate_values=no_checks,
    column_bindings=('choice',),
)


def test_provider_binding_on_plain_dataset():
    calls = []

    def description(dataset):
        calls.append('description')
        choice = dataset.annotations.get('choice')
        if choice is not None and choice not in dataset.columns:
            raise DatasetValidationError('Invalid choice')

    def values(dataset):
        calls.append('values')

    register_annotation_rules('synthetic', replace(RULES, validate_description=description, validate_values=values))
    frame = pd.DataFrame({'x': [1], 'y': [2]})
    source = Dataset(frame, annotations={'choice': 'x', 'metadata': {'opaque': 'x'}})
    assert calls == ['description']
    calls.clear()
    loaded = roundtrip(source)
    assert calls == ['description', 'values', 'description', 'values']
    dropped = loaded.with_df(frame[['y']])
    assert dropped.annotations == {'choice': None, 'metadata': {'opaque': 'x'}}
    assert roundtrip(dropped).with_df(frame).annotations == dropped.annotations
    assert source.annotations['choice'] == 'x'
    with pytest.raises(DatasetValidationError, match='Invalid choice'):
        dropped.with_annotations(choice='x')


def test_absent_descriptors_and_required_columns():
    class Table(Dataset):
        schema = Schema(columns={'id': Column(int, required=True), 'optional': Column(int)})

    with pytest.raises(DatasetValidationError, match='id'):
        Table(pd.DataFrame())
    frame = pd.DataFrame({'id': [1]})
    table = Table(frame)
    assert list(table.describe()['columns']) == ['id']
    with pytest.raises(DatasetValidationError, match='optional'):
        Table(frame, columns={'optional': Column(int)})
    with pytest.raises(DatasetValidationError, match='optional'):
        table.with_df(frame, column_updates={'optional': Column(int)})


def test_publication_rejects_removed_column_and_phantom_metadata():
    source = Dataset(pd.DataFrame({'x': [1], 'optional': [2]}))
    del source.df['optional']
    with pytest.raises(DatasetValidationError, match='optional'):
        source.describe()
    with pytest.raises(DatasetValidationError, match='optional'):
        write_dataset(source, io.BytesIO())
    valid = Dataset(source.df)
    description = valid.describe()
    description['columns']['optional'] = Column(int).describe()
    payload = external_payload(valid, metadata={METADATA_KEY: json.dumps(description).encode()})
    with pytest.raises(DatasetValidationError, match='optional'):
        read_dataset(payload)


def test_description_is_defensively_copied_and_frozen():
    annotations = {'metadata': {'values': [{'label': 'Count', 'details': [1, True, None]}]}}
    column = Column(str, annotations=annotations)
    schema = Schema(columns={'text': column}, annotations=annotations)

    class FrozenExample(Dataset):
        pass

    FrozenExample.schema = schema
    frame = pd.DataFrame({'text': pd.Series(['hi'], dtype='string')})
    data = FrozenExample(frame, annotations=annotations)
    annotations['metadata']['values'].clear()
    assert data.df is frame
    assert data.describe()['annotations']['metadata']['values'][0]['label'] == 'Count'
    with pytest.raises(TypeError):
        data.annotations['metadata']['values'][0]['details'][1] = 2
    with pytest.raises(TypeError):
        data.annotations['metadata'] = None
    with pytest.raises(TypeError):
        data.columns['other'] = Column(int)
    with pytest.raises(FrozenInstanceError):
        column.required = True
    with pytest.raises(AttributeError):
        data.primary_key = 'text'
    description = data.describe()
    description['columns']['text']['annotations'].clear()
    assert data.columns['text'].annotations


@pytest.mark.parametrize('value', [object(), Marker(), np.int64(1), float('nan'), float('inf'), {1: 'bad'}])
def test_invalid_annotation_reports_path(value):
    with pytest.raises(DatasetValidationError, match=r'annotations\.metadata\.bad'):
        Column(str, annotations={'metadata': {'bad': value}})


def test_top_level_metadata_array_survives_updates_and_rejects_cycles():
    frame = pd.DataFrame({'x': [1]})
    values = [{'one': [1]}]
    column = Column(int, annotations={'metadata': values})
    data = Dataset(frame, annotations=column.annotations, columns={'x': column.with_annotations()})
    restored = roundtrip(data.with_df(frame))
    assert restored.describe()['annotations']['metadata'] == values
    assert restored.columns['x'] == column
    loop = {}
    loop['self'] = MappingProxyType(loop)
    with pytest.raises(DatasetValidationError, match='cyclic'):
        Column(int, annotations={'metadata': loop['self']})


def test_nonfinite_scalars_and_mutable_provider_fields_cannot_enter_a_description():
    class Mutable(AnnotationValue):
        key = 'mutable'
        values: tuple[dict[str, int], ...]

    register_annotation_rules(
        'synthetic', replace(RULES, dataset_annotations={'ratio': float}, column_annotations={'mutable': Mutable})
    )
    with pytest.raises(DatasetValidationError, match=r'annotations\.ratio'):
        Dataset(pd.DataFrame(), annotations={'ratio': float('inf')})
    with pytest.raises(DatasetValidationError, match=r'annotations\.mutable\.values'):
        Column(int, annotations=[Mutable(values=({'key': 1},))])


def test_unregistered_semantics_need_a_provider_even_on_plain_datasets():
    with pytest.raises(DatasetValidationError, match=r'annotations\.measure.*provider'):
        Column(str, annotations={'measure': {'label': 'Size'}})
    with pytest.raises(DatasetValidationError, match=r'annotations\.bad'):
        Dataset(pd.DataFrame(), annotations={'bad': {}})
    declaration = Column(int, annotations=[Marker()])
    with pytest.raises(DatasetValidationError, match=r'x: annotations\.marker.*provider'):
        Dataset(pd.DataFrame({'x': [1]}), columns={'x': declaration})
    assert Dataset(pd.DataFrame()).annotations == {}


def test_discovery_is_deferred_for_typed_declarations_and_scalar_defaults(monkeypatch):
    monkeypatch.setattr(registry, '_discovered', False)
    calls = []

    def discover(**kwargs):
        calls.append(kwargs)
        return [SimpleNamespace(name='synthetic', value='provider:load', load=lambda: load)]

    def load():
        register_annotation_rules('synthetic', RULES)
        return [Readings]

    monkeypatch.setattr(registry.metadata, 'entry_points', discover)
    measure = Measure(label='Reading', inputs=('z', 'a'))

    class Readings(Dataset):
        schema = Schema(
            columns={'x': Column(int, annotations=[measure, Marker()])},
            annotations={'measure': measure, 'enabled': True, 'choice': None},
        )

    assert calls == []
    assert Readings.schema.columns['x'].annotation(Measure) == measure
    keyed = Column(int, annotations={'marker': {}, 'measure': {'inputs': ['z', 'a'], 'label': 'Reading'}})
    assert keyed == Readings.schema.columns['x']
    identifier = uuid4()
    readings = Readings(pd.DataFrame({'x': [1]}), annotations={'identifier': str(identifier)})
    assert readings.annotations == {**Readings.schema.annotations, 'identifier': identifier}
    description = readings.describe()
    assert description['annotations']['identifier'] == str(identifier)
    assert description['annotations']['measure']['inputs'] == ['z', 'a']
    restored = roundtrip(readings.with_df(readings.df.iloc[:0]))
    assert type(restored) is Readings
    assert restored.columns['x'].annotation(Measure) == measure
    assert restored.annotations == readings.annotations
    assert calls == [{'group': 'bulletjournal.datasets'}]


def test_annotation_rules_are_immutable_idempotent_and_scoped():
    settings = {'marker': bool}
    rules = replace(RULES, dataset_annotations=settings)
    register_annotation_rules('synthetic', rules)
    settings['marker'] = int
    register_annotation_rules('synthetic', replace(rules))
    assert registry.annotation_rules() == (rules,)
    with pytest.raises(TypeError):
        rules.dataset_annotations['marker'] = int
    with pytest.raises(DatasetValidationError, match='Conflicting annotation rules'):
        register_annotation_rules('synthetic', RULES)
    with pytest.raises(DatasetValidationError, match='Conflicting dataset annotation'):
        register_annotation_rules('other', replace(RULES, dataset_annotations={'marker': str}))
    with pytest.raises(DatasetValidationError, match='Conflicting column annotation'):
        register_annotation_rules('other', replace(RULES, column_annotations={'marker': Measure}))
    with pytest.raises(DatasetValidationError, match='Expected AnnotationValue'):
        register_annotation_rules('other', replace(RULES, column_annotations={'wrong': Marker}))
    for key in ('metadata', '', ' '):
        with pytest.raises(DatasetValidationError, match='Invalid'):
            register_annotation_rules('other', replace(RULES, dataset_annotations={key: str}))
    assert registry.annotation_rules() == (rules,)
    data = Dataset(
        pd.DataFrame({'x': [1]}), annotations={'marker': True}, columns={'x': Column(int, annotations=[Marker()])}
    )
    assert roundtrip(data).annotations['marker'] is True


@pytest.mark.parametrize('order', [(bool, str), (str, bool)])
def test_conflicting_annotation_discovery_fails_in_both_orders(monkeypatch, order):
    def load(provider, kind):
        register_annotation_rules(provider, replace(RULES, dataset_annotations={'enabled': kind}))
        return []

    entries = [
        SimpleNamespace(name=name, value='test:load', load=lambda n=name, t=kind: lambda: load(n, t))
        for name, kind in zip(('a', 'b'), order, strict=True)
    ]
    monkeypatch.setattr(registry, '_discovered', False)
    monkeypatch.setattr(registry.metadata, 'entry_points', lambda **kwargs: entries)
    with pytest.raises(DatasetValidationError, match='Conflicting dataset annotation'):
        get_dataset_types()


def test_strict_singleton_declarations_and_keyed_validation():
    register_annotation_rules('synthetic', RULES)
    measure = Measure(label='Size')
    with pytest.raises(ValidationError):
        measure.label = 'Change'
    with pytest.raises(ValidationError):
        Measure(label=1)
    with pytest.raises(ValidationError):
        Measure(label='x', extra=True)
    for annotations in ([measure, measure], [measure, Measure(label='y')]):
        with pytest.raises(DatasetValidationError, match="duplicate 'measure'"):
            Column(int, annotations=annotations)
    for annotations in ([AnnotationValue()], [None], ['measure'], {1: 'invalid'}, {'marker': measure}):
        with pytest.raises(DatasetValidationError):
            Column(int, annotations=annotations)
    for raw in ({'label': 1}, {'label': 'x', 'inptus': []}, [{'label': 'x'}], None):
        with pytest.raises(DatasetValidationError, match=r'annotations\.measure'):
            Column(int, annotations={'measure': raw})
    for key, value in (
        ('enabled', 'true'),
        ('enabled', 1),
        ('identifier', None),
        ('identifier', 'bad'),
        ('marker', {}),
    ):
        with pytest.raises(DatasetValidationError, match=f'annotations.{key}'):
            Dataset(pd.DataFrame(), annotations={key: value})


def test_typed_declarations_revalidate_unchecked_model_copies():
    measure = Measure(label='Valid')
    invalid = measure.model_copy(update={'label': 1})
    with pytest.raises(DatasetValidationError, match=r'annotations\.measure'):
        Column(int, annotations=[invalid])
    register_annotation_rules('synthetic', RULES)
    for value in (invalid, measure.model_copy(update={'extra': True}), Measure.model_construct()):
        with pytest.raises(DatasetValidationError, match=r'annotations\.measure'):
            Column(int, annotations=[value])
        with pytest.raises(DatasetValidationError, match=r'annotations\.measure'):
            Dataset(pd.DataFrame(), annotations={'measure': value})
    valid = measure.model_copy(update={'label': 'Replacement'})
    assert Column(int, annotations=[valid]).annotation(Measure) == valid


def test_column_discovery_requires_an_exact_match_in_physical_order():
    register_annotation_rules('synthetic', RULES)
    data = Dataset(
        pd.DataFrame({'z': [1], 'other': [2], 'a': [3]}),
        columns={
            'a': Column(int, annotations=[Measure(label='Time')]),
            'z': Column(int, annotations=[Marker(), Measure(label='Size')]),
            'other': Column(int, annotations={'metadata': {'measure': {'label': 'Size'}}}),
        },
    )
    assert data.search_columns(annotation=Measure) == ['z', 'a']
    assert data.require_column(annotation=Marker) == 'z'
    assert data.require_column(annotation=Measure, column='a') == 'a'
    assert data.require_column(annotation=Measure, where=lambda item: item.label == 'Time') == 'a'
    assert data.search_columns(annotation=Measure, where=lambda item: False) == []
    with pytest.raises(DatasetValidationError, match=r"Measure.*None.*\['z', 'a'\]"):
        data.require_column(annotation=Measure)
    with pytest.raises(DatasetValidationError, match=r"Measure.*'a'.*\['z'\]"):
        data.require_column(annotation=Measure, where=lambda item: item.label == 'Size', column='a')
    with pytest.raises(DatasetValidationError, match=r"Marker.*'absent'.*\['z'\]"):
        data.require_column(annotation=Marker, column='absent')
    with pytest.raises(DatasetValidationError, match='Measure'):
        data.columns['other'].annotation(Measure)
    with pytest.raises(DatasetValidationError, match='class'):
        data.search_columns(annotation='measure')
    dropped = data.with_df(data.df[['other']]).with_df(data.df)
    with pytest.raises(DatasetValidationError, match=r'Measure.*\[\]'):
        dropped.require_column(annotation=Measure)


def test_model_serializers_preserve_omitted_null_and_nested_immutable_fields():
    class Lookup(AnnotationValue):
        key = 'lookup'
        values: Mapping[str, str]
        default: str | None = None

        @field_validator('values')
        @classmethod
        def freeze(cls, values):
            return MappingProxyType(dict(values))

        @field_serializer('values')
        def serialize_values(self, values):
            return dict(values)

        @model_serializer(mode='wrap')
        def serialize(self, handler):
            result = handler(self)
            if 'default' not in self.model_fields_set:
                result.pop('default')
            return result

    register_annotation_rules('synthetic', replace(RULES, column_annotations={'lookup': Lookup}))
    source = {'z': 'last', '000': 'first'}
    column = Column(int, annotations=[Lookup(values=source)])
    update = column.with_annotations(lookup={'values': source, 'default': None})
    source.clear()
    data = Dataset(pd.DataFrame({'z': [1], 'a': [2]}), columns={'z': column, 'a': update})
    restored = roundtrip(data.with_annotations(enabled=True))
    lookup = restored.columns['z'].annotation(Lookup)
    with pytest.raises(TypeError):
        lookup.values['000'] = 'new'
    lookup.model_fields_set.add('default')
    restored.columns['a'].annotation(Lookup).model_fields_set.clear()
    description = restored.describe()['columns']
    assert list(description) == ['z', 'a']
    assert 'default' not in description['z']['annotations']['lookup']
    assert description['a']['annotations']['lookup']['default'] is None
    values = description['z']['annotations']['lookup']['values']
    assert list(values) == ['000', 'z']
    values.clear()
    assert lookup.values['000'] == 'first'
    assert _description_bytes(restored) == _description_bytes(data.with_annotations(enabled=True))


def test_string_enums_and_scalar_model_serialization():
    class Unit(Enum):
        INCH = 'inch'

    class Stream(AnnotationValue):
        key = 'stream'
        name: str

        @model_validator(mode='before')
        @classmethod
        def load(cls, value):
            return {'name': value} if isinstance(value, str) else value

        @model_serializer
        def dump(self):
            return self.name

    register_annotation_rules(
        'synthetic', replace(RULES, dataset_annotations={'unit': Unit}, column_annotations={'stream': Stream})
    )
    stream = Stream(name='input')
    data = Dataset(
        pd.DataFrame({'x': [1]}), columns={'x': Column(int, annotations=[stream])}, annotations={'unit': Unit.INCH}
    )
    description = data.describe()
    assert description['columns']['x']['annotations'] == {'stream': 'input'}
    assert description['annotations'] == {'unit': 'inch'}
    restored = roundtrip(data)
    assert restored.columns['x'].annotation(Stream) == stream
    assert restored.annotations['unit'] is Unit.INCH


def test_annotation_updates_are_complete_top_level_replacements():
    register_annotation_rules('synthetic', RULES)
    measure = Measure(label='Original', inputs=('a',))
    column = Column(str, required=True, nullable=False, unique=True, annotations=[measure, Marker()])
    updated = column.with_annotations(measure={'label': 'Replacement'})
    assert updated.describe() == {
        **column.describe(),
        'annotations': {'measure': {'label': 'Replacement', 'inputs': []}, 'marker': {}},
    }
    data = Dataset(
        pd.DataFrame({'s': pd.Series(['s'], dtype='string')}),
        columns={'s': column},
        annotations={'measure': measure, 'choice': 's'},
    )
    result = data.with_annotations(measure={'label': 'Replacement'}, choice=None)
    assert result.df is data.df
    assert result.columns == data.columns
    assert result.annotations['measure'] == updated.annotation(Measure) == Measure(label='Replacement')
    assert result.annotations['choice'] is None
    assert data.annotations['measure'] == column.annotation(Measure) == measure


def test_inheritance_composition_strengthening_and_hook_order():
    calls = []
    register_annotation_rules('synthetic', replace(RULES, dataset_annotations={'a': int, 'b': int}))

    class Base(Dataset):
        schema = Schema(columns={'id': Column(str), 'absent': Column(float)}, annotations={'a': 1})

        def validate_description(self):
            calls.append('base description')

        def validate_semantics(self):
            calls.append('base semantics')

    class Mixin:
        def validate_semantics(self):
            pytest.fail('Non-dataset mixin hooks must not run')

    class Child(Mixin, Base):
        schema = Schema(
            columns={'id': Column(str, required=True, nullable=False)}, primary_key='id', annotations={'a': 2, 'b': 3}
        )

        def validate_description(self):
            calls.append('child description')

        def validate_semantics(self):
            calls.append('child semantics')

    assert get_dataset_ancestors(Child) == (Dataset, Base, Child)
    data = Child(pd.DataFrame({'id': pd.Series(['a'], dtype='string')}))
    assert tuple(data.columns) == ('id',)
    assert data.annotations == {'a': 2, 'b': 3}
    assert calls == ['base description', 'child description']
    calls.clear()
    data.validate()
    assert calls == ['base description', 'child description', 'base semantics', 'child semantics']


@pytest.mark.parametrize('override', [Column(int), Column(str), Column(str, required=True, nullable=False)])
def test_inherited_descriptors_cannot_weaken_or_change(override):
    class Strict(Dataset):
        schema = Schema(columns={'id': Column(str, required=True, nullable=False, unique=True)}, primary_key='id')

    with pytest.raises(DatasetValidationError):

        class Invalid(Strict):
            schema = Schema(columns={'id': override})

    with pytest.raises(DatasetValidationError):
        Strict(pd.DataFrame({'id': pd.Series(['a'], dtype='string')}), columns={'id': override})


def test_primary_key_contract_and_single_dataset_parent():
    class Fixed(Dataset):
        schema = Schema(columns={'id': Column(str)}, primary_key='id')

    for key in (None, 'other'):
        with pytest.raises(DatasetValidationError):

            class InvalidKey(Fixed):
                schema = Schema(primary_key=key)

        with pytest.raises(DatasetValidationError):
            Fixed(pd.DataFrame({'id': pd.Series(['a'], dtype='string')}), primary_key=key)
    with pytest.raises(DatasetValidationError):

        class Multiple(Fixed, Dataset):
            pass

    with pytest.raises(DatasetValidationError):

        class MissingKey(Dataset):
            schema = Schema(primary_key='missing')

    with pytest.raises(DatasetValidationError):
        Dataset(pd.DataFrame({'x': [[]]}), columns={'x': Column(list[int])}, primary_key='x')
    for values in ([None], ['a', 'a']):
        data = Fixed(pd.DataFrame({'id': pd.Series(values, dtype='string')}))
        with pytest.raises(DatasetValidationError):
            data.validate()


def test_with_df_preserves_effective_descriptions_and_frame_identity():
    class Example(Dataset):
        schema = Schema(columns={'id': Column(str, required=True), 'optional': Column(str)})

    original = Example(
        pd.DataFrame({'id': pd.Series(['a'], dtype='string'), 'score': pd.Series([1], dtype='Int64')}),
        columns={'score': Column(int, required=True, nullable=False, annotations={'metadata': {'custom': 'score'}})},
        primary_key='id',
        annotations={'metadata': {'selected': 'id'}},
    )
    frame = original.df.copy()
    frame['new'] = pd.Series([True], dtype='boolean')
    changed = original.with_df(frame)
    assert type(changed) is Example and changed.df is frame
    assert changed.columns['score'] == original.columns['score']
    assert 'optional' not in changed.columns
    assert not changed.columns['new'].required and changed.columns['new'].nullable
    assert changed.primary_key == 'id' and changed.annotations == original.annotations
    replaced = changed.with_df(frame, column_updates={'score': Column(int)})
    assert not replaced.columns['score'].annotations
    assert 'score' not in changed.with_df(frame.drop(columns='score')).columns
    with pytest.raises(DatasetValidationError, match='optional'):
        changed.with_df(frame, column_updates={'optional': Column(str)})
    with pytest.raises(DatasetValidationError, match='id'):
        changed.with_df(frame.drop(columns='id'))


@pytest.mark.parametrize(
    'dtype',
    [
        str,
        int,
        float,
        bool,
        datetime,
        int | float,
        list[float | None],
        dict[int, list[int]],
        list[dict[str, float]],
        dict[datetime, dict[bool, str | None]],
    ],
)
def test_logical_dtype_declarations(dtype):
    assert Column(dtype).dtype == dtype


@pytest.mark.parametrize(
    'dtype',
    [
        'str',
        object,
        Any,
        list,
        dict,
        tuple[int],
        set[int],
        int | None,
        str | int,
        list[int | float],
        dict[list[int], str],
        dict[int | None, str],
    ],
)
def test_unsupported_dtype_declarations(dtype):
    with pytest.raises(DatasetValidationError):
        Column(dtype)


@pytest.mark.parametrize(
    'values,dtype',
    [
        ([True], int),
        ([2**63], int),
        ([1], float),
        ([np.array([1])], list[int]),
        ([(1,)], list[int]),
        ([[None]], list[int]),
        ([{None: 1}], dict[str, int]),
        ([{float('nan'): 1}], dict[float, int]),
        ([{True: 1}], dict[int, int]),
        ([{1: 2}], dict[int, float]),
        ([datetime(2020, 1, 1)], datetime),
    ],
)
def test_invalid_nested_and_scalar_values(values, dtype):
    frame = pd.DataFrame({'x': pd.Series(values, dtype='object')})
    try:
        dataset = Dataset(frame, columns={'x': Column(dtype)})
    except DatasetValidationError:
        return  # Non-string object scalars are rejected by cheap metadata checks.
    with pytest.raises(DatasetValidationError):
        dataset.validate()


def test_no_cell_scanning_at_construction_and_mutation_invalidates_boundary():
    data = Dataset(pd.DataFrame({'s': pd.Series([3], dtype='object')}), columns={'s': Column(str)})
    with pytest.raises(DatasetValidationError):
        data.validate()


def test_mutable_frame_is_rechecked_and_error_samples_are_bounded():
    data = Dataset(pd.DataFrame({'s': pd.Series(['a'] * 20, dtype='object')}), columns={'s': Column(str)})
    data.validate()
    data.df['s'] = pd.Series([object()] * 20, dtype='object')
    with pytest.raises(DatasetValidationError) as caught:
        data.validate()
    assert caught.value.issues[0].rows == tuple(range(10))
    data.df['new'] = pd.Series(range(20), dtype='Int64')
    with pytest.raises(DatasetValidationError, match='Undescribed'):
        data.validate()


@pytest.mark.parametrize(
    'frame',
    [
        pd.DataFrame([[1, 2]], columns=['a', 'a']),
        pd.DataFrame({'': [1]}),
        pd.DataFrame({1: [1]}),
        pd.DataFrame([[1]], columns=pd.MultiIndex.from_tuples([('a', 'b')])),
    ],
)
def test_bad_column_names(frame):
    with pytest.raises(DatasetValidationError):
        Dataset(frame)


def test_inference_metadata_only_and_unique_nullable_values():
    frame = pd.DataFrame(
        {
            's': pd.Series([], dtype='string'),
            'i': pd.Series([], dtype='Int64'),
            'f': pd.Series([], dtype='Float64'),
            'b': pd.Series([], dtype='boolean'),
            'd': pd.Series([], dtype='datetime64[ns, UTC]'),
        }
    )
    data = Dataset(frame)
    assert [column.dtype for column in data.columns.values()] == [str, int, float, bool, datetime]
    data.validate()
    with pytest.raises(DatasetValidationError, match='explicit'):
        Dataset(pd.DataFrame({'s': pd.Series(['looks like strings'], dtype='object')}))
    unique = Dataset(
        pd.DataFrame({'x': pd.Series([None, None, 'a'], dtype='string')}), columns={'x': Column(str, unique=True)}
    )
    unique.validate()
    with pytest.raises(DatasetValidationError):
        Column(list[int], unique=True)


@pytest.mark.parametrize(
    'dtype,values',
    [
        (list[float | None], [[1.5, None], [], None]),
        (dict[int, list[int]], [{2: [1], 1: []}, {}, None]),
        (list[dict[str, float | None]], [[{'z': 1.2, 'a': None}], [], None]),
        (dict[bool, str], [{True: 'yes', False: 'no'}, {}, None]),
        (dict[float, list[str]], [{2.5: ['a'], -1.0: []}, {}, None]),
        (dict[datetime, str], [{datetime(2020, 1, 1, tzinfo=UTC): 'day'}, {}, None]),
    ],
)
def test_recursive_containers_roundtrip(dtype, values):
    frame = pd.DataFrame({'x': pd.Series(values, dtype='object')}, index=pd.Index([8, 9, 10]))
    # Series index alignment is deliberate here; restore actual cells positionally.
    frame['x'] = values
    data = Dataset(frame, columns={'x': Column(dtype)})
    decoded = roundtrip(data)
    assert list(decoded.df.index) == [0, 1, 2]
    assert decoded.df['x'].tolist() == values
    assert decoded.describe() == data.describe()
    if isinstance(values[0], dict):
        assert list(decoded.df.x.iloc[0]) == list(values[0])


def test_canonical_scalar_roundtrip_and_physical_order():
    frame = pd.DataFrame(
        {
            's': pd.Series(['a', None], dtype='object'),
            'i': pd.Series([2**60, None], dtype='Int64'),
            'f': pd.Series([float('inf'), None], dtype='Float32'),
            'b': pd.Series([True, None], dtype='boolean'),
            'd': pd.Series([pd.Timestamp('2020-01-01T00:00:00.000000001Z'), None], dtype='datetime64[ns, UTC]'),
            'ni': pd.Series([2**60, None], dtype='Int64'),
            'nf': pd.Series([1.1, None], dtype='Float64'),
        }
    )
    columns = {'s': Column(str), 'ni': Column(int | float), 'nf': Column(int | float)}
    data = Dataset(frame, columns=columns)
    decoded = roundtrip(data)
    assert list(decoded.df) == list(frame)
    assert [str(dtype) for dtype in decoded.df.dtypes] == [
        'string',
        'Int64',
        'Float64',
        'boolean',
        'datetime64[ns, UTC]',
        'Int64',
        'Float64',
    ]
    assert decoded.df.i.iloc[0] == 2**60 and decoded.df.ni.iloc[0] == 2**60
    assert decoded.df.d.iloc[0].nanosecond == 1
    assert list(decoded.columns) == list(frame)


@pytest.mark.parametrize('values', [[], [None, None], [[], []]])
def test_nested_empty_all_null_and_empty_container_roundtrip(values):
    data = Dataset(
        pd.DataFrame({'x': pd.Series(values, dtype='object')}), columns={'x': Column(list[dict[int, str | None]])}
    )
    result = roundtrip(data)
    assert result.df.x.tolist() == values
    assert result.df.x.dtype == object


def test_write_is_deterministic_and_annotations_affect_payload():
    frame = pd.DataFrame({'x': pd.Series([1], dtype='Int64')})
    data = Dataset(frame, annotations={'metadata': {'z': {'b': 2, 'a': 1}, 'a': [1]}})

    def encoded(dataset):
        buffer = io.BytesIO()
        write_dataset(dataset, buffer)
        return buffer.getvalue()

    assert encoded(data) == encoded(data)
    assert encoded(data) == encoded(Dataset(frame, annotations={'metadata': {'a': [1], 'z': {'a': 1, 'b': 2}}}))
    assert encoded(data) != encoded(data.with_annotations(metadata={'a': [2]}))
    register_annotation_rules('synthetic', RULES)
    typed = data.with_annotations(identifier=uuid4(), measure=Measure(label='Size', inputs=('z', 'a')))
    assert encoded(typed) == encoded(roundtrip(typed))
    assert encoded(typed) != encoded(typed.with_annotations(identifier=uuid4()))


def test_write_dictionary_encodes_repeated_strings_in_larger_row_groups():
    row_count = 65_537
    data = Dataset(pd.DataFrame({'target_id': pd.Series(['node'] * row_count, dtype='string')}))
    buffer = io.BytesIO()
    write_dataset(data, buffer)

    metadata = pq.ParquetFile(buffer).metadata
    assert metadata.num_row_groups == 1
    column = metadata.row_group(0).column(0)
    assert column.compression == 'ZSTD'
    assert 'RLE_DICTIONARY' in column.encodings


def test_codec_runs_one_full_validation_per_boundary_and_preserves_type():
    calls = []

    @register_dataset_type
    class CodecExample(Dataset):
        schema = Schema(columns={'id': Column(str)}, primary_key='id')

        def validate_semantics(self):
            calls.append('full')

    data = CodecExample(pd.DataFrame({'id': pd.Series(['a'], dtype='string')}))
    assert not calls
    decoded = roundtrip(data)
    assert type(decoded) is CodecExample and calls == ['full', 'full']
    data.df.loc[0, 'id'] = None
    with pytest.raises(DatasetValidationError) as caught:
        write_dataset(data, io.BytesIO())
    assert caught.value.operation == 'write' and caught.value.dataset_type == 'CodecExample'


def external_payload(data, fields=None, arrays=None, metadata=None):
    fields = fields or [pa.field('x', pa.int64(), nullable=True)]
    arrays = arrays or [pa.array([1], type=pa.int64())]
    schema = pa.schema(fields, metadata={METADATA_KEY: _description_bytes(data)} if metadata is None else metadata)
    buffer = io.BytesIO()
    pq.write_table(pa.Table.from_arrays(arrays, schema=schema), buffer)
    buffer.seek(0)
    return buffer


def test_restore_rejects_a_missing_generated_annotation():
    register_annotation_rules('synthetic', RULES)

    @register_dataset_type
    class Identified(Dataset):
        def __init__(self, df, *, annotations=None, **kwargs):
            annotations = {} if annotations is None else annotations
            if 'identifier' not in annotations:
                annotations['identifier'] = uuid4()
            super().__init__(df, annotations=annotations, **kwargs)

    data = Identified(pd.DataFrame({'x': [1]}))
    assert roundtrip(data).annotations == data.annotations
    description = data.describe()
    del description['annotations']['identifier']
    with pytest.raises(DatasetValidationError, match=r'read: Identified: Missing persisted.*identifier'):
        read_dataset(external_payload(data, metadata={METADATA_KEY: json.dumps(description).encode()}))


def test_corrupt_annotation_metadata_preserves_read_context():
    register_annotation_rules('synthetic', RULES)
    data = Dataset(pd.DataFrame({'x': [1]}), columns={'x': Column(int, annotations=[Marker()])})
    raw = _description_bytes(data)
    for invalid in (b'"marker":{"unknown":1}', b'"marker":[]', b'"unknown":{}', b'"metadata":{"number":1e400}'):
        payload = external_payload(data, metadata={METADATA_KEY: raw.replace(b'"marker":{}', invalid)})
        with pytest.raises(DatasetValidationError, match=r'read: Dataset: x: annotations\.') as caught:
            read_dataset(payload)
        assert caught.value.issues[0].column == 'x'
    duplicate = raw.replace(b'"marker":{}', b'"marker":{},"marker":{}')
    with pytest.raises(DatasetValidationError, match='Duplicate description key'):
        read_dataset(external_payload(data, metadata={METADATA_KEY: duplicate}))
    registry._rules.clear()
    with pytest.raises(DatasetValidationError, match=r'annotations\.marker.*provider'):
        read_dataset(external_payload(data))


def test_plain_parquet_unknown_types_malformed_json_and_physical_mismatch():
    data = Dataset(pd.DataFrame({'x': pd.Series([1], dtype='Int64')}))
    for metadata in (
        {},
        {METADATA_KEY: b'not json'},
        {METADATA_KEY: _description_bytes(data).replace(b'"Dataset"', b'"MissingProviderType"')},
        {METADATA_KEY: b'{"type":"Dataset","type":"Dataset"}'},
    ):
        with pytest.raises(DatasetValidationError) as caught:
            read_dataset(external_payload(data, metadata=metadata))
        assert caught.value.operation == 'read'
    with pytest.raises(DatasetValidationError, match='schema'):
        read_dataset(external_payload(data, fields=[pa.field('x', pa.float64())], arrays=[pa.array([1.0])]))


def test_external_duplicate_and_nan_map_keys_are_rejected():
    data = Dataset(pd.DataFrame({'x': [{1.0: 'one'}]}), columns={'x': Column(dict[float, str])})
    dtype = arrow_dtype(data.columns['x']._logical)
    for pairs in ([(1.0, 'a'), (1.0, 'b')], [(float('nan'), 'bad')]):
        with pytest.raises(DatasetValidationError):
            read_dataset(external_payload(data, fields=[pa.field('x', dtype)], arrays=[pa.array([pairs], type=dtype)]))


def test_registry_idempotence_name_conflicts_and_discovery_warnings(monkeypatch):
    class Registered(Dataset):
        pass

    assert register_dataset_type(Registered) is Registered
    register_dataset_type(Registered)
    assert get_dataset_type('Registered') is Registered
    catalog = get_dataset_types()
    catalog.clear()
    assert 'Dataset' in get_dataset_types()
    with pytest.raises(DatasetValidationError, match='Duplicate'):
        register_dataset_type(type('Registered', (Dataset,), {}))
    with pytest.raises(DatasetValidationError):
        register_dataset_type(str)

    class Discovered(Dataset):
        pass

    def unavailable():
        raise ImportError('optional dependency missing')

    entries = [
        SimpleNamespace(name='ok', value='module:function', load=lambda: lambda: [Discovered]),
        SimpleNamespace(name='bad', value='bad:function', load=unavailable),
    ]
    monkeypatch.setattr(registry, '_discovered', False)
    monkeypatch.setattr(registry.metadata, 'entry_points', lambda **kwargs: entries)
    with pytest.warns(RuntimeWarning, match='provider bad'):
        assert get_dataset_type('Discovered') is Discovered
    with pytest.raises(DatasetValidationError, match='install'):
        get_dataset_type('Unknown')


def test_read_applies_current_schema_and_provider_semantics():
    @register_dataset_type
    class Evolving(Dataset):
        schema = Schema(columns={'x': Column(int)})

    data = Evolving(pd.DataFrame({'x': pd.Series([1], dtype='Int64')}))
    buffer = io.BytesIO()
    write_dataset(data, buffer)
    original_bytes = buffer.getvalue()
    # New optional absent defaults can be merged without inventing physical data.
    Evolving.schema = Schema(columns={'x': Column(int), 'new': Column(str)}, primary_key=None)
    decoded = read_dataset(io.BytesIO(original_bytes))
    assert 'new' not in decoded.columns
    Evolving.schema = Schema(columns={'x': Column(int, required=True)}, primary_key=None)
    with pytest.raises(DatasetValidationError, match='weaken'):
        read_dataset(io.BytesIO(original_bytes))
    Evolving.schema = Schema(columns={'x': Column(int)}, primary_key=None)

    def current_semantics(self):
        raise DatasetValidationError('Current rule rejects this data', column='x')

    Evolving.validate_semantics = current_semantics
    with pytest.raises(DatasetValidationError, match='Current rule') as caught:
        read_dataset(io.BytesIO(original_bytes))
    assert caught.value.dataset_type == 'Evolving' and caught.value.operation == 'read'


def test_registry_rechecks_schema_after_class_assignment():
    class Parent(Dataset):
        schema = Schema(columns={'id': Column(str, required=True)}, primary_key='id')

    class Child(Parent):
        pass

    Child.schema = Schema(columns={'id': Column(str)}, primary_key='id')
    with pytest.raises(DatasetValidationError):
        register_dataset_type(Child)


def test_nan_vs_empty_container_vs_null_and_nullable_values():
    values = [None, {}, {1: None}, {2: []}, {3: [None]}, {4: [1.0]}]
    dataset = Dataset(
        pd.DataFrame({'x': pd.Series(values, dtype='object')}),
        columns={'x': Column(dict[int, list[float | None] | None])},
    )
    assert roundtrip(dataset).df.x.tolist() == values


@pytest.mark.parametrize('dtype', ['UInt64', 'datetime64[ns]', 'category'])
def test_unsupported_physical_scalar_metadata(dtype):
    values = [1] if dtype == 'UInt64' else ([pd.Timestamp('2020-01-01')] if dtype == 'datetime64[ns]' else ['s'])
    declaration = int if dtype == 'UInt64' else (datetime if dtype == 'datetime64[ns]' else str)
    with pytest.raises(DatasetValidationError):
        Dataset(pd.DataFrame({'x': pd.Series(values, dtype=dtype)}), columns={'x': Column(declaration)})


def test_nested_datetimes_and_integer_range():
    timestamp = pd.Timestamp('2020-01-01T00:00:00.000000001Z')
    dataset = Dataset(pd.DataFrame({'x': [[timestamp, None]]}), columns={'x': Column(list[datetime | None])})
    result = roundtrip(dataset)
    assert result.df.x.iloc[0][0].nanosecond == 1
    for invalid in (2**63, -(2**63) - 1, True):
        bad = Dataset(pd.DataFrame({'x': [[invalid]]}), columns={'x': Column(list[int])})
        with pytest.raises(DatasetValidationError):
            bad.validate()


def test_path_codec_roundtrip_and_full_validation_never_mutates_description(tmp_path):
    register_annotation_rules('synthetic', RULES)
    dataset = Dataset(pd.DataFrame({'x': pd.Series([], dtype='Int64')}), annotations={'measure': Measure(label='Size')})
    original = dataset.describe()
    destination = tmp_path / 'dataset.parquet'
    write_dataset(dataset, destination)
    result = read_dataset(destination)
    assert result.describe() == original == dataset.describe()
    assert str(result.df.x.dtype) == 'Int64'


def test_annotation_cycles_and_non_json_tuples_are_rejected():
    cycle = []
    cycle.append(cycle)
    for value in (cycle, (1, 2)):
        with pytest.raises(DatasetValidationError, match=r'annotations\.metadata\.bad'):
            Column(str, annotations={'metadata': {'bad': value}})
    repeated = [1]
    column = Column(str, annotations={'metadata': {'a': repeated, 'b': repeated}})
    assert column.describe()['annotations'] == {'metadata': {'a': [1], 'b': [1]}}
    copied = Column(str, annotations=column.annotations)
    assert copied == column


def test_codec_cannot_bypass_inherited_validation_by_overriding_validate():
    calls = []

    class Positive(Dataset):
        schema = Schema(columns={'x': Column(float)})

        def validate_semantics(self):
            calls.append('semantics')
            if (self.df.x < 0).any():
                raise DatasetValidationError('Values must be positive', column='x')

    @register_dataset_type
    class Override(Positive):
        def validate(self):
            calls.append('bypassed')

    invalid = Override(pd.DataFrame({'x': pd.Series([-1.0], dtype='Float64')}))
    with pytest.raises(DatasetValidationError, match='positive'):
        write_dataset(invalid, io.BytesIO())
    assert calls == ['semantics']
    calls.clear()
    dtype = pa.float64()
    payload = external_payload(invalid, fields=[pa.field('x', dtype)], arrays=[pa.array([-1.0], type=dtype)])
    with pytest.raises(DatasetValidationError, match='positive'):
        read_dataset(payload)
    assert calls == ['semantics']


def test_nonempty_zero_column_frame_fails_before_writing_payload():
    dataset = Dataset(pd.DataFrame(index=range(3)))
    destination = io.BytesIO()
    with pytest.raises(DatasetValidationError, match='zero-column') as caught:
        write_dataset(dataset, destination)
    assert caught.value.operation == 'write'
    assert caught.value.issues[0].code == 'shape'
    assert destination.getvalue() == b''
    empty = roundtrip(Dataset(pd.DataFrame()))
    assert empty.df.shape == (0, 0)


@pytest.mark.parametrize('level', ['dataset', 'column'])
def test_persisted_null_annotations_are_rejected(level):
    dataset = Dataset(pd.DataFrame({'x': pd.Series([1], dtype='Int64')}))
    description = dataset.describe()
    if level == 'dataset':
        description['annotations'] = None
    else:
        description['columns']['x']['annotations'] = None
    payload = external_payload(dataset, metadata={METADATA_KEY: json.dumps(description).encode()})
    with pytest.raises(DatasetValidationError) as caught:
        read_dataset(payload)
    assert caught.value.operation == 'read'
