"""Storage layer: one small interface, an in-memory implementation and Firestore.

Every document has an integer ``id``. Collections are named ``<prefix><kind>``
(prefix ``timetracker_`` by default), so Time Tracker never writes to an
existing collection.

IDs: rows copied from Toggl keep their Toggl id. Rows created in Time Tracker
take ids from one global counter that starts at NEW_ID_BASE, far above any
Toggl id, so the two can never collide and consumers can keep using ids.
"""
from __future__ import annotations

import copy
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Iterable, Protocol, Sequence

from google.api_core.exceptions import DeadlineExceeded, FailedPrecondition
from google.api_core.retry import Retry
from google.auth.exceptions import GoogleAuthError
from requests import RequestException

from .privacy import without_hourly_rates
from .report_timing import elapsed_ms, summary_timing
from .summary_reader import MAX_RANGE_SECONDS, MIN_RANGE_SECONDS, SummaryReader

NEW_ID_BASE = 20_000_000_000

# Small, frequently-read kinds are cached per process for a few seconds.
CACHED_KINDS = {"workspaces", "organizations", "users", "workspace_users", "projects", "clients", "tags",
                "tasks", "groups", "project_users", "webhooks"}
CACHE_TTL = 10.0


class Store(Protocol):
    def get(self, kind: str, id: Any, *, fresh: bool = False) -> dict | None: ...
    def put(self, kind: str, doc: dict) -> dict: ...
    def put_many(self, kind: str, docs: Iterable[dict]) -> int: ...
    def put_if(self, kind: str, doc: dict, condition: Callable[[dict | None], bool]) -> bool: ...
    def compare_and_put(self, steps: list[tuple[str, Any, dict | None, dict | None]], *,
                        guards: Sequence[tuple[str, dict, Callable[[list[dict]], bool]]] = (),
                        deletes: Sequence[tuple[str, Any]] = ()) -> bool: ...
    def delete(self, kind: str, id: Any) -> None: ...
    def list(self, kind: str, *, fresh: bool = False, **eq) -> list[dict]: ...
    def range(self, kind: str, field: str, lo: Any, hi: Any, *,
              projection: tuple[str, ...] | None = None, **eq) -> list[dict]: ...
    def project_totals(self, wid: int, uid: int | None, lo: int, hi: int, project_ids: set[int],
                       fields: tuple[str, ...], collect: Callable[..., dict[int, int]]) -> dict[int, int]: ...
    def carry_in_entries(self, user_id: int, boundary: int) -> list[dict]: ...
    def reminder_team_members(self) -> list[dict]: ...
    def next_id(self) -> int: ...


def _match(doc: dict, eq: dict) -> bool:
    return all(doc.get(k) == v for k, v in eq.items())


class MemoryStore:
    """Thread-safe dict store used by tests and local development."""

    def __init__(self):
        self._data: dict[str, dict[str, dict]] = {}
        self._lock = threading.RLock()
        self._counter = NEW_ID_BASE

    def get(self, kind, id, *, fresh=False):
        with self._lock:
            d = self._data.get(kind, {}).get(str(id))
            return copy.deepcopy(d) if d is not None else None

    def put(self, kind, doc):
        with self._lock:
            self._data.setdefault(kind, {})[str(doc["id"])] = copy.deepcopy(doc)
        return doc

    def put_if(self, kind, doc, condition):
        with self._lock:
            if not condition(self.get(kind, doc["id"])):
                return False
            self.put(kind, doc)
            return True

    def compare_and_put(self, steps, *, guards=(), deletes=()):
        with self._lock:
            if any(not check(self.list(kind, **filters)) for kind, filters, check in guards):
                return False
            if any(self.get(kind, key) != expected for kind, key, expected, _ in steps):
                return False
            for kind, _, _, update in steps:
                if update is not None:
                    self.put(kind, update)
            for kind, key in deletes:
                self.delete(kind, key)
            return True

    def put_many(self, kind, docs):
        n = 0
        for d in docs:
            self.put(kind, d)
            n += 1
        return n

    def delete(self, kind, id):
        with self._lock:
            self._data.get(kind, {}).pop(str(id), None)

    def list(self, kind, *, fresh=False, **eq):
        with self._lock:
            return [copy.deepcopy(d) for d in self._data.get(kind, {}).values() if _match(d, eq)]

    def range(self, kind, field, lo, hi, *, projection=None, **eq):
        fields = None if projection is None else dict.fromkeys((*projection, *eq))
        with self._lock:
            return [copy.deepcopy(d if fields is None else {k: d[k] for k in fields if k in d})
                    for d in self._data.get(kind, {}).values()
                    if d.get(field) is not None and lo <= d[field] < hi and _match(d, eq)]

    def project_totals(self, wid, uid, lo, hi, project_ids, fields, collect):
        scope = {"workspace_id": wid} if uid is None else {"user_id": uid, "workspace_id": wid}
        return collect(iter(self.range("time_entries", "start_ts", lo, hi, **scope)))

    def carry_in_entries(self, user_id, boundary):
        return [r for r in self.range("time_entries", "stop_ts", boundary + 1, float("inf"), user_id=user_id)
                if r["start_ts"] < boundary]

    def reminder_team_members(self):
        return self.list("team_members")

    def next_id(self):
        with self._lock:
            self._counter += 1
            return self._counter


class FirestoreStore:
    """Firestore-backed store (project/database from settings).

    Only single-field range queries and in-memory equality filtering are used,
    so no composite indexes are required.
    """

    def __init__(self, project: str, database: str, prefix: str, client=None):
        from google.cloud import firestore  # imported lazily so tests need no credentials
        self._fs = firestore
        self.db = client or firestore.Client(project=project, database=database)
        self.prefix = prefix
        self._summary_reader = (None if client is not None or os.environ.get("FIRESTORE_EMULATOR_HOST")
                                else SummaryReader(project, database, f"{prefix}time_entries"))
        self._cache: dict[str, tuple[float, list[dict]]] = {}
        self._lock = threading.RLock()

    def _col(self, kind):
        return self.db.collection(f"{self.prefix}{kind}")

    def reminder_team_members(self):
        fields = ("is_active", "employment_type", "email", "toggl_email", "timezone")
        query = self.db.collection("team_members").select(fields)
        return [snapshot.to_dict() for snapshot in query.stream()]

    def _invalidate(self, kind):
        with self._lock:
            self._cache.pop(kind, None)

    def _all_cached(self, kind) -> list[dict]:
        with self._lock:
            hit = self._cache.get(kind)
            if hit and time.monotonic() - hit[0] < CACHE_TTL:
                return hit[1]
        docs = [s.to_dict() for s in self._col(kind).stream()]
        with self._lock:
            self._cache[kind] = (time.monotonic(), docs)
        return docs

    def get(self, kind, id, *, fresh=False):
        if kind in CACHED_KINDS and not fresh:
            for d in self._all_cached(kind):
                if str(d.get("id")) == str(id):
                    return copy.deepcopy(d)
            return None
        snap = self._col(kind).document(str(id)).get()
        return snap.to_dict() if snap.exists else None

    def put(self, kind, doc):
        doc = without_hourly_rates(doc)
        self._col(kind).document(str(doc["id"])).set(doc)
        self._invalidate(kind)
        return doc

    def put_if(self, kind, doc, condition):
        doc = without_hourly_rates(doc)
        ref = self._col(kind).document(str(doc["id"]))

        @self._fs.transactional
        def update(transaction):
            snapshot = ref.get(transaction=transaction)
            if not condition(snapshot.to_dict() if snapshot.exists else None):
                return False
            transaction.set(ref, doc)
            return True

        written = update(self.db.transaction())
        if written:
            self._invalidate(kind)
        return written

    def compare_and_put(self, steps, *, guards=(), deletes=()):
        refs = [(self._col(kind).document(str(key)), expected, update)
                for kind, key, expected, update in steps]

        @self._fs.transactional
        def commit(transaction):
            for kind, filters, check in guards:
                if not check(self._query(kind, filters, transaction=transaction)):
                    return False
            for ref, expected, _ in refs:
                snapshot = ref.get(transaction=transaction)
                if (snapshot.to_dict() if snapshot.exists else None) != expected:
                    return False
            for ref, _, update in refs:
                if update is not None:
                    transaction.set(ref, without_hourly_rates(update))
            for kind, key in deletes:
                transaction.delete(self._col(kind).document(str(key)))
            return True

        written = commit(self.db.transaction())
        if written:
            for kind, _, _, update in steps:
                if update is not None:
                    self._invalidate(kind)
            for kind, _ in deletes:
                self._invalidate(kind)
        return written

    def put_many(self, kind, docs):
        n, batch = 0, self.db.batch()
        for d in docs:
            batch.set(self._col(kind).document(str(d["id"])), without_hourly_rates(d))
            n += 1
            if n % 400 == 0:
                batch.commit()
                batch = self.db.batch()
        batch.commit()
        self._invalidate(kind)
        return n

    def delete(self, kind, id):
        self._col(kind).document(str(id)).delete()
        self._invalidate(kind)

    def list(self, kind, *, fresh=False, **eq):
        if kind in CACHED_KINDS and not fresh:
            return [copy.deepcopy(d) for d in self._all_cached(kind) if _match(d, eq)]
        return self._query(kind, eq)

    def _query(self, kind, eq, *, transaction=None):
        q = self._col(kind)
        if eq:
            key, value = next(iter(eq.items()))
            q = q.where(filter=self._fs.FieldFilter(key, "==", value))
        return [d for d in (s.to_dict() for s in q.stream(transaction=transaction)) if _match(d, eq)]

    def range(self, kind, field, lo, hi, *, projection=None, **eq):
        """Range on one field. The first equality filter is pushed into Firestore when a composite
        index exists (scripts/firestore-indexes.sh); otherwise it falls back to in-memory filtering.
        Projected reads retain equality fields so both paths can apply the same filters."""
        if (self._summary_reader is not None and kind == "time_entries" and field == "start_ts"
                and projection is not None and tuple(eq) == ("workspace_id",)
                and MIN_RANGE_SECONDS < hi - lo <= MAX_RANGE_SECONDS):
            timing = summary_timing.get()
            try:
                return self._summary_reader.read(lo, hi, projection, eq["workspace_id"], timing)
            except (GoogleAuthError, RequestException, RecursionError, ValueError):
                # Retry the whole range through the existing SDK. Partial REST rows never reach the report.
                if timing is not None:
                    timing["rest_fallback"] = True
        base = self._col(kind)
        if projection is not None:
            base = base.select(dict.fromkeys((*projection, *eq)))
        def collect(query):
            timing = summary_timing.get() if kind == "time_entries" else None
            if timing is None:
                return [row for row in (doc.to_dict() for doc in query.stream()) if _match(row, eq)]
            started = time.perf_counter()
            rows = []
            scanned = 0
            timing["first_row_ms"] = None
            for doc in query.stream():
                if scanned == 0:
                    timing["first_row_ms"] = elapsed_ms(started)
                scanned += 1
                row = doc.to_dict()
                if _match(row, eq):
                    rows.append(row)
            timing.update(range_ms=elapsed_ms(started), scanned_rows=scanned, range_rows=len(rows))
            return rows

        items = list(eq.items())
        if items:
            k, v = items[0]
            try:
                q = (base.where(filter=self._fs.FieldFilter(k, "==", v))
                     .where(filter=self._fs.FieldFilter(field, ">=", lo))
                     .where(filter=self._fs.FieldFilter(field, "<", hi)))
                return collect(q)
            except Exception as exc:  # FailedPrecondition: index missing or still building
                if "index" not in str(exc).lower():
                    raise
        q = base.where(filter=self._fs.FieldFilter(field, ">=", lo)).where(filter=self._fs.FieldFilter(field, "<", hi))
        return collect(q)

    def carry_in_entries(self, user_id, boundary):
        field = self._fs.FieldFilter
        query = (self._col("time_entries").where(filter=field("user_id", "==", user_id))
                 .where(filter=field("stop_ts", ">", boundary))
                 .where(filter=field("start_ts", "<", boundary))
                 .order_by("stop_ts").order_by("start_ts"))
        try:
            return [snapshot.to_dict() for snapshot in query.stream()]
        except FailedPrecondition as exc:
            if "index" not in str(exc).lower():
                raise
            # Keep existing installations working while the narrow index builds.
            return [row for row in self.list("time_entries", user_id=user_id)
                    if row.get("stop_ts") is not None and row["start_ts"] < boundary < row["stop_ts"]]

    def project_totals(self, wid, uid, lo, hi, project_ids, fields, collect):
        col = self._col("time_entries")
        field = self._fs.FieldFilter
        workspace = col.where(filter=field("workspace_id", "==", wid))
        bounds = (field("start_ts", ">=", lo), field("start_ts", "<", hi))
        deadline = time.monotonic() + 21
        no_retry = Retry(predicate=lambda _: False)  # Firestore 2.19 requires a Retry object on stream errors

        def remaining():
            seconds = deadline - time.monotonic()
            if seconds <= 0:
                raise DeadlineExceeded("Project totals exceeded the request budget")
            return seconds

        @self._fs.transactional
        def read(transaction):
            def stream(query, projection):
                return (snap.to_dict() for snap in query.select(projection)
                        .stream(transaction=transaction, retry=no_retry, timeout=remaining()))

            if uid is not None:
                history = col.where(filter=field("user_id", "==", uid)).where(filter=bounds[0]).where(filter=bounds[1])
                return collect(r for r in stream(history, fields) if r["workspace_id"] == wid)

            baseline = (workspace.where(filter=bounds[0]).where(filter=bounds[1])
                        .where(filter=field("deleted_ts", "==", None)).where(filter=field("running", "==", False)))

            def project_sum(pid):
                query = baseline.where(filter=field("project_id", "==", pid))
                result = query.sum("duration").get(transaction=transaction, retry=no_retry, timeout=remaining())
                return pid, result[0][0].value or 0

            # Read indexed sums and potential mirrors from one snapshot.
            first, *others = sorted(project_ids)
            pid, seconds = project_sum(first)
            totals = {pid: seconds}
            with ThreadPoolExecutor(max_workers=12) as pool:
                totals.update(pool.map(project_sum, others))

            native = stream(workspace.where(filter=field("source", "==", "timetracker")), ("start_ts", "project_id"))
            starts = sorted({r["start_ts"] for r in native if r.get("project_id") in project_ids
                             and r.get("start_ts") is not None and lo <= r["start_ts"] < hi})
            for offset in range(0, len(starts), 30):
                lookup = workspace.where(filter=field("start_ts", "in", starts[offset:offset + 30]))
                candidates = list(stream(lookup, fields))
                original = collect(candidates, collapse=False)
                canonical = collect(candidates)
                for pid, seconds in original.items():
                    totals[pid] -= seconds - canonical.get(pid, 0)
            return totals

        return read(self.db.transaction(read_only=True, max_attempts=1))

    def next_id(self):
        ref = self.db.collection(f"{self.prefix}counters").document("global")
        transaction = self.db.transaction()

        @self._fs.transactional
        def bump(tx):
            snap = ref.get(transaction=tx)
            cur = (snap.to_dict() or {}).get("next", NEW_ID_BASE) if snap.exists else NEW_ID_BASE
            tx.set(ref, {"next": cur + 1})
            return cur + 1

        return bump(transaction)


_store: Store | None = None


def get_store() -> Store:
    global _store
    if _store is None:
        from .config import settings
        if settings.store == "firestore":
            _store = FirestoreStore(settings.firestore_project, settings.firestore_database, settings.collection_prefix)
        else:
            _store = MemoryStore()
    return _store


def set_store(store: Store | None) -> None:
    global _store
    _store = store
