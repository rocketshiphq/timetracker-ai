"""Public HTTPS integration requests, with DNS pinned for the actual connection."""
from __future__ import annotations

import ipaddress
import socket
from urllib.parse import urlsplit

import urllib3

MAX_BYTES = 2 * 1024 * 1024


def validate_url(url: str) -> tuple[str, str, str]:
    """Resolve once; reject every non-public answer, credentials and non-HTTPS URLs."""
    try:
        if not isinstance(url, str):
            raise ValueError()
        parts = urlsplit(url)
        if (parts.scheme != "https" or not parts.hostname or parts.username is not None
                or parts.password is not None or parts.port not in (None, 443)):
            raise ValueError()
        host = parts.hostname.encode("idna").decode("ascii")
        answers = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
        addresses = [a[4][0] for a in answers]
        if not addresses:
            raise ValueError()
        for address in addresses:
            ip = ipaddress.ip_address(address)
            if (not ip.is_global or ip.is_multicast or ip.is_reserved or "%" in address
                    or ip in ipaddress.ip_network("64:ff9b::/96")
                    or any(getattr(ip, name, None) is not None for name in ("ipv4_mapped", "sixtofour", "teredo"))):
                raise ValueError()
    except (TypeError, ValueError, UnicodeError, OSError):
        raise ValueError("Integration URL must resolve only to public HTTPS addresses") from None
    path = parts.path or "/"
    if parts.query:
        path += "?" + parts.query
    return host, addresses[0], path


def request(method: str, url: str, *, data: bytes | None = None, headers: dict | None = None,
            timeout: int = 15, max_bytes: int = MAX_BYTES) -> tuple[int, bytes]:
    host, address, path = validate_url(url)
    # Connecting to the validated IP prevents a second DNS lookup from rebinding
    # the hostname. TLS still verifies the original hostname and sends its SNI.
    pool = urllib3.HTTPSConnectionPool(address, port=443, server_hostname=host, assert_hostname=host,
                                     cert_reqs="CERT_REQUIRED", timeout=urllib3.Timeout(total=timeout))
    response = None
    try:
        response = pool.urlopen(method, path, body=data, headers={**(headers or {}), "Host": host},
                                redirect=False, retries=False, preload_content=False)
        if not 200 <= response.status < 300:
            raise ValueError("Integration returned a non-success response (redirects are disabled)")
        raw = response.read(max_bytes + 1)
        if len(raw) > max_bytes:
            raise ValueError("Integration response exceeds size limit")
        return response.status, raw
    finally:
        if response is not None:
            response.close()
            response.release_conn()
        pool.close()
