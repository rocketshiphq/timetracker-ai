"""Import the signed-in Toggl owner's report definitions without copying share tokens.

Dry-run by default. Existing imports are preserved, so rerunning never overwrites
local edits or creates duplicates. Source Toggl is accessed with GET only.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from app import domain
from app.custom_reports import _config
from app.store import get_store
from toggl_source import from_env

PERIODS = {'thisWeek': 'this_week', 'prevWeek': 'last_week', 'thisMonth': 'this_month',
           'prevMonth': 'last_month', 'thisYear': 'this_year'}
GROUPS = {'project_id': 'projects', 'user_id': 'users', 'client_id': 'clients',
          'task_id': 'tasks', 'tag_id': 'tags', 'weekday': 'weekday'}
FILTERS = {'user_id': 'user_ids', 'project_id': 'project_ids', 'client_id': 'client_ids',
           'task_id': 'task_ids', 'tag_id': 'tag_ids', 'user_group_id': 'group_ids'}


def period(value):
    value = value or {'preset': 'thisWeek'}
    if value.get('preset') in PERIODS:
        return {'period': PERIODS[value['preset']]}
    if value.get('from') and value.get('to'):
        return {'period': 'custom', 'start_date': value['from'][:10], 'end_date': value['to'][:10]}
    raise ValueError(f'Unsupported report period: {value}')


def convert(source, wid, owner):
    if source.get('created_by') != owner:
        raise ValueError('Report owner does not match the selected importing user')
    prefs = source.get('preferences') or {}
    if (prefs.get('rounding') or {}).get('enabled'):
        raise ValueError('Enabled source rounding requires explicit mapping before import')
    parent_period = period(prefs.get('datePeriod'))
    charts = [{'id': 'totals', 'title': 'Total tracked time', 'type': 'total',
               'grouping': 'projects', 'sub_grouping': 'time_entries', 'filters': {}, **parent_period}]
    source_charts = {c['id']: c for c in source['charts']}
    order = [c['chart_id'] for c in (source.get('chart_summary') or {}).get('chart_details', [])] or list(source_charts)
    if set(order) != set(source_charts):
        raise ValueError('Source chart order does not match its definitions')
    for cid in order:
        chart = source_charts[cid]
        query = chart.get('query') or {}
        filters = {}
        has_workspace = False
        for f in query.get('filters') or []:
            key, op, value = f['property'], f['operator'], f.get('value')
            if key == 'workspace_id':
                has_workspace = True
                if op != '=' or int(value) != wid:
                    raise ValueError('Source chart belongs to a different workspace')
            elif key in FILTERS and op in ('=', 'in'):
                filters[FILTERS[key]] = value if isinstance(value, list) else [value]
            else:
                raise ValueError(f'Unsupported source filter: {key} {op}')
        if not has_workspace:
            raise ValueError('Source chart has no workspace filter')
        groups = [GROUPS[g['property']] for g in query.get('groupings') or []]
        typ = chart['type']
        if typ == 'table' and not groups:
            typ = 'entries'
        if typ == 'pivot_table':
            typ = 'pivot'
            groups = list(reversed(groups))  # Toggl's first grouping is the pivot column.
        if typ not in {'entries', 'table', 'pivot', 'bar', 'line', 'donut'} or len(groups) > 2:
            raise ValueError(f'Unsupported source chart: {typ}')
        ordering = query.get('ordinations') or []
        charts.append({'id': str(cid), 'title': chart.get('name') or source['name'], 'description': chart.get('description') or '', 'type': typ,
                       'grouping': groups[0] if groups else 'projects',
                       'sub_grouping': groups[1] if len(groups) > 1 else 'time_entries',
                       'filters': filters, 'order_dir': (ordering[0].get('direction', 'asc').lower() if ordering else 'asc'),
                       'order_by': 'duration' if ordering and ordering[0].get('property') == 'duration' else 'name',
                       **(period(query['period']) if query.get('period') else parent_period)})
    return _config({'name': source['name'], 'description': source.get('description') or '',
                    'charts': charts, 'team_visible': False})


def import_reports(store, sources, wid, owner, *, apply=False):
    user = store.get('users', owner)
    domain.require_admin(store, wid, user)
    if len({source['id'] for source in sources}) != len(sources):
        raise ValueError('Duplicate source report ids')
    configs = [(source, convert(source, wid, owner)) for source in sources]
    existing = {r.get('source_report_id'): r for r in store.list('saved_reports', workspace_id=wid)
                if r.get('source') == 'toggl-report-import' and r.get('user_id') == owner}
    out = []
    for source, config in configs:
        previous = existing.get(source['id'])
        item = {'source_id': source['id'], 'name': config['name'], 'charts': len(config['charts']),
                'status': 'already_imported' if previous else ('created' if apply else 'ready')}
        if previous:
            item['id'] = previous['id']
        elif apply:
            saved = domain.simple_create(store, 'saved_reports', wid, user, {
                **config, 'kind': 'custom', 'workspace_id': wid, 'user_id': owner, 'params': {},
                'share_token': None, 'source': 'toggl-report-import', 'source_report_id': source['id'],
                'source_public': bool((source.get('link') or {}).get('external')),
            }, admin_only=False, entity='saved_report')
            item['id'] = saved['id']
        out.append(item)
    return out


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--organization', type=int, required=True)
    parser.add_argument('--workspace', type=int, required=True)
    parser.add_argument('--owner', type=int, required=True)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    source = from_env()
    data = source.request('GET', 'https://api.track.toggl.com/analytics/api/dashboards',
                          params={'organization_id': args.organization}).json()
    print(json.dumps(import_reports(get_store(), data, args.workspace, args.owner, apply=args.apply), indent=2))
