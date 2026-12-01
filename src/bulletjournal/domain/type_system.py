from __future__ import annotations

import ast
import sys
from collections.abc import Mapping
from typing import Any, Literal

CANONICAL_TYPES = {
    'int',
    'float',
    'bool',
    'str',
    'list',
    'dict',
    'pandas.DataFrame',
    'pandas.Series',
    'networkx.Graph',
    'networkx.DiGraph',
    'file',
    'object',
}


def dataset_types() -> dict[str, type]:
    from bulletjournal.datasets import get_dataset_types

    registered = get_dataset_types()
    classes = registered.values() if isinstance(registered, Mapping) else registered
    return {cls.__name__: cls for cls in classes}


def is_tabular(data_type: str | None) -> bool:
    return data_type == 'pandas.DataFrame' or data_type in dataset_types()


def normalize_type_expr(node: ast.AST | None, imports: Mapping[str, str] | None = None) -> tuple[str, bool]:
    if node is None:
        return 'object', True
    names = dataset_types()
    expression = _qualified_name(node)
    if expression is not None:
        root, _, suffix = expression.partition('.')
        resolved = (imports or {}).get(root, root)
        resolved = f'{resolved}.{suffix}' if suffix else resolved
        if expression in names and root not in (imports or {}):
            return expression, False
        module_name, _, export_name = resolved.rpartition('.')
        module = sys.modules.get(module_name)
        # Inspect loaded exports only; never execute notebook imports or module hooks.
        exported_type = vars(module).get(export_name) if module is not None else None
        for name, cls in names.items():
            if resolved == f'{cls.__module__}.{name}' or exported_type is cls:
                return name, False
        if resolved in CANONICAL_TYPES:
            return resolved, False
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        if node.value in CANONICAL_TYPES or node.value in names:
            return node.value, False
    if isinstance(node, ast.Name) and node.id in {'int', 'float', 'bool', 'str', 'list', 'dict', 'object'}:
        return node.id, False
    if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
        root = node.value.id
        attr = node.attr
        if root in {'pd', 'pandas'} and attr in {'DataFrame', 'Series'}:
            return f'pandas.{attr}', False
        if root in {'nx', 'networkx'} and attr in {'Graph', 'DiGraph'}:
            return f'networkx.{attr}', False
    return 'object', True


def _qualified_name(node: ast.AST) -> str | None:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        root = _qualified_name(node.value)
        return f'{root}.{node.attr}' if root else None
    return None


def normalize_runtime_type(data_type: Any) -> str:
    names = dataset_types()
    if isinstance(data_type, str):
        return data_type if data_type in CANONICAL_TYPES or data_type in names else 'object'
    for name, cls in names.items():
        if data_type is cls:
            return name
    module = getattr(data_type, '__module__', '')
    name = getattr(data_type, '__name__', '')
    if module == 'builtins' and name in CANONICAL_TYPES:
        return name
    if module.startswith('pandas') and name in {'DataFrame', 'Series'}:
        return f'pandas.{name}'
    if module.startswith('networkx') and name in {'Graph', 'DiGraph'}:
        return f'networkx.{name}'
    return 'object'


def type_compatibility(source_type: str, target_type: str) -> Literal['guaranteed', 'conditional', 'incompatible']:
    from bulletjournal.datasets import get_dataset_ancestors

    if source_type == target_type:
        return 'guaranteed'
    names = dataset_types()
    source, target = names.get(source_type), names.get(target_type)
    if source is not None and target is not None:
        if target in get_dataset_ancestors(source):
            return 'guaranteed'
        if source in get_dataset_ancestors(target):
            return 'conditional'
    return 'incompatible'


def types_compatible(source_type: str, target_type: str) -> bool:
    return type_compatibility(source_type, target_type) != 'incompatible'


def type_catalog() -> list[dict[str, Any]]:
    from bulletjournal.datasets import get_dataset_ancestors

    names = dataset_types()
    identifiers = sorted(CANONICAL_TYPES | names.keys())
    return [
        {
            'id': name,
            'ancestors': [
                ancestor
                for ancestor, cls in names.items()
                if name in names and ancestor != name and cls in get_dataset_ancestors(names[name])
            ],
            'tabular': is_tabular(name),
            'compatibility': {target: type_compatibility(name, target) for target in identifiers},
        }
        for name in identifiers
    ]
