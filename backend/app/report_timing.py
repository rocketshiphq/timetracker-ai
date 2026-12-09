"""Request-local measurements for the Summary worker and its datastore reads."""
from contextvars import ContextVar
from time import perf_counter

summary_timing: ContextVar[dict[str, float | int] | None] = ContextVar("summary_timing", default=None)


def elapsed_ms(start: float) -> float:
    return round(1000 * (perf_counter() - start), 2)
