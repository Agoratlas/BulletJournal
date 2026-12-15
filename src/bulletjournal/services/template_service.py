from __future__ import annotations

import json
from collections.abc import Callable
from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

from bulletjournal.domain.models import NotebookInterface, TemplateRef
from bulletjournal.parser.docs_parser import extract_notebook_docs_from_source_text
from bulletjournal.parser.interface_parser import parse_notebook_interface
from bulletjournal.parser.source_hash import normalized_source_hash_text
from bulletjournal.templates.builtin_provider import (
    BUILTIN_PROVIDER,
    EXAMPLES_PROVIDER,
    builtin_notebook_assets,
    builtin_pipeline_assets,
)
from bulletjournal.templates.notebook_source import (
    MarimoAppDefinition,
    inspect_marimo_app_definition,
    rewrite_marimo_app_title,
    rewrite_marimo_app_title_from_definition,
)
from bulletjournal.templates.provider import TemplateAsset
from bulletjournal.templates.registry import discover_template_providers
from bulletjournal.templates.validator import (
    _pipeline_node_interface,
    load_pipeline_template_definition_text,
    validate_pipeline_template_definition,
)


@dataclass(slots=True)
class TemplateSource:
    ref: str
    provider: str
    name: str
    title: str
    documentation: str | None
    source_text: str
    source_hash: str
    origin_revision: str


@dataclass(slots=True)
class PipelineTemplateSource:
    ref: str
    provider: str
    name: str
    title: str
    documentation: str | None
    source_text: str
    source_hash: str
    definition: dict[str, Any]
    origin_revision: str


@dataclass(slots=True)
class _NotebookTemplateMetadata:
    source_text: str
    source_hash: str
    documentation: str | None
    app_definition: MarimoAppDefinition
    interface: NotebookInterface


class TemplateService:
    def __init__(self) -> None:
        self._providers = discover_template_providers()
        self._external_provider_active = any(
            str(getattr(provider, 'provider_name', '') or '').strip() not in {'', EXAMPLES_PROVIDER}
            for provider in self._providers
        )
        self._assets_by_ref = self._discover_assets()
        self._asset_aliases = self._discover_aliases(self._assets_by_ref)
        self._notebook_metadata = self._load_notebook_metadata()
        self._validate_pipeline_assets()
        self._templates = self._build_template_list()

    def provider_mcp_instructions(self) -> list[str]:
        sections = []
        for provider in self._providers:
            text = getattr(provider, 'mcp_instructions', None)
            if isinstance(text, str) and text.strip():
                sections.append(text.strip())
        return sections

    def list_templates(self) -> list[dict[str, Any]]:
        return deepcopy(self._templates)

    def list_template_catalog(
        self,
        *,
        kind: str | None = None,
        provider: str | None = None,
        query: str | None = None,
        include_hidden: bool = False,
        cursor: str | None = None,
        limit: int = 50,
    ) -> dict[str, Any]:
        if kind is not None and kind not in {'notebook', 'pipeline'}:
            raise ValueError('kind must be `notebook` or `pipeline`.')
        if limit < 1 or limit > 100:
            raise ValueError('limit must be between 1 and 100.')
        catalog = []
        normalized_query = query.strip().lower() if isinstance(query, str) and query.strip() else None
        for item in self._templates:
            if kind is not None and item['kind'] != kind:
                continue
            if provider is not None and item['provider'] != provider:
                continue
            if not include_hidden and item['hidden']:
                continue
            if (
                normalized_query is not None
                and normalized_query
                not in ' '.join(
                    str(item.get(field) or '') for field in ('name', 'ref', 'title', 'documentation')
                ).lower()
            ):
                continue
            catalog.append(
                {
                    key: item[key]
                    for key in (
                        'provider',
                        'origin_revision',
                        'kind',
                        'name',
                        'ref',
                        'title',
                        'documentation',
                        'hidden',
                        'source_hash',
                        'input_count',
                        'output_count',
                    )
                    if key in item
                }
            )
        start = int(cursor) if cursor is not None else 0
        if start < 0 or start > len(catalog):
            raise ValueError('cursor is invalid.')
        items = catalog[start : start + limit]
        next_cursor = str(start + limit) if start + limit < len(catalog) else None
        return {'items': items, 'next_cursor': next_cursor}

    def get_template(
        self,
        ref: str,
        *,
        include_source: bool = False,
        include_interface: bool = False,
        include_definition: bool = False,
    ) -> dict[str, Any]:
        asset = self._assets_by_ref.get(self._asset_aliases.get(ref, ref))
        if asset is None or self._is_asset_inactive(asset):
            raise FileNotFoundError(f'Unknown template `{ref}`.')
        item = next(template for template in self._templates if template['ref'] == asset.ref)
        result = {
            key: item[key]
            for key in (
                'provider',
                'origin_revision',
                'kind',
                'name',
                'ref',
                'title',
                'documentation',
                'hidden',
                'source_hash',
                'input_count',
                'output_count',
            )
            if key in item
        }
        if include_source:
            result['source_text'] = item['source_text']
        if include_interface:
            if asset.kind != 'notebook':
                raise ValueError(
                    '`include_interface` is only available for notebook templates; '
                    'pipeline templates support `include_definition` instead.'
                )
            result['interface'] = self.resolve_template_interface(asset.ref)
        if include_definition:
            if asset.kind != 'pipeline':
                raise ValueError(
                    '`include_definition` is only available for pipeline templates; '
                    'notebook templates support `include_interface` instead.'
                )
            result['definition'] = deepcopy(item['definition'])
        return result

    def _build_template_list(self) -> list[dict[str, Any]]:
        pipelines = self._list_pipeline_templates()
        referenced_notebooks = {
            node['template_ref']
            for pipeline in pipelines
            for node in pipeline['definition']['nodes']
            if node['kind'] == 'notebook'
        }
        templates = [*self._list_notebook_templates(referenced_notebooks), *pipelines]
        return sorted(templates, key=lambda item: (str(item['provider']), str(item['kind']), str(item['name'])))

    def resolve_template_source(self, ref: str, *, allow_inactive: bool = True) -> TemplateSource:
        asset = self._require_asset(ref, kind='notebook', allow_inactive=allow_inactive)
        metadata = self._notebook_metadata[asset.ref]
        return TemplateSource(
            ref=asset.ref,
            provider=asset.provider,
            name=asset.name,
            documentation=metadata.documentation,
            source_text=metadata.source_text,
            source_hash=metadata.source_hash,
            origin_revision=asset.origin_revision,
            title=self._notebook_title(asset, metadata),
        )

    def resolve_pipeline_template(self, ref: str, *, allow_inactive: bool = True) -> PipelineTemplateSource:
        asset = self._require_asset(ref, kind='pipeline', allow_inactive=allow_inactive)
        source_text = asset.read_text()
        try:
            definition = load_pipeline_template_definition_text(source_text)
        except (json.JSONDecodeError, ValueError) as exc:
            raise ValueError(f'Invalid pipeline template `{ref}`: {exc}.') from exc
        title = asset.title or str(definition.get('title') or Path(asset.name).stem.replace('_', ' ').title())
        documentation = asset.documentation if asset.documentation is not None else definition.get('documentation')
        return PipelineTemplateSource(
            ref=asset.ref,
            provider=asset.provider,
            name=asset.name,
            title=title,
            documentation=str(documentation) if isinstance(documentation, str) and documentation.strip() else None,
            source_text=source_text,
            source_hash=normalized_source_hash_text(source_text),
            definition=definition,
            origin_revision=asset.origin_revision,
        )

    def resolve_template_interface(self, ref: str) -> dict[str, Any]:
        asset = self._require_asset(ref, kind='notebook')
        return self._notebook_metadata[asset.ref].interface.to_dict()

    def pipeline_node_interfaces(self, definition: dict[str, Any]) -> dict[str, dict[str, Any]]:
        notebook_paths_by_ref = {asset.ref: asset for asset in self._assets_by_ref.values() if asset.kind == 'notebook'}
        nodes = definition.get('nodes')
        if not isinstance(nodes, list):
            raise ValueError('Pipeline template must define a `nodes` list.')
        interfaces: dict[str, dict[str, Any]] = {}
        for raw_node in nodes:
            if not isinstance(raw_node, dict):
                continue
            node_id = str(raw_node.get('id') or '').strip()
            if not node_id:
                continue
            interfaces[node_id] = _pipeline_node_interface(raw_node, notebook_paths_by_ref=notebook_paths_by_ref)
        return interfaces

    def _validate_pipeline_assets(self) -> None:
        notebook_assets: dict[str, TemplateAsset] = {}
        for asset in self._assets_by_ref.values():
            if asset.kind != 'notebook':
                continue
            notebook_assets[asset.ref] = asset
            notebook_assets[asset.file_name] = asset
            notebook_assets[asset.name] = asset
            for alias in asset.aliases:
                notebook_assets[alias] = asset
        for asset in self._assets_by_ref.values():
            if asset.kind != 'pipeline':
                continue
            try:
                definition = load_pipeline_template_definition_text(asset.read_text())
            except Exception as exc:
                raise ValueError(f'Invalid pipeline template `{asset.ref}`: {exc}') from exc
            issues = validate_pipeline_template_definition(
                definition,
                notebook_paths_by_ref=notebook_assets,
                node_id=asset.ref,
            )
            errors = [issue for issue in issues if issue.get('severity') == 'error']
            if errors:
                summary = '; '.join(str(issue.get('message') or '').strip() for issue in errors[:3])
                raise ValueError(f'Invalid pipeline template `{asset.ref}`: {summary}')

    @staticmethod
    def render_notebook_template_source(source_text: str, *, node_id: str) -> str:
        return rewrite_marimo_app_title(source_text, node_id=node_id)

    def render_resolved_notebook_template_source(self, ref: str, *, node_id: str) -> str:
        asset = self._require_asset(ref, kind='notebook')
        metadata = self._notebook_metadata[asset.ref]
        return rewrite_marimo_app_title_from_definition(
            metadata.source_text,
            definition=metadata.app_definition,
            node_id=node_id,
        )

    def render_template_source(self, template: TemplateSource, *, node_id: str) -> str:
        template_ref = getattr(template, 'ref', None)
        metadata = self._notebook_metadata.get(template_ref) if isinstance(template_ref, str) else None
        if metadata is None or metadata.source_text != template.source_text:
            return self.render_notebook_template_source(template.source_text, node_id=node_id)
        return rewrite_marimo_app_title_from_definition(
            metadata.source_text,
            definition=metadata.app_definition,
            node_id=node_id,
        )

    def template_ref(self, ref: str) -> TemplateRef:
        asset = self._require_asset(ref, kind='notebook', allow_inactive=False)
        return TemplateRef(
            kind='notebook',
            provider=asset.provider,
            name=asset.name,
            ref=asset.ref,
            origin_revision=asset.origin_revision,
        )

    def _list_notebook_templates(self, referenced_notebooks: set[str]) -> list[dict[str, Any]]:
        templates = []
        for asset in sorted(self._assets_by_ref.values(), key=lambda item: item.ref):
            if asset.kind != 'notebook':
                continue
            if asset.provider == BUILTIN_PROVIDER and asset.ref not in referenced_notebooks:
                continue
            if self._external_provider_active and asset.provider == EXAMPLES_PROVIDER:
                continue
            metadata = self._notebook_metadata[asset.ref]
            templates.append(
                {
                    'provider': asset.provider,
                    'kind': 'notebook',
                    'name': asset.name,
                    'ref': asset.ref,
                    'origin_revision': asset.origin_revision,
                    'hidden': asset.hidden or asset.provider == BUILTIN_PROVIDER,
                    'title': self._notebook_title(asset, metadata),
                    'documentation': metadata.documentation,
                    'source': asset.provider,
                    'source_text': metadata.source_text,
                    'source_hash': metadata.source_hash,
                    'input_count': len(metadata.interface.inputs),
                    'output_count': len(metadata.interface.outputs),
                }
            )
        return templates

    @staticmethod
    def _notebook_title(asset: TemplateAsset, metadata: _NotebookTemplateMetadata) -> str:
        return (
            asset.title or metadata.app_definition.title or Path(asset.name).stem.lstrip('_').replace('_', ' ').title()
        )

    def _list_pipeline_templates(self) -> list[dict[str, Any]]:
        templates = []
        for asset in sorted(self._assets_by_ref.values(), key=lambda item: item.ref):
            if asset.kind != 'pipeline':
                continue
            if asset.provider == BUILTIN_PROVIDER:
                continue
            if self._external_provider_active and asset.provider == EXAMPLES_PROVIDER:
                continue
            resolved = self.resolve_pipeline_template(asset.ref)
            templates.append(
                {
                    'provider': asset.provider,
                    'kind': 'pipeline',
                    'name': asset.name,
                    'ref': asset.ref,
                    'origin_revision': asset.origin_revision,
                    'hidden': False,
                    'title': resolved.title,
                    'documentation': resolved.documentation,
                    'source': asset.provider,
                    'source_text': resolved.source_text,
                    'source_hash': resolved.source_hash,
                    'definition': resolved.definition,
                }
            )
        return templates

    def _discover_assets(self) -> dict[str, TemplateAsset]:
        assets: dict[str, TemplateAsset] = {
            asset.ref: asset for asset in [*builtin_notebook_assets(), *builtin_pipeline_assets()]
        }
        for provider in self._providers:
            notebook_entries = getattr(provider, 'list_notebook_templates', lambda: [])()
            pipeline_entries = _provider_pipeline_entries(provider)
            for raw_asset in notebook_entries:
                asset = self._coerce_provider_asset(raw_asset, provider=provider, kind='notebook')
                assets[asset.ref] = asset
            for raw_asset in pipeline_entries:
                asset = self._coerce_provider_asset(raw_asset, provider=provider, kind='pipeline')
                assets[asset.ref] = asset
        return assets

    def _require_asset(self, ref: str, *, kind: str, allow_inactive: bool = True) -> TemplateAsset:
        canonical_ref = self._asset_aliases.get(ref, ref)
        asset = self._assets_by_ref.get(canonical_ref)
        if asset is None or asset.kind != kind:
            raise FileNotFoundError(f'Unknown template `{ref}`.')
        if not allow_inactive and self._is_asset_inactive(asset):
            raise FileNotFoundError(f'Unknown template `{ref}`.')
        return asset

    def _is_asset_inactive(self, asset: TemplateAsset) -> bool:
        return self._external_provider_active and asset.provider == EXAMPLES_PROVIDER

    @staticmethod
    def _discover_aliases(assets_by_ref: dict[str, TemplateAsset]) -> dict[str, str]:
        aliases: dict[str, str] = {}
        for ref, asset in assets_by_ref.items():
            aliases[ref] = ref
            aliases[f'{asset.provider}/{asset.file_name}'] = ref
            aliases[asset.file_name] = ref
            aliases[asset.name] = ref
            for alias in asset.aliases:
                aliases[alias] = ref
        return aliases

    @staticmethod
    def _notebook_documentation(asset: TemplateAsset, source_text: str) -> str | None:
        if asset.documentation is not None:
            return asset.documentation
        documentation = extract_notebook_docs_from_source_text(source_text)
        if not isinstance(documentation, str) or not documentation.strip():
            return None
        return documentation.strip()

    def _load_notebook_metadata(self) -> dict[str, _NotebookTemplateMetadata]:
        metadata_by_ref: dict[str, _NotebookTemplateMetadata] = {}
        for asset in self._assets_by_ref.values():
            if asset.kind != 'notebook':
                continue
            source_text = asset.read_text()
            definition, error = inspect_marimo_app_definition(source_text)
            if definition is None:
                raise ValueError(f'Invalid notebook template `{asset.ref}`: {error}')
            interface = parse_notebook_interface(asset, node_id=Path(asset.name).stem)
            for issue in interface.issues:
                if issue.code == 'invalid_name' and issue.message.startswith('Invalid artifact name `'):
                    raise ValueError(f'Invalid notebook template `{asset.ref}`: {issue.message}')
            metadata_by_ref[asset.ref] = _NotebookTemplateMetadata(
                source_text=source_text,
                source_hash=normalized_source_hash_text(source_text),
                documentation=self._notebook_documentation(asset, source_text),
                app_definition=definition,
                interface=interface,
            )
        return metadata_by_ref

    @staticmethod
    def _coerce_provider_asset(
        raw_asset: TemplateAsset | dict[str, object], *, provider: object, kind: str
    ) -> TemplateAsset:
        if isinstance(raw_asset, TemplateAsset):
            return raw_asset
        if not isinstance(raw_asset, dict):
            raise TypeError('Template providers must return TemplateAsset instances or dictionaries.')

        provider_name = str(raw_asset.get('provider') or getattr(provider, 'provider_name', '') or '').strip()
        if not provider_name:
            raise ValueError('Template provider asset is missing `provider`.')
        name = str(raw_asset.get('name') or '').strip()
        if not name:
            raise ValueError('Template provider asset is missing `name`.')
        raw_kind = str(raw_asset.get('kind') or '').strip()
        if raw_kind and raw_kind != kind:
            raise ValueError(f'Template provider asset kind mismatch: expected `{kind}`, got `{raw_kind}`.')
        ref = str(raw_asset.get('ref') or f'{provider_name}/{name}').strip()
        file_name = str(
            raw_asset.get('file_name') or raw_asset.get('path') or f'{name}.{"py" if kind == "notebook" else "json"}'
        ).strip()
        origin_revision = str(
            raw_asset.get('origin_revision') or getattr(provider, 'provider_revision', '') or ''
        ).strip()
        title = raw_asset.get('title')
        documentation = raw_asset.get('documentation')
        hidden = bool(raw_asset.get('hidden', False))
        aliases = raw_asset.get('aliases')
        notebook_loader = cast(Callable[[str], str] | None, getattr(provider, 'load_notebook_template', None))
        pipeline_loader = cast(Callable[[str], str] | None, getattr(provider, 'load_pipeline_template', None))

        if kind == 'notebook':
            if notebook_loader is None:
                raise ValueError('Template provider must implement `load_notebook_template(name)`.')

            def source_loader(name=name, notebook_loader=notebook_loader) -> str:
                return str(notebook_loader(name))
        else:
            if pipeline_loader is None:
                raise ValueError('Template provider must implement `load_pipeline_template(name)`.')

            def source_loader(name=name, pipeline_loader=pipeline_loader) -> str:
                return str(pipeline_loader(name))

        return TemplateAsset(
            provider=provider_name,
            kind=kind,
            name=name,
            file_name=file_name,
            ref=ref,
            path=None,
            origin_revision=origin_revision,
            hidden=hidden,
            title=str(title) if isinstance(title, str) and title.strip() else None,
            documentation=str(documentation) if isinstance(documentation, str) and documentation.strip() else None,
            source_loader=source_loader,
            aliases=tuple(str(alias).strip() for alias in aliases) if isinstance(aliases, list | tuple) else (),
        )


def _provider_pipeline_entries(provider: object) -> Any:
    list_pipeline_templates = getattr(provider, 'list_pipeline_templates', None)
    if callable(list_pipeline_templates):
        return list_pipeline_templates()
    pipeline_templates = getattr(provider, 'pipeline_templates', None)
    if callable(pipeline_templates):
        return pipeline_templates()
    return []
