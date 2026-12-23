"""Time Tracker API service.

One image, two Cloud Run services:
  * timetracker-api (TT_MODE=api): public, HTTP Basic token auth only. Toggl-compatible base URL.
  * timetracker-web (TT_MODE=web): behind IAP (company Google accounts), serves the web app and
    the same API with the IAP identity.
"""
from __future__ import annotations

import hashlib
import html
import json
import logging
import mimetypes
import os
import re
from asyncio import get_running_loop
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path
from time import perf_counter
from urllib.parse import quote

from fastapi import Depends, FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles

from . import api_v9, custom_reports, desktop_auth, guest_auth, reports, tt_api
from .api_v9 import body_of, store_dep, user_dep
from .config import settings
from .domain import ApiError
from .report_timing import elapsed_ms, summary_timing
from .store import Store

logging.basicConfig(level=logging.INFO)
app = FastAPI(title="Time Tracker", version="1.0.0", docs_url="/tt/docs", openapi_url="/tt/openapi.json")

app.add_middleware(CORSMiddleware, allow_origin_regex=r"^(chrome-extension://.*|https://app\.clickup\.com|http://localhost:\d+)$",
                   allow_credentials=False, allow_methods=["*"], allow_headers=["*"],
                   expose_headers=["X-Next-Id", "X-Next-Row-Number"])


@app.middleware("http")
async def private_rates(request: Request, call_next):
    response = await call_next(request)
    if (settings.hide_hourly_rates and request.url.path.startswith(("/api/v9", "/tt/v1", "/reports/"))
            and "application/json" in response.headers.get("content-type", "")):
        from .privacy import redact
        raw = b"".join([chunk async for chunk in response.body_iterator])
        # Profitability withholds rate-derived amounts in its shared export
        # table too. No JSON response may expose individual rates.
        data = redact(json.loads(raw), aggregate="/profitability" in request.url.path)
        headers = dict(response.headers)
        headers.pop("content-length", None)
        headers["cache-control"] = "no-store"
        response = JSONResponse(data, status_code=response.status_code, headers=headers)
    timing = getattr(request.state, "summary_timing", None)
    if timing is not None:
        trace, report_end, measurements = timing
        measurements["response_ms"] = elapsed_ms(report_end)
        measurements["status"] = response.status_code
        logging.getLogger(__name__).info("summary_timing trace=%s %s", trace, json.dumps(measurements))
    return response


@app.exception_handler(ApiError)
async def api_error(_: Request, exc: ApiError):
    # Toggl answers errors with a JSON string body.
    return JSONResponse(status_code=exc.status, content=exc.message)


if os.environ.get("TT_SEED") == "demo" and settings.store == "memory":
    from .seed import seed as _seed
    from .store import get_store as _gs
    _seed(_gs())  # local development only: fake demo users/tokens (see app/seed.py)


@app.get("/tt/health")
@app.get("/healthz")  # Cloud Run reserves /healthz at the edge; /tt/health is the public one
def healthz():
    return {"ok": True, "mode": settings.mode, "store": settings.store}


app.include_router(api_v9.router)
app.include_router(api_v9.webhooks)
app.include_router(tt_api.router)
app.include_router(desktop_auth.router)
app.include_router(guest_auth.router)
app.include_router(custom_reports.router)
app.include_router(tt_api.shared)
app.include_router(tt_api.slack)


# ----------------------------------------------------------------------------- Reports v3 / v2
def _fmt_split(name: str) -> tuple[str, str]:
    base, _, ext = name.partition(".")
    return base, ext or "json"


@app.post("/reports/api/v3/workspace/{wid}/search/{name}")
async def v3_search(wid: int, name: str, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    base, fmt = _fmt_split(name)
    if base != "time_entries":
        raise ApiError(404, "Not found")
    body = await body_of(request)
    if fmt == "json":
        rows, headers = reports.search(store, wid, user, body)
        return JSONResponse(rows, headers=headers)
    head, rows = reports.table(store, wid, user, "search", body)
    return tt_api.export_response(head, rows, fmt, "detailed-report", f"{body.get('start_date')} - {body.get('end_date')}")


# Long summaries can hold a workspace's history in RAM. Run one per process
# while leaving the event loop free to serve other requests.
_summary_worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="report-summary")


@app.post("/reports/api/v3/workspace/{wid}/summary/{name}")
async def v3_summary(wid: int, name: str, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    base, fmt = _fmt_split(name)
    if base != "time_entries":
        raise ApiError(404, "Not found")
    body = await body_of(request)
    worker = get_running_loop()
    trace = request.headers.get("X-Cloud-Trace-Context", "").partition("/")[0]
    if fmt != "json" or not re.fullmatch(r"[a-f0-9]{32}", trace):
        return await worker.run_in_executor(_summary_worker, _summary_response, store, wid, user, body, fmt)
    enqueued = perf_counter()

    def timed_summary():
        measurements = {"queue_ms": elapsed_ms(enqueued)}
        token = summary_timing.set(measurements)
        try:
            return _summary_response(store, wid, user, body, fmt)
        finally:
            request.state.summary_timing = (trace, perf_counter(), measurements)
            summary_timing.reset(token)

    return await worker.run_in_executor(_summary_worker, timed_summary)


def _summary_response(store: Store, wid: int, user: dict, body: dict, fmt: str):
    if fmt == "json":
        return reports.summary(store, wid, user, body)
    head, rows = reports.table(store, wid, user, "summary", body)
    return tt_api.export_response(head, rows, fmt, "summary-report", f"{body.get('start_date')} - {body.get('end_date')}")


@app.post("/reports/api/v3/workspace/{wid}/weekly/{name}")
async def v3_weekly(wid: int, name: str, request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    base, fmt = _fmt_split(name)
    if base != "time_entries":
        raise ApiError(404, "Not found")
    body = await body_of(request)
    if fmt == "json":
        return reports.weekly(store, wid, user, body)
    head, rows = reports.table(store, wid, user, "weekly", body)
    return tt_api.export_response(head, rows, fmt, "weekly-report", body.get("start_date", ""))


@app.get("/reports/api/v2/details")
def v2_details(request: Request, store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    params = dict(request.query_params)
    wid = int(params.get("workspace_id") or settings.default_workspace_id)
    return reports.v2_details(store, wid, user, params)


# ----------------------------------------------------------------------------- web app (static)
_static = Path(settings.static_dir).resolve()
_extension_archive = _static.parent / "downloads" / "extension.zip"


@app.api_route("/tt/v1/downloads/chrome-extension", methods=["GET", "HEAD"], include_in_schema=False)
def chrome_extension(store: Store = Depends(store_dep), user: dict = Depends(user_dep)):
    if settings.mode != "web" or not _extension_archive.is_file():
        raise ApiError(404, "Chrome extension download unavailable")
    from .domain import require_member
    require_member(store, settings.default_workspace_id, user)
    return FileResponse(
        _extension_archive, media_type="application/zip", filename="time-tracker-chrome-extension.zip",
        headers={"Cache-Control": "private, no-store"},
    )



if _static.is_dir():
    # Python 3.12 slim can lack a system MIME database. The portal checks
    # the font type before serving the file to the browser.
    mimetypes.add_type("font/woff2", ".woff2")
    # A content-addressed path keeps HTML, CSS and the whole relative-import
    # graph on the same release, even when the browser has older module bytes.
    fingerprint = hashlib.sha256()
    for folder, extension in (("css", "css"), ("js", "js")):
        for asset in sorted((_static / folder).rglob(f"*.{extension}")):
            fingerprint.update(asset.relative_to(_static).as_posix().encode())
            fingerprint.update(asset.read_bytes())
    asset_root = f"/static/{fingerprint.hexdigest()[:16]}"
    app.mount(asset_root, StaticFiles(directory=_static), name="release-assets")

    @app.get("/static/{release}/js/views/{module}", include_in_schema=False)
    def retired_view_module(release: str, module: str):
        # An open tab on the old host may try a lazy view import before it makes
        # a new document request. Send that tab to the canonical app on mount.
        destination = settings.web_redirect_url.rstrip("/")
        if (not destination or not re.fullmatch(r"[a-f0-9]{16}", release)
                or module not in {"admin.js", "dashboard.js", "desktop-sign-in.js", "insights.js", "reports.js", "settings.js", "tracker.js"}):
            raise ApiError(404, "Not found")
        return Response(
            "export function mount() {\n"
            "  const { pathname, search, hash } = window.location;\n"
            '  const path = pathname.startsWith("/app/") ? pathname : "/app/track";\n'
            f"  window.location.replace({json.dumps(destination)} + path + search + hash);\n"
            "}\n",
            media_type="application/javascript",
            headers={"Cache-Control": "no-store"},
        )

    app.mount("/static", StaticFiles(directory=_static), name="static")
    shell = (_static / "index.html").read_text(encoding="utf-8")
    prefix_header = "X-TimeTracker-Web-Prefix"

    def request_prefix(request: Request) -> str:
        supplied = request.headers.get(prefix_header)
        if settings.mode == "web" and settings.portal_bridge_secret and supplied in settings.portal_path_prefixes:
            return supplied
        return settings.web_path_prefix

    @lru_cache(maxsize=4)
    def web_shell(prefix: str) -> str:
        page = shell.replace('content="" name="tt-base-path"', f'content="{html.escape(prefix, quote=True)}" name="tt-base-path"')
        meta = [("tt-organization-name", settings.organization_name), ("tt-portal-name", settings.portal_name),
                ("tt-leave-url", settings.leave_url)]
        for name, value in meta:
            page = page.replace(f'content="" name="{name}"', f'content="{html.escape(value, quote=True)}" name="{name}"')
        for folder in ("css", "js"):
            page = page.replace(f'"/static/{folder}/', f'"{asset_root}/{folder}/')
        for directory in ("/static/", "/app/", "/manifest.webmanifest"):
            page = page.replace(f'"{directory}', f'"{prefix}{directory}')
        return page

    @app.get("/", include_in_schema=False)
    @app.get("/app/{path:path}", include_in_schema=False)
    def index(request: Request, path: str = ""):
        if settings.web_redirect_url:
            destination = settings.web_redirect_url.rstrip("/") + quote(request.url.path, safe="/")
            if request.url.query:
                destination += "?" + request.url.query
            return RedirectResponse(destination, status_code=302, headers={"Cache-Control": "no-store"})
        return HTMLResponse(web_shell(request_prefix(request)), headers={"Cache-Control": "no-cache", "Vary": prefix_header})

    @app.get("/sw.js", include_in_schema=False)
    def service_worker():
        return FileResponse(_static / "sw.js", media_type="application/javascript", headers={"Cache-Control": "no-cache"})

    @app.get("/manifest.webmanifest", include_in_schema=False)
    def manifest(request: Request):
        prefix = request_prefix(request)
        manifest = json.loads((_static / "manifest.webmanifest").read_text())
        for key in ("start_url", "scope"):
            manifest[key] = prefix + manifest[key]
        for icon in manifest["icons"]:
            icon["src"] = prefix + icon["src"]
        return JSONResponse(manifest, media_type="application/manifest+json", headers={"Vary": prefix_header})
