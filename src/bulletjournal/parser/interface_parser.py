from __future__ import annotations

import ast
import json
import warnings
from pathlib import Path
from textwrap import dedent
from typing import TYPE_CHECKING

from bulletjournal.assets.registry import asset_type_ids_by_public_class_name
from bulletjournal.domain.artifact_names import invalid_artifact_name_message, is_valid_artifact_name
from bulletjournal.domain.enums import ArtifactRole, ValidationSeverity
from bulletjournal.domain.models import (
    AssetDeclaration,
    NotebookInterface,
    ParsedNotebookContract,
    Port,
    ValidationIssue,
)
from bulletjournal.domain.type_system import dataset_types, normalize_type_expr
from bulletjournal.parser.docs_parser import extract_notebook_docs_from_module
from bulletjournal.parser.marimo_loader import iter_app_cells
from bulletjournal.parser.source_hash import normalized_source_hash_text
from bulletjournal.parser.validation import build_issue

if TYPE_CHECKING:
    from bulletjournal.templates.provider import TemplateAsset

    NotebookSource = Path | TemplateAsset
else:
    NotebookSource = Path | object


ARTIFACT_CALLS = {'pull', 'pull_file', 'push', 'push_file'}
ASSET_CALLS = {'push'}
ASSET_TYPE_IDS_BY_CLASS_NAME = asset_type_ids_by_public_class_name()


def parse_notebook_interface(path: NotebookSource, node_id: str) -> NotebookInterface:
    return parse_notebook_contract(path, node_id).interface


def parse_notebook_contract(path: NotebookSource, node_id: str) -> ParsedNotebookContract:
    source_text, filename = _notebook_source(path)
    source_hash = normalized_source_hash_text(source_text)
    try:
        module = ast.parse(source_text, filename=filename)
    except SyntaxError as exc:
        issues = [
            build_issue(
                node_id=node_id,
                severity=ValidationSeverity.ERROR,
                code='invalid_syntax',
                message=_syntax_error_message(exc),
                details=_syntax_error_details(exc),
            )
        ]
        return _empty_contract(node_id=node_id, source_hash=source_hash, issues=issues)
    except Exception as exc:
        issues = [
            build_issue(
                node_id=node_id,
                severity=ValidationSeverity.ERROR,
                code='notebook_parse_failed',
                message=f'Failed to parse notebook: {exc}',
                details={'error_type': exc.__class__.__name__},
            )
        ]
        return _empty_contract(node_id=node_id, source_hash=source_hash, issues=issues)

    issues: list[ValidationIssue] = []
    with warnings.catch_warnings(record=True) as discovery_warnings:
        warnings.simplefilter('always', RuntimeWarning)
        dataset_types()
    for warning in discovery_warnings:
        issues.append(
            build_issue(
                node_id=node_id,
                severity=ValidationSeverity.WARNING,
                code='dataset_provider_discovery',
                message=str(warning.message),
            )
        )
    for statement_index, statement in enumerate(module.body):
        unparsable_issue = _unparsable_cell_issue(
            module, statement_index=statement_index, statement=statement, node_id=node_id
        )
        if unparsable_issue is not None:
            issues.append(unparsable_issue)
    if not _has_runtime_import(module):
        issues.append(
            build_issue(
                node_id=node_id,
                severity=ValidationSeverity.ERROR,
                code='missing_runtime_import',
                message=(
                    'Notebook must import runtime helpers via '
                    '`from bulletjournal.runtime import artifacts` '
                    'and/or `from bulletjournal.runtime import assets`.'
                ),
            )
        )

    inputs: list[Port] = []
    outputs: list[Port] = []
    asset_declarations: list[AssetDeclaration] = []
    seen_input_names: set[str] = set()
    seen_output_names: set[str] = set()
    seen_asset_names: set[str] = set()
    exported_names: dict[str, int] = {}
    port_declaration_index = 0
    asset_declaration_index = 0
    imports: dict[str, str] = {}
    for imported in ast.walk(module):
        if isinstance(imported, ast.Import):
            for alias in imported.names:
                imported_root = alias.name.split('.')[0]
                imports[alias.asname or imported_root] = alias.name if alias.asname else imported_root
        elif isinstance(imported, ast.ImportFrom) and imported.module and imported.level == 0:
            for alias in imported.names:
                imports[alias.asname or alias.name] = f'{imported.module}.{alias.name}'
    for cell in iter_app_cells(module):
        for statement in cell.body:
            alias_issue = _runtime_alias_issue(statement, node_id=node_id)
            if alias_issue is not None:
                issues.append(alias_issue)
            if _contains_runtime_call_nested(statement) and not _is_top_level_runtime_statement(statement):
                issues.append(
                    build_issue(
                        node_id=node_id,
                        severity=ValidationSeverity.ERROR,
                        code='nested_runtime_call',
                        message='Artifact and asset declarations must appear at the top level of a cell body.',
                    )
                )
            parsed = _parse_statement(statement, node_id=node_id, imports=imports)
            if parsed is None:
                continue
            ports, declarations, new_issues = parsed
            issues.extend(new_issues)
            for port in ports:
                port.declaration_index = port_declaration_index
                port_declaration_index += 1
                if port.direction == 'input':
                    if port.name in seen_input_names:
                        issues.append(
                            build_issue(
                                node_id=node_id,
                                severity=ValidationSeverity.ERROR,
                                code='duplicate_port',
                                message=f'Duplicate input name `{port.name}`.',
                            )
                        )
                        continue
                    seen_input_names.add(port.name)
                    inputs.append(port)
                else:
                    if port.name in seen_output_names:
                        issues.append(
                            build_issue(
                                node_id=node_id,
                                severity=ValidationSeverity.ERROR,
                                code='duplicate_port',
                                message=f'Duplicate artifact name `{port.name}`.',
                            )
                        )
                        continue
                    seen_output_names.add(port.name)
                    outputs.append(port)
            for declaration in declarations:
                declaration.declaration_index = asset_declaration_index
                asset_declaration_index += 1
                if declaration.name in seen_asset_names:
                    issues.append(
                        build_issue(
                            node_id=node_id,
                            severity=ValidationSeverity.ERROR,
                            code='duplicate_asset',
                            message=f'Duplicate asset name `{declaration.name}`.',
                        )
                    )
                    continue
                seen_asset_names.add(declaration.name)
                asset_declarations.append(declaration)
        _collect_duplicate_export_issues(cell, node_id=node_id, exported_names=exported_names, issues=issues)

    issues = _normalize_issues(issues)
    docs = extract_notebook_docs_from_module(module)
    interface = NotebookInterface(
        node_id=node_id,
        source_hash=source_hash,
        inputs=inputs,
        outputs=outputs,
        docs=docs,
        issues=issues,
    )
    return ParsedNotebookContract(
        source_hash=source_hash,
        docs=docs,
        issues=issues,
        interface=interface,
        asset_declarations=asset_declarations,
    )


def _empty_contract(*, node_id: str, source_hash: str, issues: list[ValidationIssue]) -> ParsedNotebookContract:
    interface = NotebookInterface(node_id=node_id, source_hash=source_hash, issues=issues)
    return ParsedNotebookContract(
        source_hash=source_hash,
        docs=None,
        issues=issues,
        interface=interface,
        asset_declarations=[],
    )


def _normalize_issues(issues: list[ValidationIssue]) -> list[ValidationIssue]:
    ordered = sorted(issues, key=lambda item: (item.severity.value, item.code, item.message, item.issue_id))
    deduplicated: list[ValidationIssue] = []
    seen_issue_ids: set[str] = set()
    for issue in ordered:
        if issue.issue_id in seen_issue_ids:
            continue
        seen_issue_ids.add(issue.issue_id)
        deduplicated.append(issue)
    return deduplicated


def _notebook_source(path: NotebookSource) -> tuple[str, str]:
    if isinstance(path, Path):
        return path.read_text(encoding='utf-8'), str(path)
    filename = str(path.path) if path.path is not None else path.ref
    return path.read_text(), filename


def _syntax_error_message(exc: SyntaxError) -> str:
    message = exc.msg.strip() if isinstance(exc.msg, str) and exc.msg.strip() else 'invalid syntax'
    if exc.lineno is None:
        return f'Syntax error: {message}.'
    snippet = _syntax_error_snippet(exc.text)
    location = f'line {exc.lineno}'
    if exc.offset is not None:
        location += f', column {exc.offset}'
    if snippet is None:
        return f'Syntax error on {location}: {message}.'
    return f'Syntax error on {location}: {message}. Offending code: `{snippet}`.'


def _syntax_error_details(exc: SyntaxError) -> dict[str, object]:
    details: dict[str, object] = {}
    if exc.lineno is not None:
        details['line'] = exc.lineno
    if exc.offset is not None:
        details['column'] = exc.offset
    if isinstance(exc.text, str) and exc.text.strip():
        details['source'] = exc.text.rstrip('\n')
    return details


def _syntax_error_snippet(source: str | None) -> str | None:
    if not isinstance(source, str):
        return None
    snippet = source.strip()
    return snippet or None


def _unparsable_cell_issue(
    module: ast.Module,
    *,
    statement_index: int,
    statement: ast.stmt,
    node_id: str,
) -> ValidationIssue | None:
    if not isinstance(statement, ast.Expr) or not isinstance(statement.value, ast.Call):
        return None
    call = statement.value
    if not isinstance(call.func, ast.Attribute) or not isinstance(call.func.value, ast.Name):
        return None
    if call.func.value.id != 'app' or call.func.attr != '_unparsable_cell' or not call.args:
        return None

    raw_source = call.args[0]
    if not isinstance(raw_source, ast.Constant) or not isinstance(raw_source.value, str):
        return build_issue(
            node_id=node_id,
            severity=ValidationSeverity.ERROR,
            code='invalid_syntax',
            message='Marimo saved a cell that could not be parsed.',
            details={'cell_line': statement.lineno},
        )

    cell_source = dedent(raw_source.value).strip('\n')
    cell_number = _marimo_cell_number(module, statement_index)
    details: dict[str, object] = {'cell_line': statement.lineno, 'source': cell_source}
    if cell_number is not None:
        details['cell_number'] = cell_number
    try:
        ast.parse(cell_source)
    except SyntaxError as exc:
        if exc.lineno is not None:
            details['line_in_cell'] = exc.lineno
        if exc.offset is not None:
            details['column'] = exc.offset
        if isinstance(exc.text, str) and exc.text.strip():
            details['source_line'] = exc.text.rstrip('\n')
        message = exc.msg.strip() if isinstance(exc.msg, str) and exc.msg.strip() else 'invalid syntax'
        location = f'Marimo cell {cell_number}' if cell_number is not None else 'a Marimo cell'
        snippet = _syntax_error_snippet(exc.text)
        snippet_text = f' Offending code: `{snippet}`.' if snippet is not None else ''
        return build_issue(
            node_id=node_id,
            severity=ValidationSeverity.ERROR,
            code='invalid_syntax',
            message=f'Syntax error in {location}: {message}.{snippet_text}',
            details=details,
        )

    return build_issue(
        node_id=node_id,
        severity=ValidationSeverity.ERROR,
        code='invalid_syntax',
        message='Marimo saved a cell that could not be parsed.',
        details=details,
    )


def _marimo_cell_number(module: ast.Module, statement_index: int) -> int | None:
    cell_number = 1
    for index, candidate in enumerate(module.body):
        if _is_marimo_cell_statement(candidate):
            cell_number += 1
        if index == statement_index:
            return cell_number
    return None


def _is_marimo_cell_statement(statement: ast.stmt) -> bool:
    if isinstance(statement, ast.FunctionDef | ast.AsyncFunctionDef):
        return any(_is_app_cell_decorator(decorator) for decorator in statement.decorator_list)
    if isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Call):
        call = statement.value
        if isinstance(call.func, ast.Attribute) and isinstance(call.func.value, ast.Name):
            return call.func.value.id == 'app' and call.func.attr == '_unparsable_cell'
    return False


def _is_app_cell_decorator(decorator: ast.expr) -> bool:
    if isinstance(decorator, ast.Attribute) and isinstance(decorator.value, ast.Name):
        return decorator.value.id == 'app' and decorator.attr == 'cell'
    if (
        isinstance(decorator, ast.Call)
        and isinstance(decorator.func, ast.Attribute)
        and isinstance(decorator.func.value, ast.Name)
    ):
        return decorator.func.value.id == 'app' and decorator.func.attr == 'cell'
    return False


def _collect_duplicate_export_issues(
    cell: ast.FunctionDef | ast.AsyncFunctionDef,
    *,
    node_id: str,
    exported_names: dict[str, int],
    issues: list[ValidationIssue],
) -> None:
    for name in _cell_exported_names(cell):
        first_line = exported_names.get(name)
        if first_line is None:
            exported_names[name] = cell.lineno
            continue
        issues.append(
            build_issue(
                node_id=node_id,
                severity=ValidationSeverity.ERROR,
                code='duplicate_cell_global',
                message=f'Global name `{name}` is defined by multiple Marimo cells.',
                details={'name': name, 'first_cell_line': first_line, 'duplicate_cell_line': cell.lineno},
            )
        )


def _cell_exported_names(cell: ast.FunctionDef | ast.AsyncFunctionDef) -> list[str]:
    exported: list[str] = []
    for statement in cell.body:
        if not isinstance(statement, ast.Return):
            continue
        exported.extend(_return_value_names(statement.value))
    return exported


def _return_value_names(node: ast.AST | None) -> list[str]:
    if isinstance(node, ast.Name):
        return [node.id]
    if isinstance(node, ast.Tuple):
        return [item.id for item in node.elts if isinstance(item, ast.Name)]
    return []


def _has_runtime_import(module: ast.Module) -> bool:
    for node in module.body:
        if _is_runtime_import(node):
            return True
        setup_block = _app_setup_block(node)
        if setup_block is not None:
            for statement in setup_block.body:
                if _is_runtime_import(statement):
                    return True
    return False


def _is_runtime_import(node: ast.stmt) -> bool:
    if isinstance(node, ast.ImportFrom) and node.module == 'bulletjournal.runtime':
        for alias in node.names:
            if alias.name in {'artifacts', 'assets'} and alias.asname is None:
                return True
    return False


def _app_setup_block(node: ast.stmt) -> ast.With | None:
    if not isinstance(node, ast.With) or len(node.items) != 1:
        return None
    context_expr = node.items[0].context_expr
    if isinstance(context_expr, ast.Attribute):
        if isinstance(context_expr.value, ast.Name) and context_expr.value.id == 'app' and context_expr.attr == 'setup':
            return node
        return None
    if isinstance(context_expr, ast.Call) and isinstance(context_expr.func, ast.Attribute):
        if (
            isinstance(context_expr.func.value, ast.Name)
            and context_expr.func.value.id == 'app'
            and context_expr.func.attr == 'setup'
        ):
            return node
    return None


def _contains_runtime_call_nested(node: ast.AST) -> bool:
    for child in ast.walk(node):
        if isinstance(child, ast.Call) and (_is_artifact_call(child) or _is_asset_call(child)):
            return True
        if isinstance(child, ast.With):
            for item in child.items:
                if isinstance(item.context_expr, ast.Call) and (
                    _is_artifact_call(item.context_expr) or _is_asset_call(item.context_expr)
                ):
                    return True
    return False


def _is_top_level_runtime_statement(statement: ast.stmt) -> bool:
    if isinstance(statement, ast.Assign) and isinstance(statement.value, ast.Call):
        return _is_artifact_call(statement.value) or _is_asset_call(statement.value)
    if isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Call):
        return _is_artifact_call(statement.value) or _is_asset_call(statement.value)
    if isinstance(statement, ast.With) and len(statement.items) == 1:
        return isinstance(statement.items[0].context_expr, ast.Call) and (
            _is_artifact_call(statement.items[0].context_expr) or _is_asset_call(statement.items[0].context_expr)
        )
    return False


def _runtime_alias_issue(statement: ast.stmt, *, node_id: str) -> ValidationIssue | None:
    if not isinstance(statement, ast.Assign):
        return None
    if _is_artifact_attribute(statement.value):
        return build_issue(
            node_id=node_id,
            severity=ValidationSeverity.ERROR,
            code='artifact_aliasing',
            message='Aliasing artifact runtime helpers is not supported; call `artifacts.pull/push/...` directly.',
        )
    if _is_asset_attribute(statement.value):
        return build_issue(
            node_id=node_id,
            severity=ValidationSeverity.ERROR,
            code='asset_aliasing',
            message='Aliasing asset runtime helpers is not supported; call `assets.push(...)` directly.',
        )
    return None


def _is_artifact_call(call: ast.Call) -> bool:
    return (
        isinstance(call.func, ast.Attribute)
        and isinstance(call.func.value, ast.Name)
        and call.func.value.id == 'artifacts'
        and call.func.attr in ARTIFACT_CALLS
    )


def _is_artifact_attribute(node: ast.AST) -> bool:
    return (
        isinstance(node, ast.Attribute)
        and isinstance(node.value, ast.Name)
        and node.value.id == 'artifacts'
        and node.attr in ARTIFACT_CALLS
    )


def _is_asset_call(call: ast.Call) -> bool:
    return (
        isinstance(call.func, ast.Attribute)
        and isinstance(call.func.value, ast.Name)
        and call.func.value.id == 'assets'
        and call.func.attr in ASSET_CALLS
    )


def _is_asset_attribute(node: ast.AST) -> bool:
    return (
        isinstance(node, ast.Attribute)
        and isinstance(node.value, ast.Name)
        and node.value.id == 'assets'
        and node.attr in ASSET_CALLS
    )


def _parse_statement(
    statement: ast.stmt,
    *,
    node_id: str,
    imports: dict[str, str] | None = None,
) -> tuple[list[Port], list[AssetDeclaration], list[ValidationIssue]] | None:
    issues: list[ValidationIssue] = []
    if (
        isinstance(statement, ast.Assign)
        and isinstance(statement.value, ast.Call)
        and _is_artifact_call(statement.value)
    ):
        call = statement.value
        call_name = _artifact_call_name(call)
        if call_name == 'pull':
            port, port_issues = _parse_pull(call, node_id=node_id, imports=imports)
            issues.extend(port_issues)
            return ([port] if port else []), [], issues
        if call_name == 'pull_file':
            port, port_issues = _parse_pull_file(call, node_id=node_id)
            issues.extend(port_issues)
            return ([port] if port else []), [], issues
        issues.append(
            build_issue(
                node_id=node_id,
                severity=ValidationSeverity.ERROR,
                code='invalid_assignment_call',
                message=f'`artifacts.{call_name}` cannot be assigned this way.',
            )
        )
        return [], [], issues
    if isinstance(statement, ast.Assign) and isinstance(statement.value, ast.Call) and _is_asset_call(statement.value):
        issues.append(
            build_issue(
                node_id=node_id,
                severity=ValidationSeverity.ERROR,
                code='invalid_asset_assignment_call',
                message='`assets.push(...)` cannot be assigned this way.',
            )
        )
        return [], [], issues
    if isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Call) and _is_artifact_call(statement.value):
        call = statement.value
        call_name = _artifact_call_name(call)
        if call_name == 'push':
            port, port_issues = _parse_push(call, node_id=node_id, imports=imports)
            issues.extend(port_issues)
            return ([port] if port else []), [], issues
        if call_name == 'push_file' and (call.args or any(item.arg == 'source' for item in call.keywords)):
            port, port_issues = _parse_push_file(call, node_id=node_id)
            issues.extend(port_issues)
            return ([port] if port else []), [], issues
        issues.append(
            build_issue(
                node_id=node_id,
                severity=ValidationSeverity.ERROR,
                code='invalid_expression_call',
                message=f'`artifacts.{call_name}` must follow the supported top-level syntax.',
            )
        )
        return [], [], issues
    if isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Call) and _is_asset_call(statement.value):
        declaration, declaration_issues = _parse_asset_push(statement.value, node_id=node_id)
        issues.extend(declaration_issues)
        return [], ([declaration] if declaration else []), issues
    if isinstance(statement, ast.With) and len(statement.items) == 1:
        item = statement.items[0]
        if isinstance(item.context_expr, ast.Call) and _is_artifact_call(item.context_expr):
            call = item.context_expr
            if _artifact_call_name(call) == 'push_file':
                port, port_issues = _parse_push_file(call, node_id=node_id)
                issues.extend(port_issues)
                return ([port] if port else []), [], issues
    return None


def _parse_asset_push(call: ast.Call, *, node_id: str) -> tuple[AssetDeclaration | None, list[ValidationIssue]]:
    kwargs = {item.arg: item.value for item in call.keywords if item.arg is not None}
    name = _literal_string(kwargs.get('name'))
    title = _literal_string(kwargs.get('title'))
    description, description_is_literal = _literal_optional_string(kwargs.get('description'))
    declared_asset_type, asset_type_issue = _parse_asset_type(kwargs.get('asset_type'), node_id=node_id)
    issues: list[ValidationIssue] = []
    if name is None:
        issues.append(_literal_issue(node_id, 'name', 'Asset name must be a literal string.'))
    if title is None:
        issues.append(_literal_issue(node_id, 'title', 'Asset title must be a literal string.'))
    if name is None or title is None:
        if asset_type_issue is not None:
            issues.append(asset_type_issue)
        if 'description' in kwargs and not description_is_literal:
            issues.append(_literal_issue(node_id, 'description', 'Description must be a literal string or `None`.'))
        return None, issues
    if not is_valid_artifact_name(name):
        issues.append(_literal_issue(node_id, 'name', invalid_artifact_name_message(name)))
    if 'description' in kwargs and not description_is_literal:
        issues.append(_literal_issue(node_id, 'description', 'Description must be a literal string or `None`.'))
    if asset_type_issue is not None:
        issues.append(asset_type_issue)
    return (
        AssetDeclaration(
            node_id=node_id,
            name=name,
            title=title,
            description=description,
            declared_asset_type=declared_asset_type,
        ),
        issues,
    )


def _parse_pull(
    call: ast.Call, *, node_id: str, imports: dict[str, str] | None = None
) -> tuple[Port | None, list[ValidationIssue]]:
    issues: list[ValidationIssue] = []
    kwargs = {item.arg: item.value for item in call.keywords if item.arg is not None}
    name = _literal_string(kwargs.get('name'))
    if name is None:
        issues.append(_literal_issue(node_id, 'name', 'Input name must be a literal string.'))
        return None, issues
    if not is_valid_artifact_name(name):
        issues.append(_literal_issue(node_id, 'name', invalid_artifact_name_message(name)))
    data_type, type_warning = normalize_type_expr(kwargs.get('data_type'), imports)
    if type_warning:
        issues.append(_type_warning(node_id, name))
    default_value, has_default, default_issue = _parse_default(kwargs.get('default'), node_id=node_id)
    if default_issue:
        issues.append(default_issue)
    description = _literal_string(kwargs.get('description')) if 'description' in kwargs else None
    if 'description' in kwargs and description is None:
        issues.append(_literal_issue(node_id, 'description', 'Description must be a literal string.'))
    return (
        Port(
            name=name,
            data_type=data_type,
            role=None,
            description=description,
            default=default_value,
            has_default=has_default,
            kind='input',
            direction='input',
        ),
        issues,
    )


def _parse_pull_file(call: ast.Call, *, node_id: str) -> tuple[Port | None, list[ValidationIssue]]:
    kwargs = {item.arg: item.value for item in call.keywords if item.arg is not None}
    name = _literal_string(kwargs.get('name'))
    if name is None:
        return None, [_literal_issue(node_id, 'name', 'File input name must be a literal string.')]
    description = _literal_string(kwargs.get('description')) if 'description' in kwargs else None
    issues: list[ValidationIssue] = []
    if not is_valid_artifact_name(name):
        issues.append(_literal_issue(node_id, 'name', invalid_artifact_name_message(name)))
    if 'description' in kwargs and description is None:
        issues.append(_literal_issue(node_id, 'description', 'Description must be a literal string.'))
    allow_missing_value = _literal_bool(kwargs.get('allow_missing')) if 'allow_missing' in kwargs else False
    if 'allow_missing' in kwargs and allow_missing_value is None:
        issues.append(_literal_issue(node_id, 'allow_missing', 'allow_missing must be a literal boolean.'))
        allow_missing_value = False
    allow_missing = bool(allow_missing_value)
    return (
        Port(
            name=name,
            data_type='file',
            role=None,
            description=description,
            default=None,
            has_default=allow_missing,
            kind='input',
            direction='input',
        ),
        issues,
    )


def _parse_push(
    call: ast.Call, *, node_id: str, imports: dict[str, str] | None = None
) -> tuple[Port | None, list[ValidationIssue]]:
    kwargs = {item.arg: item.value for item in call.keywords if item.arg is not None}
    name = _literal_string(kwargs.get('name'))
    if name is None:
        return None, [_literal_issue(node_id, 'name', 'Output name must be a literal string.')]
    data_type, type_warning = normalize_type_expr(kwargs.get('data_type'), imports)
    issues: list[ValidationIssue] = []
    if not is_valid_artifact_name(name):
        issues.append(_literal_issue(node_id, 'name', invalid_artifact_name_message(name)))
    if type_warning:
        issues.append(_type_warning(node_id, name))
    description = _literal_string(kwargs.get('description')) if 'description' in kwargs else None
    if 'description' in kwargs and description is None:
        issues.append(_literal_issue(node_id, 'description', 'Description must be a literal string.'))
    return Port(
        name=name,
        data_type=data_type,
        role=ArtifactRole.OUTPUT,
        description=description,
        kind='value',
    ), issues


def _parse_push_file(call: ast.Call, *, node_id: str) -> tuple[Port | None, list[ValidationIssue]]:
    kwargs = {item.arg: item.value for item in call.keywords if item.arg is not None}
    name = _literal_string(kwargs.get('name'))
    if name is None:
        return None, [_literal_issue(node_id, 'name', 'File output name must be a literal string.')]
    description = _literal_string(kwargs.get('description')) if 'description' in kwargs else None
    issues: list[ValidationIssue] = []
    if not is_valid_artifact_name(name):
        issues.append(_literal_issue(node_id, 'name', invalid_artifact_name_message(name)))
    if 'description' in kwargs and description is None:
        issues.append(_literal_issue(node_id, 'description', 'Description must be a literal string.'))
    return Port(name=name, data_type='file', role=ArtifactRole.OUTPUT, description=description, kind='file'), issues


def _literal_string(node: ast.AST | None) -> str | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    return None


def _literal_optional_string(node: ast.AST | None) -> tuple[str | None, bool]:
    if node is None:
        return None, True
    if isinstance(node, ast.Constant) and node.value is None:
        return None, True
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value, True
    return None, False


def _literal_bool(node: ast.AST | None) -> bool | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, bool):
        return node.value
    return None


def _parse_default(node: ast.AST | None, *, node_id: str) -> tuple[object | None, bool, ValidationIssue | None]:
    if node is None:
        return None, False, None
    try:
        value = ast.literal_eval(node)
        json.dumps(value)
        return value, True, None
    except (ValueError, SyntaxError):
        return (
            None,
            False,
            build_issue(
                node_id=node_id,
                severity=ValidationSeverity.ERROR,
                code='invalid_default',
                message='Default must be a literal JSON-serializable value.',
            ),
        )
    except TypeError:
        return (
            None,
            False,
            build_issue(
                node_id=node_id,
                severity=ValidationSeverity.ERROR,
                code='invalid_default',
                message='Default must be JSON-serializable.',
            ),
        )


def _literal_issue(node_id: str, field_name: str, message: str) -> ValidationIssue:
    return build_issue(
        node_id=node_id,
        severity=ValidationSeverity.ERROR,
        code=f'invalid_{field_name}',
        message=message,
    )


def _type_warning(node_id: str, artifact_name: str) -> ValidationIssue:
    return build_issue(
        node_id=node_id,
        severity=ValidationSeverity.WARNING,
        code='unknown_type',
        message=f'Artifact `{artifact_name}` type could not be parsed and was normalized to `object`.',
    )


def _artifact_call_name(call: ast.Call) -> str:
    func = call.func
    if isinstance(func, ast.Attribute):
        return func.attr
    raise ValueError('Unsupported artifact call.')


def _parse_asset_type(node: ast.AST | None, *, node_id: str) -> tuple[str | None, ValidationIssue | None]:
    if node is None:
        return None, None
    if not isinstance(node, ast.Attribute) or not isinstance(node.value, ast.Name) or node.value.id != 'assets':
        return None, _literal_issue(
            node_id,
            'asset_type',
            'asset_type must be a direct asset class reference such as `assets.Markdown`.',
        )
    asset_type_id = ASSET_TYPE_IDS_BY_CLASS_NAME.get(node.attr)
    if asset_type_id is None:
        return None, _literal_issue(
            node_id,
            'asset_type',
            f'Unsupported asset type `assets.{node.attr}`.',
        )
    return asset_type_id, None
