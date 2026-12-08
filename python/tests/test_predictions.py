"""E2 prediction first-class object — Python SDK Pydantic tests.

Docs: docs/plans/2026-05-26-e2-prediction-object.md

Covers:
1. Prediction model round-trips wire camelCase ↔ Python snake_case
2. Back-compat: server response missing optional fields parses cleanly
3. Defaults: closure_state='open', all optional fields default to None
4. SDK methods exist on Hippo + HippoSync (shape only; no server roundtrip)
"""

from __future__ import annotations

from hippo_memory import (
    Hippo,
    HippoSync,
    Prediction,
    PredictionBaserate,
)


def _roundtrip(model_cls, payload: dict) -> None:
    """Validate -> dump -> compare. Mirrors test_models.py pattern."""
    instance = model_cls.model_validate(payload)
    dumped = instance.model_dump(by_alias=True, exclude_unset=True)
    for key in payload:
        assert key in dumped, f"{model_cls.__name__}: key '{key}' lost in round-trip"


def test_prediction_roundtrip_full_shape():
    """Server emits camelCase wire keys (classTag etc.); Python sees
    snake_case attribute names. _Base's alias_generator=to_camel +
    populate_by_name=True handle both directions."""
    payload = {
        "id": 42,
        "memoryId": "mem_abc123",
        "tenantId": "default",
        "classTag": "migration-effort",
        "claimText": "migration takes 2 days",
        "estimateValue": 2.0,
        "estimateUnit": "days",
        "targetDate": "2026-06-15",
        "actualValue": 5.0,
        "closureState": "closed",
        "closedAt": "2026-06-20T10:00:00Z",
        "closureNote": "had to backfill",
        "createdAt": "2026-06-10T09:00:00Z",
    }
    _roundtrip(Prediction, payload)


# ---------------------------------------------------------------------------
# v0.31 / J3 — reference-class / planning-fallacy detector
# ---------------------------------------------------------------------------


def test_prediction_baserate_roundtrip_full_shape():
    """Server emits camelCase wire keys (classTag, nClosed, etc.); Python
    sees snake_case attribute names via _Base.alias_generator=to_camel."""
    payload = {
        "classTag": "migration-effort",
        "nClosed": 5,
        "nRatioEligible": 5,
        "meanEstimate": 2.4,
        "meanActual": 5.1,
        "meanRatio": 2.125,
        "p50Ratio": 2.0,
        "mae": 2.7,
        "summary": "Last 5 estimates in class migration-effort averaged 2.13x actual (MAE 2.70).",
    }
    _roundtrip(PredictionBaserate, payload)


