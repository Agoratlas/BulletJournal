from __future__ import annotations

import ast
import re
import tokenize
from io import StringIO
from pathlib import Path


def opens_in_app_view(path: Path) -> bool:
    source = path.read_text(encoding='utf-8')
    if 'app_view' not in source:
        return False

    from marimo._ast.parse import MarimoFileError, parse_notebook
    from marimo._schemas.serialization import SetupCell

    try:
        notebook = parse_notebook(source, filepath=str(path))
        if notebook is None:
            return False
        setup_code = next((cell.code for cell in notebook.cells if isinstance(cell, SetupCell)), '')
        return any(
            token.type == tokenize.COMMENT
            and not token.line[: token.start[1]].strip()
            and re.fullmatch(r'#\s*bulletjournal\s*:\s*app_view\s*', token.string) is not None
            for token in tokenize.generate_tokens(StringIO(setup_code).readline)
        )
    except (MarimoFileError, SyntaxError, tokenize.TokenError):
        return False


def load_module_ast(path: Path) -> ast.Module:
    source = path.read_text(encoding='utf-8')
    return ast.parse(source, filename=str(path))


def iter_app_cells(module: ast.Module) -> list[ast.FunctionDef | ast.AsyncFunctionDef]:
    return [
        node
        for node in module.body
        if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef) and _has_app_cell_decorator(node)
    ]


def _has_app_cell_decorator(node: ast.FunctionDef | ast.AsyncFunctionDef) -> bool:
    for decorator in node.decorator_list:
        if isinstance(decorator, ast.Attribute) and isinstance(decorator.value, ast.Name):
            if decorator.value.id == 'app' and decorator.attr == 'cell':
                return True
        if (
            isinstance(decorator, ast.Call)
            and isinstance(decorator.func, ast.Attribute)
            and isinstance(decorator.func.value, ast.Name)
        ):
            if decorator.func.value.id == 'app' and decorator.func.attr == 'cell':
                return True
    return False
