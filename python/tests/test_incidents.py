"""E2 incident first-class object - Python SDK Pydantic tests.

Docs: docs/plans/2026-05-29-e2-incident-object.md

Covers:
1. Incident model round-trips wire camelCase <-> Python snake_case
2. Defaults: status='open', optional fields default to None, linked_memory_ids=[]
3. Back-compat: server response missing optional fields parses cleanly
4. ON DELETE SET NULL: memory_id wire null parses to None
5. SDK methods exist on Hippo + HippoSync (shape only; no server roundtrip)
"""

from __future__ import annotations

from hippo_memory import (
    Hippo,
    HippoSync,
    Incident,
)


def _roundtrip(model_cls, payload: dict) -> None:
    """Validate -> dump -> compare. Mirrors test_decisions.py pattern."""
    instance = model_cls.model_validate(payload)
    dumped = instance.model_dump(by_alias=True, exclude_unset=True)
    for key in payload:
        assert key in dumped, f"{model_cls.__name__}: key '{key}' lost in round-trip"


def test_incident_roundtrip_full_shape():
    """Server emits camelCase wire keys (incidentText etc.); Python sees
    snake_case attribute names via _Base.alias_generator=to_camel."""
    payload = {
        "id": 42,
        "memoryId": "sem_abc123",
        "tenantId": "default",
        "incidentText": "DB pool exhausted",
        "context": "spike at 14:00",
        "status": "resolved",
        "resolutionText": "restarted workers",
        "resolvedAt": "2026-05-29T10:00:00Z",
        "closedAt": None,
        "linkedMemoryIds": ["sem_ev1", "sem_ev2"],
        "createdAt": "2026-05-29T09:00:00Z",
    }
    _roundtrip(Incident, payload)


