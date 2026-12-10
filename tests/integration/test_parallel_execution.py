from threading import Event

import pytest
from fastapi.testclient import TestClient

from bulletjournal.api.app import create_app
from bulletjournal.storage.project_fs import init_project_root


def notebook(body):
    return f"""import marimo
app = marimo.App()
with app.setup:
    from bulletjournal.runtime import artifacts

@app.cell
def _():
    {body}
    return
"""


@pytest.fixture
def pipeline(tmp_path, monkeypatch, request):
    limit, fail_scrape = request.param
    if limit is None:
        monkeypatch.delenv('BULLETJOURNAL_MAX_PARALLEL_NOTEBOOKS', raising=False)
    else:
        monkeypatch.setenv('BULLETJOURNAL_MAX_PARALLEL_NOTEBOOKS', str(limit))
    root = init_project_root(tmp_path / 'project').root
    app = create_app(project_path=root)
    services = app.state.container
    runs = services.run_service
    producer = "artifacts.push(42, name='value', data_type=int)"
    sources = {
        'scrape': producer + ("\n    raise ValueError('scrape failed after push')" if fail_scrape else ''),
        'clean': "value = artifacts.pull(name='incoming', data_type=int)\n    artifacts.push(value, name='value', data_type=int)",
        'report': "print('report complete')\n    " + producer,
    }
    services.graph_service.apply_operations(
        int(services.project_service.graph().meta['graph_version']),
        [
            *[
                {'type': 'add_notebook_node', 'node_id': node, 'title': node, 'source_text': notebook(body)}
                for node, body in sources.items()
            ],
            {
                'type': 'add_edge',
                'source_node': 'scrape',
                'source_port': 'value',
                'target_node': 'clean',
                'target_port': 'incoming',
            },
        ],
    )
    gates = {node: Event() for node in sources}
    launches = []
    worker_run = runs.worker_runner.run

    def controlled_worker(manifest, **kwargs):
        launches.append(manifest.node_id)
        assert gates[manifest.node_id].wait(timeout=20), 'test did not release worker'
        return worker_run(manifest, **kwargs)

    monkeypatch.setattr(runs.worker_runner, 'run', controlled_worker)
    with TestClient(app) as client:
        try:
            yield client, runs, gates, launches
        finally:
            for gate in gates.values():
                gate.set()


def submit(client, node, scope='node'):
    response = client.post(f'/api/v1/nodes/{node}/run', json={'mode': 'run_stale', 'scope': scope})
    assert response.status_code == 200, response.text
    return response.json()['run_id']


def outcome(runs, run_id):
    response = runs.wait_for_run(run_id, timeout_seconds=15)
    assert response['completed'], response
    return response['run']['status']


@pytest.mark.parametrize('pipeline', [(None, False)], indirect=True)
def test_edit_skips_queued_consumer_while_scrape_and_later_report_run(pipeline):
    client, runs, gates, launches = pipeline
    scrape = submit(client, 'scrape', 'descendants')
    report = submit(client, 'report')
    snapshot = client.get('/api/v1/project/snapshot').json()
    states = {node['id']: node['orchestrator_state'] for node in snapshot['graph']['nodes']}
    assert states['scrape']['status'] == states['report']['status'] == 'running'
    assert states['clean']['wait_reason'] == 'Waiting for scrape'
    assert client.post('/api/v1/nodes/clean/run', json={'mode': 'edit_run'}).status_code == 409

    edit = client.patch(
        '/api/v1/graph',
        json={
            'graph_version': snapshot['graph']['meta']['graph_version'],
            'operations': [{'type': 'remove_edge', 'edge_id': 'scrape.value__clean.incoming'}],
        },
    )
    assert edit.status_code == 200, edit.text
    assert runs.orchestrator_state()['clean']['status'] == 'skipped'
    gates['report'].set()
    assert outcome(runs, report) == 'succeeded'
    assert runs.orchestrator_state()['scrape']['status'] == 'running'
    gates['scrape'].set()
    assert outcome(runs, scrape) == 'failed'
    assert sorted(launches) == ['report', 'scrape']
    snapshot = client.get('/api/v1/project/snapshot').json()
    report_node = next(node for node in snapshot['graph']['nodes'] if node['id'] == 'report')
    assert 'report complete' in report_node['execution_meta']['stdout']['text']
    assert client.get('/api/v1/artifacts/report/value').json()['state'] == 'ready'


@pytest.mark.parametrize('pipeline', [(1, False)], indirect=True)
def test_shared_producer_survives_request_cancellation_and_queue_is_appendable(pipeline):
    client, runs, gates, launches = pipeline
    scrape = submit(client, 'scrape')
    duplicate = submit(client, 'scrape')
    clean = submit(client, 'clean')
    report = submit(client, 'report')
    assert runs.orchestrator_state()['report']['wait_reason'] == 'Waiting for an execution slot'
    assert not runs.wait_for_run(report, timeout_seconds=0)['completed']
    for run_id in [scrape, duplicate]:
        assert client.post(f'/api/v1/runs/{run_id}/cancel').json()['status'] == 'cancelling'
        assert outcome(runs, run_id) == 'cancelled'
    assert client.post(f'/api/v1/runs/{scrape}/nodes/report/cancel').json()['status'] == 'not_running'
    assert client.post(f'/api/v1/runs/{report}/nodes/report/cancel').json()['status'] == 'cancelling'
    assert outcome(runs, report) == 'cancelled'
    gates['scrape'].set()
    gates['clean'].set()
    assert outcome(runs, clean) == 'succeeded'
    assert launches == ['scrape', 'clean']
    assert client.get('/api/v1/artifacts/clean/value').json()['state'] == 'ready'


@pytest.mark.parametrize('pipeline', [(2, True)], indirect=True)
def test_failed_producer_does_not_release_consumers_or_stop_independent_siblings(pipeline):
    client, runs, gates, launches = pipeline
    run_id = client.post('/api/v1/runs/run-all', json={'mode': 'run_stale'}).json()['run_id']
    assert set(runs.get_run(run_id)['current_nodes']) == {'scrape', 'report'}
    for gate in gates.values():
        gate.set()
    assert outcome(runs, run_id) == 'failed'
    assert sorted(launches) == ['report', 'scrape']
    assert client.get('/api/v1/artifacts/scrape/value').json()['current_version_id'] is not None
    assert client.get('/api/v1/artifacts/report/value').json()['state'] == 'ready'
    assert client.get('/api/v1/artifacts/clean/value').json()['current_version_id'] is None


@pytest.mark.parametrize('pipeline', [(None, False)], indirect=True)
def test_wait_survives_deletion_and_recreation_during_execution(pipeline):
    client, runs, gates, _ = pipeline
    scrape = submit(client, 'scrape')
    report = submit(client, 'report')
    graph_service = client.app.state.container.graph_service
    for operation in [
        {'type': 'delete_node', 'node_id': 'scrape'},
        {
            'type': 'add_notebook_node',
            'node_id': 'scrape',
            'title': 'Replacement',
            'source_text': notebook("artifacts.push(99, name='value', data_type=int)"),
        },
    ]:
        graph_service.apply_operations(graph_service.get_graph()['meta']['graph_version'], [operation])
    gates['scrape'].set()
    assert outcome(runs, scrape) == 'cancelled'
    snapshot = client.get('/api/v1/project/snapshot').json()
    replacement = next(node for node in snapshot['graph']['nodes'] if node['id'] == 'scrape')
    assert replacement['execution_meta'] is None
    assert replacement['orchestrator_state'] is None
    assert not any(
        notice['node_id'] == 'scrape' and notice['code'] == 'run_interrupted_by_graph_edit'
        for notice in snapshot['notices']
    )
    assert client.get('/api/v1/artifacts/scrape/value').json()['current_version_id'] is None
    gates['report'].set()
    assert outcome(runs, report) == 'succeeded'


@pytest.mark.parametrize('pipeline', [(None, False)], indirect=True)
def test_rewiring_one_organizer_lane_does_not_interrupt_the_other(pipeline):
    client, runs, gates, _ = pipeline
    graph = client.app.state.container.graph_service

    def edit(operations):
        graph.apply_operations(graph.get_graph()['meta']['graph_version'], operations)

    edit(
        [
            {'type': 'remove_edge', 'edge_id': 'scrape.value__clean.incoming'},
            {
                'type': 'add_organizer_node',
                'node_id': 'lanes',
                'ui': {'organizer_ports': [{'key': key, 'name': key, 'data_type': 'int'} for key in ['a', 'b']]},
            },
            {
                'type': 'add_edge',
                'source_node': 'report',
                'source_port': 'value',
                'target_node': 'lanes',
                'target_port': 'b',
            },
            {
                'type': 'add_edge',
                'source_node': 'lanes',
                'source_port': 'b',
                'target_node': 'clean',
                'target_port': 'incoming',
            },
        ]
    )
    gates['report'].set()
    assert outcome(runs, submit(client, 'report')) == 'succeeded'
    clean = submit(client, 'clean')
    edit(
        [
            {
                'type': 'add_edge',
                'source_node': 'scrape',
                'source_port': 'value',
                'target_node': 'lanes',
                'target_port': 'a',
            }
        ]
    )
    gates['clean'].set()
    assert outcome(runs, clean) == 'succeeded'
