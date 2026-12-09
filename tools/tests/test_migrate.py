"""Exporter tests with a fake Toggl source (no network)."""
import os
import sys
from types import SimpleNamespace

import pytest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "tools"), str(ROOT / "backend")]
os.environ["TT_STORE"] = "memory"

import migrate  # noqa: E402
import toggl_source  # noqa: E402
from link_toggl_owner import apply_link, plan_link  # noqa: E402
from app.store import MemoryStore  # noqa: E402
from reconcile import plan_live_window, reconcile_live_window, write_missing_entries  # noqa: E402
from toggl_source import TogglSource  # noqa: E402




def test_toggl_search_follows_row_cursor_without_entry_id(monkeypatch):
    source = TogglSource("fake", "1100001")
    calls = []

    def search(body):
        calls.append(dict(body))
        if len(calls) == 1:
            return SimpleNamespace(headers={"X-Next-Id": "99", "X-Next-Row-Number": "2"}, json=lambda: [{"row_number": 1}])
        return SimpleNamespace(headers={}, json=lambda: [{"row_number": 2}])

    monkeypatch.setattr(source, "search", search)
    assert source.search_all({"page_size": 200}) == [{"row_number": 1}, {"row_number": 2}]
    assert calls == [{"page_size": 200}, {"page_size": 200, "first_row_number": 2}]


@pytest.mark.parametrize("headers", [
    {"X-Next-Id": "99"},
    {"X-Next-Id": "99", "X-Next-Row-Number": "invalid"},
    {"X-Next-Id": "99", "X-Next-Row-Number": "201"},
    {"X-Next-Id": "99", "X-Next-Row-Number": "203"},
])
def test_toggl_search_rejects_unusable_or_repeated_cursor(monkeypatch, headers):
    source = TogglSource("fake", "1100001")
    monkeypatch.setattr(source, "search", lambda _: SimpleNamespace(headers=headers, json=lambda: [{"row_number": 201}]))
    with pytest.raises(ValueError, match="Toggl reports cursor"):
        source.search_all({"first_row_number": 201})


class FakeToggl:
    workspace_id = "1100001"
    remaining = 200
    requests_made = 0

    def __init__(self, rows_by_user):
        self.rows_by_user = rows_by_user
        self.calls = []

    def search_all(self, body):
        self.calls.append(body)
        return self.rows_by_user.get(body["user_ids"][0], [])


def row(uid, te_id, start, seconds, pid=11, desc="Work"):
    return {"user_id": uid, "username": f"User {uid}", "project_id": pid, "task_id": None, "billable": True,
            "description": desc, "tag_ids": [], "time_entries": [{"id": te_id, "seconds": seconds, "start": start,
                                                                   "stop": None, "at": "2026-09-30T10:00:00+00:00"}]}


def test_pull_unit_per_user_and_reconciles(tmp_path, monkeypatch):
    monkeypatch.setattr(migrate, "STATE_FILE", tmp_path / "s.json")
    monkeypatch.setattr(migrate, "STATE_DIR", tmp_path)
    store = MemoryStore()
    t = FakeToggl({1: [row(1, 100, "2026-09-02T09:00:00+02:00", 3600), row(1, 101, "2026-09-03T09:00:00+02:00", 1800)],
                   2: [row(2, 200, "2026-09-02T09:00:00+05:30", 7200, pid=None)]})
    state = {"metadata_done": True, "years": {}, "units": {"2026-09": {"done": False}},
             "months": {"2026-09": {"start": "2026-09-01", "end": "2026-09-30",
                                    "summary": {"1": {"11": 5400}, "2": {"None": 7201}}}}}
    n = migrate.pull_unit(t, store, state, "2026-09")
    assert n == 3 and {c["user_ids"][0] for c in t.calls} == {1, 2}
    te = store.get("time_entries", 100)
    assert te["start_ts"] == 1788332400 and te["duration"] == 3600 and te["source"] == "toggl-import"
    assert te["stop_ts"] - te["start_ts"] == 3600 and not te["running"]
    unit = state["units"]["2026-09"]
    assert unit["done"] and unit["mismatched_users"] == {"2": [7200, 7201]}
    assert store.get("users", 2)["former_member"] is True  # user unknown to metadata is kept as former member


def test_pull_unit_is_idempotent(tmp_path, monkeypatch):
    monkeypatch.setattr(migrate, "STATE_FILE", tmp_path / "s.json")
    store = MemoryStore()
    t = FakeToggl({1: [row(1, 100, "2026-09-02T09:00:00+02:00", 3600)]})
    state = {"metadata_done": True, "years": {}, "units": {}, "months": {"2026-09": {"start": "2026-09-01",
             "end": "2026-09-30", "summary": {"1": {"11": 3600}}}}}
    migrate.pull_unit(t, store, state, "2026-09")
    migrate.pull_unit(t, store, state, "2026-09")
    assert len(store.list("time_entries")) == 1


class FakeSync(FakeToggl):
    def __init__(self, rows_by_user, metadata=None):
        super().__init__(rows_by_user)
        self.metadata = metadata if metadata is not None else {
            "/workspaces/1100001/projects/11": {"id": 11, "workspace_id": 1100001, "name": "Imported project"}}
        self.metadata_calls = []

    def get(self, path):
        self.metadata_calls.append(path)
        value = self.metadata[path]
        if isinstance(value, Exception):
            raise value
        class R:
            def json(self_inner):
                return value
        return R()

    def summary(self, body):
        class R:
            def json(self_inner):
                return {"groups": [{"id": 1, "sub_groups": []}]}
        return R()


def test_live_reconciliation_compares_imports_and_keeps_native_entries_separate():
    from datetime import date

    store = MemoryStore()
    store.put("users", {"id": 1, "timezone": "Asia/Kolkata"})
    start = "2026-11-02T00:15:00+05:30"  # UTC start is on the preceding date.
    for uid, entry_id in ((1, 1), (1, 2), (2, 3), (1, 4), (1, 5), (1, 7)):
        r = row(uid, entry_id, "2026-10-01T00:15:00+05:30" if entry_id == 7 else start, 60)
        doc = migrate.to_doc(r, r["time_entries"][0], 1100001)
        if entry_id == 4:
            doc["source"] = "timetracker"
            del doc["toggl_tz_offset"]
        if entry_id == 5:
            doc["deleted_ts"] = 1
        store.put("time_entries", doc)
    toggl = FakeSync({1: [row(1, 1, start, 60), row(1, 2, start, 90), row(1, 6, start, 120), row(1, 7, start, 60)]})
    original = store.list("time_entries")
    result = reconcile_live_window(toggl, store, date(2026, 11, 2), date(2026, 11, 2))
    assert result["source_only_entries"] == result["imported_only_entries"] == 1
    assert result["changed_entries"] == 2
    assert result["matching_entries"] == result["native_completed_entries"] == 1
    assert (result["source_seconds"], result["imported_seconds"], result["native_completed_seconds"]) == (330, 240, 60)
    assert result["field_differences"] == {"duration": 1, "start_ts": 1, "stop_ts": 2}
    assert {call["user_ids"][0] for call in toggl.calls} == {1, 2}
    assert store.list("time_entries") == original


def test_live_repair_writes_only_new_completed_entries_with_existing_references():
    from datetime import date

    class EntriesOnlyStore(MemoryStore):
        repairing = False

        def put(self, kind, doc):
            if self.repairing:
                assert kind == "time_entries"
                assert not {"rate", "labor_cost", "default_hourly_rate"} & doc.keys()
            return super().put(kind, doc)

    store = EntriesOnlyStore()
    wid = 1100001
    store.put("users", {"id": 1, "timezone": "Asia/Kolkata"})
    store.put("workspace_users", {"id": 10, "uid": 1, "wid": wid, "rate": 99})
    store.put("projects", {"id": 11, "workspace_id": wid, "rate": 120})
    start = "2026-11-02T00:15:00+05:30"
    source_rows = [row(1, entry_id, start, 60) for entry_id in (101, 102, 103, 104)]
    source_rows.extend([row(1, 105, start, -1), row(1, 106, start, 60, pid=99)])
    for entry_id, source, deleted, other_workspace in ((102, "toggl-import", 1, False),
                                                      (103, "timetracker", None, False),
                                                      (104, "toggl-import", None, True)):
        store.put("time_entries", {"id": entry_id, "workspace_id": wid + int(other_workspace), "user_id": 1,
                                   "start_ts": 1793558700, "duration": 60, "deleted_ts": deleted, "source": source})
    held = store.list("time_entries")
    date_arg = date(2026, 11, 2)
    toggl = FakeSync({1: source_rows})
    report, additions = plan_live_window(toggl, store, date_arg, date_arg)
    assert report["missing_plan"] == {"entries": 1, "seconds": 60, "by_user": {1: 1},
                                      "blocked": {"id_already_exists": 3, "missing_reference": 1,
                                                  "unfinished_entry": 1}}
    assert store.list("time_entries") == held
    store.repairing = True
    assert write_missing_entries(store, additions) == {"inserted": 1, "verified": 1, "skipped_existing": 0}
    assert write_missing_entries(store, additions) == {"inserted": 0, "verified": 0, "skipped_existing": 1}
    assert all(store.get("time_entries", entry["id"]) == entry for entry in held)
    assert store.get("workspace_users", 10)["rate"] == 99
    assert store.get("projects", 11)["rate"] == 120




def test_repeat_member_import_preserves_local_access_and_aliases():
    store = MemoryStore()
    imported = {"id": 8, "email": "member@example.test", "active": False}
    access = {"active", "email"}
    migrate.import_member_metadata(store, "users", [imported], access)
    assert store.get("users", 8) == imported
    restored = {**imported, "active": True, "alt_emails": ["work@example.test"]}
    store.put("users", restored)
    migrate.import_member_metadata(store, "users", [{**imported, "fullname": "Updated"}], access)
    assert store.get("users", 8) == {**restored, "fullname": "Updated"}
