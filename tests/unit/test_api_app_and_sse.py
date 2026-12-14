from __future__ import annotations

import asyncio
import socket
import threading
import time
from importlib.metadata import version
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
from websockets.sync.server import serve

import bulletjournal.api.app as api_app_module
import bulletjournal.api.sse as sse_module
import bulletjournal.observability.timing as timing_module
import bulletjournal.storage.graph_store as graph_store_module
import bulletjournal.storage.state_db as state_db_module
from bulletjournal import __version__
from bulletjournal.config import ServerConfig
from bulletjournal.domain.errors import ProjectValidationError
from bulletjournal.execution.sessions import MarimoSession
from bulletjournal.services.run_service import RunService
from bulletjournal.storage.project_fs import init_project_root, require_project_root
from bulletjournal.storage.state_db import StateDB


class FakeRequest:
    def __init__(self, disconnect_states: list[bool], headers: dict[str, str] | None = None) -> None:
        self._disconnect_states = iter(disconnect_states)
        self.headers = headers or {}

    async def is_disconnected(self) -> bool:
        return next(self._disconnect_states, True)


async def _collect_chunks(response) -> list[str]:
    chunks: list[str] = []
    async for chunk in response.body_iterator:
        chunks.append(chunk.decode('utf-8') if isinstance(chunk, bytes) else chunk)
    return chunks


class FakeProjectService:
    def __init__(self, error: Exception | None = None) -> None:
        self.error = error
        self.opened: list[Path] = []
        self.stop_calls = 0
        self._project = None

    def open_project(self, path: Path) -> None:
        self.opened.append(path)
        if self.error is not None:
            raise self.error
        try:
            resolved = require_project_root(path)
        except ProjectValidationError:
            self._project = SimpleNamespace(
                paths=SimpleNamespace(root=path), metadata=SimpleNamespace(project_id='test-project')
            )
            return
        self._project = SimpleNamespace(
            paths=resolved,
            metadata=SimpleNamespace(project_id='test-project'),
            state_db=StateDB(resolved.state_db_path),
        )

    def require_project(self):
        if self._project is None:
            raise RuntimeError('No project open')
        return self._project

    def graph(self):
        return SimpleNamespace(meta={'graph_version': 1})

    def stop(self) -> None:
        self.stop_calls += 1


class FakeRunService:
    def __init__(self) -> None:
        self.stop_calls = 0
        self.session_manager = SimpleNamespace(get=lambda session_id: None)
        self.synced_node_ids: list[str] = []

    def stop(self) -> None:
        self.stop_calls += 1

    def sync_editor_session_outputs(self, node_id: str) -> None:
        self.synced_node_ids.append(node_id)


class FakePublishedEventService:
    def __init__(self) -> None:
        self.published: list[dict[str, Any]] = []

    def publish(
        self, event_type: str, *, project_id: str, graph_version: int, payload: dict[str, Any]
    ) -> dict[str, Any]:
        event = {
            'id': len(self.published) + 1,
            'event_type': event_type,
            'project_id': project_id,
            'graph_version': graph_version,
            'payload': payload,
        }
        self.published.append(event)
        return event

    def events_after(self, last_event_id: int):
        return {
            'events': [event for event in self.published if event['id'] > last_event_id],
            'reset_required': False,
            'earliest_available_id': 1,
        }

    def latest_event_id(self) -> int:
        return len(self.published)


class FakeContainer:
    def __init__(self, *, project_error: Exception | None = None, event_service=None) -> None:
        self.project_service = FakeProjectService(project_error)
        self.run_service = FakeRunService()
        self.event_service = event_service or SimpleNamespace(
            events_after=lambda last_event_id: {'events': [], 'reset_required': False, 'earliest_available_id': 0}
        )


def _make_app(
    monkeypatch,
    web_root: Path,
    *,
    project_path: Path | None = None,
    server_config: ServerConfig | None = None,
    container=None,
):
    resolved_container = container or FakeContainer()
    monkeypatch.setattr(api_app_module, 'ServiceContainer', lambda: resolved_container)
    monkeypatch.setattr(api_app_module, 'bundled_web_root', lambda: web_root)
    app = api_app_module.create_app(project_path=project_path, server_config=server_config)
    return app, resolved_container


def _server_timing_metrics(value: str) -> dict[str, float]:
    return {name: float(duration) for item in value.split(', ') for name, duration in [item.split(';dur=', maxsplit=1)]}


def test_app_reports_installed_version() -> None:
    assert api_app_module.create_app().version == __version__ == version('bulletjournal-editor')


def test_create_app_opens_project_on_startup_and_stops_services(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    web_root.mkdir()
    project_root = tmp_path / 'project'
    project_root.mkdir()
    app, container = _make_app(monkeypatch, web_root, project_path=project_root)

    with TestClient(app):
        pass

    assert container.project_service.opened == [project_root]
    assert container.run_service.stop_calls == 1
    assert container.project_service.stop_calls == 1


def test_server_timing_header_includes_all_metrics(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    web_root.mkdir()
    app, _ = _make_app(monkeypatch, web_root)

    with TestClient(app) as client:
        response = client.get('/healthz')

    metrics = _server_timing_metrics(response.headers['server-timing'])

    assert set(metrics) == {'app'}
    assert all(duration >= 0 for duration in metrics.values())


def test_server_timing_collects_state_db_and_graph_store_time(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    web_root.mkdir()
    project_paths = init_project_root(tmp_path / 'project')
    app = api_app_module.create_app(project_path=project_paths.root)
    original_measure = timing_module.measure

    def delayed_measure(name: str):
        @timing_module.contextmanager
        def measure_with_delay():
            with original_measure(name):
                if name in {'db', 'disk'}:
                    time.sleep(0.01)
                yield

        return measure_with_delay()

    monkeypatch.setattr(graph_store_module, 'measure', delayed_measure)
    monkeypatch.setattr(state_db_module, 'measure', delayed_measure)
    monkeypatch.setattr(api_app_module, 'bundled_web_root', lambda: web_root)

    with TestClient(app) as client:
        response = client.get('/api/v1/project/snapshot')

    metrics = _server_timing_metrics(response.headers['server-timing'])

    assert metrics['db'] >= 10
    assert metrics['disk'] >= 10


def test_server_timing_collects_proxy_time(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    web_root.mkdir()

    class FakeProcess:
        def poll(self):
            return None

    session = SimpleNamespace(
        node_id='demo_node',
        host='127.0.0.1',
        port=1234,
        base_url='/api/v1/edit/sessions/demo',
        process=FakeProcess(),
    )
    container = FakeContainer()
    container.run_service.session_manager = SimpleNamespace(
        get=lambda session_id: session if session_id == 'demo' else None
    )

    class FakeResponse:
        def __init__(self) -> None:
            self.content = b'ok'
            self.status_code = 200
            self.headers = {'content-type': 'text/plain'}

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def request(self, *args, **kwargs):
            await asyncio.sleep(0.01)
            return FakeResponse()

    monkeypatch.setattr(api_app_module.httpx, 'AsyncClient', FakeClient)
    app, _ = _make_app(monkeypatch, web_root, container=container)

    with TestClient(app) as client:
        response = client.get('/api/v1/edit/sessions/demo')

    metrics = _server_timing_metrics(response.headers['server-timing'])

    assert metrics['proxy'] >= 10


def test_nested_server_timing_measurements_are_not_double_counted(monkeypatch) -> None:
    collector, token = timing_module.begin_request_timing()
    timestamps = iter([0.0, 3.0])
    monkeypatch.setattr(timing_module.time, 'perf_counter', lambda: next(timestamps))

    try:
        with timing_module.measure('disk'):
            with timing_module.measure('disk'):
                pass
    finally:
        timing_module.end_request_timing(token)

    assert collector.durations['disk'] == 3.0


def test_create_app_fails_startup_when_project_open_fails(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    web_root.mkdir()
    project_root = tmp_path / 'project'
    project_root.mkdir()
    container = FakeContainer(project_error=FileNotFoundError('gone'))
    try:
        _make_app(monkeypatch, web_root, project_path=project_root, container=container)
    except FileNotFoundError:
        pass
    else:
        raise AssertionError('expected app creation to fail')

    assert container.project_service.opened == [project_root]


def test_create_app_serves_assets_files_index_and_503(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    assets_dir = web_root / 'assets'
    assets_dir.mkdir(parents=True)
    (assets_dir / 'app.js').write_text('console.log(1);', encoding='utf-8')
    (web_root / 'guide.html').write_text('guide', encoding='utf-8')
    (web_root / 'index.html').write_text('index', encoding='utf-8')

    app, _ = _make_app(monkeypatch, web_root)

    with TestClient(app) as client:
        asset = client.get('/assets/app.js')
        file_response = client.get('/guide.html')
        fallback = client.get('/missing-route')

    assert asset.status_code == 200
    assert asset.text == 'console.log(1);'
    assert file_response.text == 'guide'
    assert 'index' in fallback.text
    assert '__BULLETJOURNAL_BASE_PATH__' in fallback.text

    empty_root = tmp_path / 'empty-web'
    empty_root.mkdir()
    app, _ = _make_app(monkeypatch, empty_root)
    with TestClient(app) as client:
        unavailable = client.get('/missing-route')

    assert unavailable.status_code == 503
    assert unavailable.json()['detail'].startswith('Frontend assets are not built yet')


def test_create_app_injects_base_tag_before_relative_asset_urls(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    web_root.mkdir()
    (web_root / 'index.html').write_text(
        '<!doctype html><html><head><script type="module" src="./assets/app.js"></script></head><body></body></html>',
        encoding='utf-8',
    )

    app, _ = _make_app(monkeypatch, web_root)

    with TestClient(app) as client:
        response = client.get('/notebooks/example_2/assets')

    assert response.status_code == 200
    assert '<base href="/">' in response.text
    assert response.text.index('<base href="/">') < response.text.index('src="./assets/app.js"')

    with TestClient(app) as client:
        dashboard_response = client.get('/dashboards/example_dashboard')

    assert dashboard_response.status_code == 200
    assert '<base href="/">' in dashboard_response.text


def test_create_app_downloads_execution_logs(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    web_root.mkdir()
    project_root = init_project_root(tmp_path / 'project').root
    app, _ = _make_app(monkeypatch, web_root, project_path=project_root)

    with TestClient(app) as client:
        project_paths = require_project_root(project_root)
        stdout_log = project_paths.execution_logs_dir / 'run-1_node_a.stdout.log'
        stdout_log.write_text('hello stdout\n', encoding='utf-8')
        state_db = StateDB(project_paths.state_db_path)
        state_db.upsert_orchestrator_execution_meta(
            node_id='node_a',
            run_id='run-1',
            status='succeeded',
            started_at='2026-03-26T00:00:00Z',
            stdout_path=str(stdout_log),
        )
        response = client.get('/api/v1/nodes/node_a/execution-logs/stdout/download')

    assert response.status_code == 200
    assert response.headers.get('cache-control') == 'no-store'
    assert response.text == 'hello stdout\n'
    assert 'run-1_node_a.stdout.log' in response.headers['content-disposition']


def test_create_app_returns_execution_log_tail_summary(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    web_root.mkdir()
    project_root = init_project_root(tmp_path / 'project').root
    app, _ = _make_app(monkeypatch, web_root, project_path=project_root)

    with TestClient(app) as client:
        project_paths = require_project_root(project_root)
        stdout_log = project_paths.execution_logs_dir / 'run-1_node_a.stdout.log'
        stdout_log.write_text(''.join(f'line {index}\n' for index in range(1200)), encoding='utf-8')
        state_db = StateDB(project_paths.state_db_path)
        state_db.upsert_orchestrator_execution_meta(
            node_id='node_a',
            run_id='run-1',
            status='running',
            started_at='2026-03-26T00:00:00Z',
            stdout_path=str(stdout_log),
        )
        response = client.get('/api/v1/nodes/node_a/execution-logs/stdout')

    assert response.status_code == 200
    payload = response.json()
    assert payload['stream'] == 'stdout'
    assert payload['truncated'] is True
    assert 'line 1199' in payload['text']
    assert 'line 0' not in payload['text']
    assert payload['size_bytes'] == stdout_log.stat().st_size


def test_create_app_returns_combined_execution_log_summaries(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    web_root.mkdir()
    project_root = init_project_root(tmp_path / 'project').root
    app, _ = _make_app(monkeypatch, web_root, project_path=project_root)

    with TestClient(app) as client:
        project_paths = require_project_root(project_root)
        stdout_log = project_paths.execution_logs_dir / 'run-1_node_a.stdout.log'
        stderr_log = project_paths.execution_logs_dir / 'run-1_node_a.stderr.log'
        stdout_log.write_text('hello stdout\n', encoding='utf-8')
        stderr_log.write_text('hello stderr\n', encoding='utf-8')
        state_db = StateDB(project_paths.state_db_path)
        state_db.upsert_orchestrator_execution_meta(
            node_id='node_a',
            run_id='run-1',
            status='running',
            started_at='2026-03-26T00:00:00Z',
            stdout_path=str(stdout_log),
            stderr_path=str(stderr_log),
        )
        response = client.get('/api/v1/nodes/node_a/execution-logs')

    assert response.status_code == 200
    payload = response.json()
    assert payload['node_id'] == 'node_a'
    assert payload['stdout'] == {'text': 'hello stdout\n', 'truncated': False, 'size_bytes': 13}
    assert payload['stderr'] == {'text': 'hello stderr\n', 'truncated': False, 'size_bytes': 13}


def test_create_app_reports_verbose_execution_log_errors(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    web_root.mkdir()
    project_root = init_project_root(tmp_path / 'project').root
    app, _ = _make_app(monkeypatch, web_root, project_path=project_root)

    with TestClient(app) as client:
        bad_stream = client.get('/api/v1/nodes/node_a/execution-logs/log/download')
        missing_meta = client.get('/api/v1/nodes/node_a/execution-logs/stdout/download')

    assert bad_stream.status_code == 404
    assert bad_stream.json()['detail'] == 'Unknown execution log stream `log`. Expected `stdout` or `stderr`.'
    assert missing_meta.status_code == 404
    assert missing_meta.json()['detail'] == 'No execution metadata found for node `node_a`.'


def test_create_app_reports_missing_execution_log_with_node_and_stream(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    web_root.mkdir()
    project_root = init_project_root(tmp_path / 'project').root
    app, _ = _make_app(monkeypatch, web_root, project_path=project_root)

    with TestClient(app) as client:
        project_paths = require_project_root(project_root)
        state_db = StateDB(project_paths.state_db_path)
        state_db.upsert_orchestrator_execution_meta(
            node_id='node_a',
            run_id='run-1',
            status='succeeded',
            started_at='2026-03-26T00:00:00Z',
        )
        response = client.get('/api/v1/nodes/node_a/execution-logs/stderr/download')

    assert response.status_code == 404
    assert response.json()['detail'] == 'No `stderr` execution log found for node `node_a`.'


def test_create_app_redirects_to_dev_frontend(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    web_root.mkdir()
    app, _ = _make_app(
        monkeypatch,
        web_root,
        server_config=ServerConfig(dev_frontend_url='http://127.0.0.1:5173/app/'),
    )

    with TestClient(app) as client:
        root = client.get('/', follow_redirects=False)
        nested = client.get('/nested/page', follow_redirects=False)

    assert root.headers['location'] == 'http://127.0.0.1:5173/app/'
    assert nested.headers['location'] == 'http://127.0.0.1:5173/app/nested/page'


def test_edit_session_proxy_rewrites_upstream_redirect_location(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    web_root.mkdir()

    class FakeProcess:
        def poll(self):
            return None

    session = SimpleNamespace(
        host='127.0.0.1',
        port=52012,
        base_url='/api/v1/edit/sessions/demo',
        process=FakeProcess(),
    )
    container = FakeContainer()
    container.run_service.session_manager = SimpleNamespace(
        get=lambda session_id: session if session_id == 'demo' else None
    )

    class FakeResponse:
        def __init__(self):
            self.content = b''
            self.status_code = 307
            self.headers = {
                'location': 'http://127.0.0.1:52012/api/v1/edit/sessions/demo/',
            }

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def request(self, *args, **kwargs):
            return FakeResponse()

    monkeypatch.setattr(api_app_module.httpx, 'AsyncClient', FakeClient)
    app, _ = _make_app(monkeypatch, web_root, container=container)

    with TestClient(app) as client:
        response = client.get('/api/v1/edit/sessions/demo', follow_redirects=False)

    assert response.status_code == 307
    assert response.headers['location'] == 'http://testserver/api/v1/edit/sessions/demo/'


def test_edit_session_proxy_accepts_upstream_session_cookie(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    web_root.mkdir()

    class FakeProcess:
        def poll(self):
            return None

    session = SimpleNamespace(
        node_id='demo_node',
        host='127.0.0.1',
        port=52012,
        base_url='/api/v1/edit/sessions/demo',
        process=FakeProcess(),
    )
    container = FakeContainer()
    container.run_service.session_manager = SimpleNamespace(
        get=lambda session_id: session if session_id == 'demo' else None
    )

    class FakeResponse:
        def __init__(self):
            self.content = b'ok'
            self.status_code = 200
            self.headers = {'content-type': 'text/plain'}

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def request(self, *args, **kwargs):
            return FakeResponse()

    monkeypatch.setattr(api_app_module.httpx, 'AsyncClient', FakeClient)
    app, _ = _make_app(monkeypatch, web_root, container=container)

    with TestClient(app) as client:
        client.cookies.set('session_52012', 'cookie-value')
        response = client.get('/api/v1/edit/sessions/demo/assets/useNonce.js')

    assert response.status_code == 200
    assert response.text == 'ok'
    assert container.run_service.synced_node_ids == ['demo_node']


def test_edit_session_proxy_forwards_public_http_origin_headers(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    web_root.mkdir()
    captured_headers: dict[str, str] = {}

    class FakeProcess:
        def poll(self):
            return None

    session = SimpleNamespace(
        host='127.0.0.1',
        port=52012,
        base_url='/api/v1/edit/sessions/demo',
        process=FakeProcess(),
    )
    container = FakeContainer()
    container.run_service.session_manager = SimpleNamespace(
        get=lambda session_id: session if session_id == 'demo' else None
    )

    class FakeResponse:
        def __init__(self):
            self.content = b'ok'
            self.status_code = 200
            self.headers = {'content-type': 'text/plain'}

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def request(self, *args, **kwargs):
            captured_headers.update(cast(dict[str, str], kwargs['headers']))
            return FakeResponse()

    monkeypatch.setattr(api_app_module.httpx, 'AsyncClient', FakeClient)
    app, _ = _make_app(monkeypatch, web_root, container=container)

    with TestClient(app) as client:
        response = client.get(
            '/api/v1/edit/sessions/demo/assets/useNonce.js',
            headers={
                'host': 'internal.controller',
                'x-forwarded-host': 'public.example.com',
                'x-forwarded-proto': 'https',
            },
        )

    assert response.status_code == 200
    assert captured_headers['host'] == 'public.example.com'
    assert captured_headers['x-forwarded-host'] == 'public.example.com'
    assert captured_headers['x-forwarded-proto'] == 'https'


def test_edit_session_proxy_preserves_local_host_port(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    web_root.mkdir()
    captured_headers: dict[str, str] = {}

    class FakeProcess:
        def poll(self):
            return None

    session = SimpleNamespace(
        host='127.0.0.1',
        port=52012,
        base_url='/api/v1/edit/sessions/demo',
        process=FakeProcess(),
    )
    container = FakeContainer()
    container.run_service.session_manager = SimpleNamespace(
        get=lambda session_id: session if session_id == 'demo' else None
    )

    class FakeResponse:
        def __init__(self):
            self.content = b'ok'
            self.status_code = 200
            self.headers = {'content-type': 'text/plain'}

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def request(self, *args, **kwargs):
            captured_headers.update(cast(dict[str, str], kwargs['headers']))
            return FakeResponse()

    monkeypatch.setattr(api_app_module.httpx, 'AsyncClient', FakeClient)
    app, _ = _make_app(monkeypatch, web_root, container=container)

    with TestClient(app, base_url='http://127.0.0.1:8765') as client:
        response = client.get('/api/v1/edit/sessions/demo/assets/useNonce.js')

    assert response.status_code == 200
    assert captured_headers['host'] == '127.0.0.1:8765'
    assert captured_headers['x-forwarded-host'] == '127.0.0.1:8765'
    assert captured_headers['x-forwarded-proto'] == 'http'
    assert captured_headers['x-forwarded-port'] == '8765'


def test_create_app_serves_assets_and_api_under_base_path(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    assets_dir = web_root / 'assets'
    assets_dir.mkdir(parents=True)
    (assets_dir / 'app.js').write_text('console.log(1);', encoding='utf-8')
    (web_root / 'index.html').write_text('index', encoding='utf-8')

    app, _ = _make_app(monkeypatch, web_root, server_config=ServerConfig(base_path='/p/demo'))

    with TestClient(app) as client:
        asset = client.get('/p/demo/assets/app.js')
        health = client.get('/p/demo/healthz')
        root_health = client.get('/healthz')
        fallback = client.get('/p/demo/missing-route')

    assert asset.status_code == 200
    assert health.json() == {'status': 'ok'}
    assert root_health.json() == {'status': 'ok'}
    assert '"/p/demo"' in fallback.text
    assert '<base href="/p/demo/">' in fallback.text


def test_create_app_proxies_editor_websocket(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    web_root.mkdir()
    listener = socket.socket()
    listener.bind(('127.0.0.1', 0))
    port = int(listener.getsockname()[1])
    listener.close()

    def echo(connection) -> None:
        message = connection.recv()
        connection.send(f'echo:{message}')

    server = serve(echo, '127.0.0.1', port)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    time.sleep(0.1)

    class FakeProcess:
        def poll(self):
            return None

    session = SimpleNamespace(
        node_id='demo_node',
        host='127.0.0.1',
        port=port,
        base_url='/api/v1/edit/sessions/demo',
        process=FakeProcess(),
    )
    container = FakeContainer()
    container.run_service.session_manager = SimpleNamespace(
        get=lambda session_id: session if session_id == 'demo' else None
    )

    app, _ = _make_app(monkeypatch, web_root, container=container)

    try:
        with TestClient(app) as client, client.websocket_connect('/api/v1/edit/sessions/demo/ws') as websocket:
            websocket.send_text('hello')
            assert websocket.receive_text() == 'echo:hello'
    finally:
        server.shutdown()
        thread.join(timeout=2)

    assert container.run_service.synced_node_ids == ['demo_node']


def test_create_app_preserves_upstream_websocket_close_reason(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    web_root.mkdir()
    listener = socket.socket()
    listener.bind(('127.0.0.1', 0))
    port = int(listener.getsockname()[1])
    listener.close()

    def close_immediately(connection) -> None:
        connection.close(code=1000, reason='MARIMO_NO_SESSION_ID')

    server = serve(close_immediately, '127.0.0.1', port)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    time.sleep(0.1)

    class FakeProcess:
        def poll(self):
            return None

    session = SimpleNamespace(
        host='127.0.0.1',
        port=port,
        base_url='/api/v1/edit/sessions/demo',
        process=FakeProcess(),
    )
    container = FakeContainer()
    container.run_service.session_manager = SimpleNamespace(
        get=lambda session_id: session if session_id == 'demo' else None
    )

    app, _ = _make_app(monkeypatch, web_root, container=container)

    try:
        with (
            TestClient(app) as client,
            client.websocket_connect('/api/v1/edit/sessions/demo/ws?session_id=s_demo') as websocket,
        ):
            with pytest.raises(WebSocketDisconnect) as excinfo:
                websocket.receive_text()
    finally:
        server.shutdown()
        thread.join(timeout=2)

    assert excinfo.value.code == 1000
    assert excinfo.value.reason == 'MARIMO_NO_SESSION_ID'


def test_create_app_forwards_public_websocket_origin_headers(monkeypatch, tmp_path: Path) -> None:
    web_root = tmp_path / 'web'
    web_root.mkdir()
    captured_headers: list[tuple[str, str]] = []
    listener = socket.socket()
    listener.bind(('127.0.0.1', 0))
    port = int(listener.getsockname()[1])
    listener.close()

    def echo(connection) -> None:
        message = connection.recv()
        connection.send(f'echo:{message}')

    server = serve(echo, '127.0.0.1', port)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    time.sleep(0.1)

    class FakeProcess:
        def poll(self):
            return None

    session = SimpleNamespace(
        host='127.0.0.1',
        port=port,
        base_url='/api/v1/edit/sessions/demo',
        process=FakeProcess(),
    )
    container = FakeContainer()
    container.run_service.session_manager = SimpleNamespace(
        get=lambda session_id: session if session_id == 'demo' else None
    )

    original_ws_connect = api_app_module.ws_connect

    def capturing_ws_connect(*args, **kwargs):
        captured_headers.extend(cast(list[tuple[str, str]], kwargs['additional_headers']))
        return original_ws_connect(*args, **kwargs)

    monkeypatch.setattr(api_app_module, 'ws_connect', capturing_ws_connect)
    app, _ = _make_app(monkeypatch, web_root, container=container)

    try:
        with (
            TestClient(app) as client,
            client.websocket_connect(
                '/api/v1/edit/sessions/demo/ws',
                headers={
                    'host': 'internal.controller',
                    'x-forwarded-host': 'public.example.com',
                    'x-forwarded-proto': 'https',
                },
            ) as websocket,
        ):
            websocket.send_text('hello')
            assert websocket.receive_text() == 'echo:hello'
    finally:
        server.shutdown()
        thread.join(timeout=2)

    forwarded = dict(captured_headers)
    assert forwarded['x-forwarded-host'] == 'public.example.com'
    assert forwarded['x-forwarded-proto'] == 'https'


def test_cors_allowed_origins_include_valid_dev_frontend_only() -> None:
    allowed = api_app_module._cors_allowed_origins(
        ServerConfig(port=9000, dev_frontend_url='https://frontend.example:5173/path')
    )
    invalid = api_app_module._cors_allowed_origins(ServerConfig(port=9000, dev_frontend_url='frontend-example'))

    assert 'http://127.0.0.1:9000' in allowed
    assert 'http://localhost:9000' in allowed
    assert 'https://frontend.example:5173' in allowed
    assert invalid == ['http://127.0.0.1:9000', 'http://localhost:9000']


def test_sse_response_emits_reset_event_from_header_cursor(monkeypatch) -> None:
    calls: list[int] = []

    class FakeEventService:
        def events_after(self, last_event_id: int):
            calls.append(last_event_id)
            return {'events': [], 'reset_required': True, 'earliest_available_id': 12}

    request: Any = FakeRequest([False, True], headers={'last-event-id': '9'})
    response = sse_module.sse_response(
        SimpleNamespace(event_service=FakeEventService()), 'demo', request, last_event_id=1
    )

    chunks = asyncio.run(_collect_chunks(response))

    assert calls == [9]
    assert chunks[0] == 'retry: 1000\n\n'
    assert 'event: stream.reset' in chunks[1]
    assert '"earliest_available_id": 12' in chunks[1]


def test_sse_response_filters_projects_and_emits_keepalive(monkeypatch) -> None:
    calls: list[int] = []
    responses = [
        {
            'reset_required': False,
            'earliest_available_id': 1,
            'events': [
                {'id': 4, 'event_type': 'skip.me', 'project_id': 'other', 'graph_version': 1, 'payload': {}},
                {
                    'id': 5,
                    'event_type': 'graph.updated',
                    'project_id': 'demo',
                    'graph_version': 2,
                    'payload': {'ok': True},
                },
            ],
        },
        {'reset_required': False, 'earliest_available_id': 1, 'events': []},
    ]

    class FakeEventService:
        def events_after(self, last_event_id: int):
            calls.append(last_event_id)
            return responses.pop(0)

    async def fake_sleep(seconds: float) -> None:
        return None

    monkeypatch.setattr(sse_module.asyncio, 'sleep', fake_sleep)
    request: Any = FakeRequest([False, False, True])
    response = sse_module.sse_response(
        SimpleNamespace(event_service=FakeEventService()), 'demo', request, last_event_id=0
    )

    chunks = asyncio.run(_collect_chunks(response))

    assert calls == [0, 5]
    assert chunks[0] == 'retry: 1000\n\n'
    assert 'event: graph.updated' in chunks[1]
    assert '"project_id": "demo"' in chunks[1]
    assert chunks[2] == ': keepalive\n\n'


def test_sse_response_starts_new_connections_from_latest_event_id(monkeypatch) -> None:
    calls: list[int] = []

    class FakeEventService:
        def latest_event_id(self) -> int:
            return 8

        def events_after(self, last_event_id: int):
            calls.append(last_event_id)
            return {'reset_required': False, 'earliest_available_id': 1, 'events': []}

    async def fake_sleep(seconds: float) -> None:
        return None

    monkeypatch.setattr(sse_module.asyncio, 'sleep', fake_sleep)
    request: Any = FakeRequest([False, True])
    response = sse_module.sse_response(SimpleNamespace(event_service=FakeEventService()), 'demo', request)

    chunks = asyncio.run(_collect_chunks(response))

    assert calls == [8]
    assert chunks[0] == 'retry: 1000\n\n'
    assert chunks[1] == ': keepalive\n\n'


def test_sse_response_flushes_pending_session_events_before_polling(monkeypatch) -> None:
    calls: list[str] = []

    class FakeEventService:
        def events_after(self, last_event_id: int):
            calls.append(f'events:{last_event_id}')
            return {
                'reset_required': False,
                'earliest_available_id': 1,
                'events': [
                    {
                        'id': 3,
                        'event_type': 'session.stopped',
                        'project_id': 'demo',
                        'graph_version': 7,
                        'payload': {'session_id': 'session-1', 'node_id': 'node-a', 'status': 'stopped'},
                    }
                ],
            }

    class FakeRunService:
        def publish_pending_session_events(self) -> None:
            calls.append('flush')

    async def fake_sleep(seconds: float) -> None:
        return None

    monkeypatch.setattr(sse_module.asyncio, 'sleep', fake_sleep)
    request: Any = FakeRequest([False, True])
    response = sse_module.sse_response(
        SimpleNamespace(event_service=FakeEventService(), run_service=FakeRunService()),
        'demo',
        request,
        last_event_id=0,
    )

    chunks = asyncio.run(_collect_chunks(response))

    assert calls == ['flush', 'events:0']
    assert chunks[0] == 'retry: 1000\n\n'
    assert 'event: session.stopped' in chunks[1]
    assert '"session_id": "session-1"' in chunks[1]


def test_run_service_publish_pending_session_events_detects_exited_sessions() -> None:
    event_service = FakePublishedEventService()
    project_service = SimpleNamespace(
        execution_lock=threading.RLock(),
        event_service=event_service,
        require_project=lambda: SimpleNamespace(metadata=SimpleNamespace(project_id='demo')),
        graph=lambda: SimpleNamespace(meta={'graph_version': 7}),
    )
    run_service = RunService(project_service)
    session = MarimoSession(
        session_id='session-2',
        node_id='node-b',
        run_id='run-2',
        notebook_path='/tmp/demo.py',
        host='127.0.0.1',
        port=1234,
        base_url='/api/v1/edit/sessions/session-2',
        public_url='http://example.test/api/v1/edit/sessions/session-2',
        process=cast(Any, SimpleNamespace(poll=lambda: 0, terminate=lambda: None)),
    )
    run_service.session_manager._sessions[session.session_id] = session

    run_service.publish_pending_session_events()

    assert event_service.published[-1]['event_type'] == 'session.stopped'
    assert event_service.published[-1]['payload']['session_id'] == 'session-2'
    assert run_service.session_manager.get(session.session_id) is None


def test_run_service_publishes_session_stopped_event_when_session_exits() -> None:
    event_service = FakePublishedEventService()
    project_service = SimpleNamespace(
        execution_lock=threading.RLock(),
        event_service=event_service,
        require_project=lambda: SimpleNamespace(metadata=SimpleNamespace(project_id='demo')),
        graph=lambda: SimpleNamespace(meta={'graph_version': 7}),
    )
    run_service = RunService(project_service)
    session = MarimoSession(
        session_id='session-1',
        node_id='node-a',
        run_id='run-1',
        notebook_path='/tmp/demo.py',
        host='127.0.0.1',
        port=1234,
        base_url='/api/v1/edit/sessions/session-1',
        public_url='http://example.test/api/v1/edit/sessions/session-1',
        process=cast(Any, SimpleNamespace(poll=lambda: None, terminate=lambda: None)),
    )
    run_service.session_manager._sessions[session.session_id] = session

    run_service.stop_session(session.session_id)

    assert event_service.published[-1]['event_type'] == 'session.stopped'
    assert event_service.published[-1]['payload']['session_id'] == 'session-1'
    assert event_service.published[-1]['payload']['node_id'] == 'node-a'


def test_resolve_last_event_id_prefers_header_and_defaults_query() -> None:
    assert sse_module._resolve_last_event_id(' 7 ', 3) == 7
    assert sse_module._resolve_last_event_id(None, 4) == 4
    assert sse_module._resolve_last_event_id(None, None) == 0
