import json

import pytest
from requests import RequestException

from app import summary_reader
from app.store import FirestoreStore


def test_run_query_json_survives_chunked_utf8_and_decodes_projection():
    entry = {"id": {"integerValue": "123"}, "description": {"stringValue": "Café"},
             "tag_ids": {"arrayValue": {"values": [{"integerValue": "9"}]}},
             "deleted_ts": {"nullValue": None}, "running": {"booleanValue": False}}
    contents = json.dumps([{"document": {"fields": entry}}, {"readTime": "ignored", "done": True}],
                          ensure_ascii=False).encode()
    rows = list(summary_reader.projected_documents(bytes([byte]) for byte in contents))
    assert rows == [{"id": 123, "description": "Café", "tag_ids": [9], "deleted_ts": None, "running": False}]


@pytest.mark.parametrize("contents", [
    b'[{"document":{"fields":{"id":{"integerValue":"1"}}}},{"error":{"code":503}}]',
    b'[{"document":{"fields":{"id":{"integerValue":"1"}}}}',
    b'[{"document":{"fields":{"id":{"integerValue":"1"}}}},]',
    b'[] garbage',
    b'[{"document":{"fields":{"id":{"mapValue":{}}}}}]',
])
def test_run_query_rejects_partial_or_unsupported_responses(contents):
    with pytest.raises(ValueError):
        list(summary_reader.projected_documents([contents]))


def test_run_query_does_not_keep_unbounded_fragments(monkeypatch):
    monkeypatch.setattr(summary_reader, "MAX_FRAGMENT_CHARS", 64)
    chunks = iter([b'[{"document":"', b'x' * 70, b'unused'])
    with pytest.raises(ValueError):
        list(summary_reader.projected_documents(chunks))
    assert next(chunks) == b'unused'


@pytest.mark.parametrize(("days", "attempts"), [(7, 0), (180, 0), (181, 1), (367, 1), (370, 1), (371, 0), (730, 0)])
def test_summary_transport_falls_back_and_only_attempts_annual_sized_ranges(monkeypatch, days, attempts):
    rest_calls = []

    class FailingReader:
        def read(self, *args):
            rest_calls.append(args)
            raise RequestException("unfinished response")

    class Snapshot:
        def to_dict(self):
            return {"id": 1, "workspace_id": 7}

    class Query:
        def select(self, _):
            return self

        def where(self, *, filter):
            return self

        def stream(self):
            return iter([Snapshot()])

    store = FirestoreStore("test", "(default)", "tt_", client=object())
    monkeypatch.setattr(store, "_summary_reader", FailingReader())
    monkeypatch.setattr(store, "_col", lambda _: Query())
    assert store.range("time_entries", "start_ts", 0, days * 86400,
                       projection=("id", "workspace_id"), workspace_id=7) == [{"id": 1, "workspace_id": 7}]
    assert len(rest_calls) == attempts


def test_summary_reader_uses_workspace_index_projection_and_bounded_stream(monkeypatch):
    monkeypatch.setattr(summary_reader.google.auth, "default", lambda **_: ("application-default", None))
    captured = {}

    class Response:
        status_code = 200

        def __enter__(self):
            return self

        def __exit__(self, *_):
            pass

        def iter_content(self, *, chunk_size):
            assert chunk_size == summary_reader.CHUNK_BYTES
            yield b'[{"document":{"fields":{"id":{"integerValue":"1"},"workspace_id":{"integerValue":"7"}}}}]'
            yield b'  '

    class Session:
        def __init__(self, credentials, **_):
            assert credentials == "application-default"

        def __enter__(self):
            return self

        def __exit__(self, *_):
            pass

        def post(self, url, **options):
            captured.update(url=url, **options)
            return Response()

    monkeypatch.setattr(summary_reader, "AuthorizedSession", Session)
    timing = {}
    reader = summary_reader.SummaryReader("test", "(default)", "tt_time_entries")
    assert reader.read(100, 200, ("id", "workspace_id"), 7, timing) == [{"id": 1, "workspace_id": 7}]
    assert captured["url"] == "https://firestore.googleapis.com/v1/projects/test/databases/(default)/documents:runQuery"
    assert captured["stream"] and not captured["allow_redirects"]
    assert captured["headers"]["Accept-Encoding"] == "gzip"
    query = captured["json"]["structuredQuery"]
    assert query["from"] == [{"collectionId": "tt_time_entries"}]
    assert query["select"]["fields"] == [{"fieldPath": "id"}, {"fieldPath": "workspace_id"}]
    filters = [entry["fieldFilter"] for entry in query["where"]["compositeFilter"]["filters"]]
    assert [(entry["field"]["fieldPath"], entry["op"], entry["value"]["integerValue"]) for entry in filters] == [
        ("workspace_id", "EQUAL", "7"), ("start_ts", "GREATER_THAN_OR_EQUAL", "100"), ("start_ts", "LESS_THAN", "200"),
    ]
    assert timing["rest_range"] and timing["scanned_rows"] == timing["range_rows"] == 1
    monkeypatch.setattr(summary_reader, "MAX_ROWS", 0)
    with pytest.raises(ValueError, match="row count exceeded"):
        reader.read(100, 200, ("id",), 7, {})
