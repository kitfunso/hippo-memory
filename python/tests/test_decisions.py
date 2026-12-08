"""E2 decision first-class object - Python SDK Pydantic tests.

Docs: docs/plans/2026-05-28-e2-decision-object.md

Covers:
1. Decision model round-trips wire camelCase <-> Python snake_case
2. Defaults: status='active', optional fields default to None
3. Back-compat: server response missing optional fields parses cleanly
4. ON DELETE SET NULL: memory_id wire null parses to None
5. SDK methods exist on Hippo + HippoSync (shape only; no server roundtrip)
"""

from __future__ import annotations

from hippo_memory import (
    Hippo,
    HippoSync,
    Decision,
)


def _roundtrip(model_cls, payload: dict) -> None:
    """Validate -> dump -> compare. Mirrors test_predictions.py pattern."""
    instance = model_cls.model_validate(payload)
    dumped = instance.model_dump(by_alias=True, exclude_unset=True)
    for key in payload:
        assert key in dumped, f"{model_cls.__name__}: key '{key}' lost in round-trip"


def test_decision_back_compat_missing_optional_fields():
    """Server response from a build that omits the new optional fields
    still parses (e.g. a decision with no context)."""
    payload = {
        "id": 7,
        "tenantId": "default",
        "decisionText": "use trunk-based dev",
        "createdAt": "2026-05-28T12:00:00Z",
    }
    d = Decision.model_validate(payload)
    assert d.id == 7
    assert d.tenant_id == "default"
    assert d.decision_text == "use trunk-based dev"
    assert d.status == "active"
    assert d.context is None


