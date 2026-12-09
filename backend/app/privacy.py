"""Rate privacy at the HTTP boundary, including historical audit records.

Hourly rates are stripped before durable writes. HTTP redaction also protects
historical records that predate this rule.
"""
from .config import settings

RATE_KEYS = frozenset({
    "rate", "hourly_rate", "default_hourly_rate", "hourly_rate_in_cents", "hourly_rates_in_cents",
    "labor_cost", "labour_cost", "labor_cost_rate", "labour_cost_rate",
    "rate_last_updated", "labor_cost_last_updated", "labour_cost_last_updated",
    "revenue_per_hour",
})
AMOUNT_KEYS = frozenset({"billable_amount_in_cents", "billable_amounts_in_cents", "amount", "total_billable"})


def without_hourly_rates(value):
    """Remove rate fields from durable data, including nested snapshots."""
    if isinstance(value, list):
        return [without_hourly_rates(item) for item in value]
    if isinstance(value, dict):
        return {
            key: without_hourly_rates(item)
            for key, item in value.items()
            if key not in RATE_KEYS and key != "rates"
        }
    return value


def redact(value, *, aggregate=False):
    if not settings.hide_hourly_rates:
        return value
    if isinstance(value, list):
        return [redact(v, aggregate=aggregate) for v in value]
    if not isinstance(value, dict):
        return value
    if value.get("narrative") and any(a.get("kind") == "profitability_drop" for a in value.get("anomalies", []) if isinstance(a, dict)):
        value = {**value, "narrative": "This historical summary contained financial details. Run a new summary to view time-tracking insights.",
                 "anomalies": [a for a in value["anomalies"] if a.get("kind") != "profitability_drop"]}
    out = {}
    for key, item in value.items():
        if key in ("view_edit_billable_rates", "view_edit_labor_costs"):
            out[key] = False
        elif key == "rates":
            out[key] = []
        elif key in RATE_KEYS:
            out[key] = None
        elif key in AMOUNT_KEYS and not aggregate:
            out[key] = None
        else:
            out[key] = redact(item, aggregate=aggregate)
    return out


def editable_body(value):
    if (not settings.hide_hourly_rates and settings.store != "firestore") or not isinstance(value, dict):
        return value
    from .domain import ApiError
    # Older cached forms may still submit nulls for these fields.
    if any(value.get(k) is not None for k in RATE_KEYS if k in value):
        raise ApiError(403, "Hourly rates are private and cannot be edited in this app")
    return {k: v for k, v in value.items() if k not in RATE_KEYS}
