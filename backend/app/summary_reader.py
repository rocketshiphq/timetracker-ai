"""Stream projected Firestore rows for broad, long Summary requests."""
from __future__ import annotations

import codecs
import json
from time import perf_counter

import google.auth
from google.auth.transport.requests import AuthorizedSession

from .report_timing import elapsed_ms

MIN_RANGE_SECONDS = 180 * 86400
# Permit a full leap year plus the report's timezone padding.
MAX_RANGE_SECONDS = 370 * 86400
MAX_FRAGMENT_CHARS = 1024 * 1024
MAX_RESPONSE_BYTES = 96 * 1024 * 1024
MAX_ROWS = 65_000
MAX_STREAM_SECONDS = 35
CHUNK_BYTES = 64 * 1024


def _json_objects(chunks):
    """Decode Firestore's JSON array without retaining its full encoded body."""
    chunks = iter(chunks)
    utf8 = codecs.getincrementaldecoder("utf-8")()
    decode = json.JSONDecoder().raw_decode
    buffer = ""
    position = received = 0
    finished = False
    started = perf_counter()

    def fill():
        nonlocal buffer, position, received, finished
        if finished:
            return False
        chunk = next(chunks, None)
        finished = chunk is None
        received += len(chunk or b"")
        if received > MAX_RESPONSE_BYTES or perf_counter() - started > MAX_STREAM_SECONDS:
            raise ValueError("Firestore summary response exceeded its bounds")
        buffer = buffer[position:] + utf8.decode(chunk or b"", final=finished)
        position = 0
        if len(buffer) > MAX_FRAGMENT_CHARS:
            raise ValueError("Firestore summary row exceeded its bounds")
        return not finished

    def peek():
        nonlocal position
        while True:
            while position < len(buffer) and buffer[position] in " \t\r\n":
                position += 1
            if position < len(buffer):
                return buffer[position]
            if not fill():
                return None

    if peek() != "[":
        raise ValueError("Expected a Firestore response array")
    position += 1
    if peek() != "]":
        while True:
            if peek() != "{":
                raise ValueError("Expected a Firestore response object")
            while True:
                try:
                    result, position = decode(buffer, position)
                    break
                except json.JSONDecodeError:
                    if not fill():
                        raise
            yield result
            if peek() == "]":
                break
            if peek() != ",":
                raise ValueError("Incomplete Firestore response array")
            position += 1
    position += 1
    if peek() is not None:
        raise ValueError("Unexpected data after Firestore response")


def _field_value(value):
    if not isinstance(value, dict) or len(value) != 1:
        raise ValueError("Invalid Firestore field")
    kind, entry = next(iter(value.items()))
    if kind == "nullValue" and entry is None:
        return None
    if kind == "integerValue" and isinstance(entry, str):
        return int(entry)
    if kind == "doubleValue" and type(entry) in (float, int):
        return float(entry)
    if kind == "booleanValue" and type(entry) is bool:
        return entry
    if kind == "stringValue" and isinstance(entry, str):
        return entry
    if kind == "arrayValue" and isinstance(entry, dict) and isinstance(entry.get("values", []), list):
        return [_field_value(item) for item in entry.get("values", [])]
    raise ValueError("Unsupported field in projected Firestore summary row")


def projected_documents(chunks):
    for response in _json_objects(chunks):
        if not response or "error" in response:
            raise ValueError("Invalid Firestore summary response")
        if "document" not in response:
            if response.keys() <= {"readTime", "done", "skippedResults"}:
                continue
            raise ValueError("Unexpected Firestore summary response")
        doc = response["document"]
        fields = doc.get("fields") if isinstance(doc, dict) else None
        if not isinstance(fields, dict) or "id" not in fields:
            raise ValueError("Invalid projected Firestore summary row")
        yield {name: _field_value(value) for name, value in fields.items()}


class SummaryReader:
    def __init__(self, project, database, collection):
        self.url = f"https://firestore.googleapis.com/v1/projects/{project}/databases/{database}/documents:runQuery"
        self.collection = collection

    def read(self, lo, hi, projection, workspace_id, timing):
        def field_filter(field, op, value):
            return {"fieldFilter": {"field": {"fieldPath": field}, "op": op,
                                    "value": {"integerValue": str(value)}}}

        query = {
            "from": [{"collectionId": self.collection}],
            "select": {"fields": [{"fieldPath": name} for name in dict.fromkeys((*projection, "workspace_id"))]},
            "where": {"compositeFilter": {"op": "AND", "filters": [
                field_filter("workspace_id", "EQUAL", workspace_id),
                field_filter("start_ts", "GREATER_THAN_OR_EQUAL", lo),
                field_filter("start_ts", "LESS_THAN", hi),
            ]}},
        }
        started = perf_counter()
        credentials, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/datastore"])
        with AuthorizedSession(credentials, max_refresh_attempts=1) as session:
            with session.post(self.url, json={"structuredQuery": query}, stream=True, allow_redirects=False,
                              timeout=(5, 12), headers={"Accept-Encoding": "gzip",
                                                       "User-Agent": "TimeTracker Summary (gzip)"}) as response:
                if response.status_code != 200:
                    raise ValueError("Firestore did not return a summary stream")
                rows = []
                first_row_ms = None
                scanned = 0
                for row in projected_documents(response.iter_content(chunk_size=CHUNK_BYTES)):
                    if scanned == 0:
                        first_row_ms = elapsed_ms(started)
                    scanned += 1
                    if scanned > MAX_ROWS:
                        raise ValueError("Firestore summary row count exceeded its bounds")
                    if row.get("workspace_id") == workspace_id:
                        rows.append(row)
        if timing is not None:
            timing.update(first_row_ms=first_row_ms, range_ms=elapsed_ms(started), scanned_rows=scanned,
                          range_rows=len(rows), rest_range=True)
        return rows
