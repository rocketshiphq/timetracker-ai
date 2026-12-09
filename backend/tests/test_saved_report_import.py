"""Import definitions without broadening sharing or overwriting local edits."""
import sys
from pathlib import Path
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools'))
from import_saved_reports import convert, import_reports
from app.seed import WID


def source():
    return {'id': 10, 'created_by': 4100001, 'name': 'Past report', 'link': {'external': True, 'token': 'never-copy'},
            'preferences': {'datePeriod': {'from': '2020-02-28', 'to': '2020-03-01'}},
            'charts': [{'id': 20, 'type': 'table', 'name': 'Entries', 'query': {
                'filters': [{'property': 'workspace_id', 'operator': '=', 'value': WID}],
                'ordinations': [{'property': 'start', 'direction': 'desc'}]}}]}


def test_exact_dates_entry_order_and_private_idempotent_import(store, tokens):
    src = source()
    config = convert(src, WID, 4100001)
    assert config['charts'][1]['type'] == 'entries'
    assert config['charts'][1]['start_date'] == '2020-02-28'
    assert config['charts'][1]['end_date'] == '2020-03-01'
    assert config['charts'][1]['order_dir'] == 'desc'
    dry = import_reports(store, [src], WID, 4100001)
    assert dry[0]['status'] == 'ready' and not store.list('saved_reports')
    result = import_reports(store, [src], WID, 4100001, apply=True)
    row = store.get('saved_reports', result[0]['id'])
    assert row['share_token'] is None and not row['team_visible']
    assert 'never-copy' not in str(row)
    store.put('saved_reports', {**row, 'name': 'My edited title'})
    again = import_reports(store, [src], WID, 4100001, apply=True)
    assert again[0]['status'] == 'already_imported'
    assert len(store.list('saved_reports')) == 1
    assert store.get('saved_reports', row['id'])['name'] == 'My edited title'


def test_pivot_axis_filters_and_child_period():
    src = source()
    src['charts'] = [{'id': 20, 'name': 'Pivot', 'type': 'pivot_table', 'query': {
        'period': {'preset': 'prevWeek'}, 'groupings': [{'property': 'user_id'}, {'property': 'project_id'}],
        'filters': [{'property': 'workspace_id', 'operator': '=', 'value': WID},
                    {'property': 'user_id', 'operator': 'in', 'value': [4100001]}]}}]
    chart = convert(src, WID, 4100001)['charts'][1]
    assert (chart['period'], chart['grouping'], chart['sub_grouping']) == ('last_week', 'projects', 'users')
    assert chart['filters']['user_ids'] == [4100001]
    src['charts'][0]['query']['filters'][0]['value'] = WID + 1
    with pytest.raises(ValueError, match='different workspace'):
        convert(src, WID, 4100001)


def test_validate_all_reports_before_any_write(store, tokens):
    bad = {**source(), 'id': 11, 'created_by': 999}
    with pytest.raises(ValueError, match='owner'):
        import_reports(store, [source(), bad], WID, 4100001, apply=True)
    assert not store.list('saved_reports')
    with pytest.raises(ValueError, match='Duplicate'):
        import_reports(store, [source(), source()], WID, 4100001, apply=True)
    missing_scope = source()
    missing_scope['charts'][0]['query']['filters'] = []
    with pytest.raises(ValueError, match='workspace filter'):
        convert(missing_scope, WID, 4100001)
