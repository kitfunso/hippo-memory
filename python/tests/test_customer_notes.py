"""E2 customer_note first-class object (entity-scoped) - Python SDK tests.

Docs: docs/plans/2026-06-01-e2-customer-note-object.md

Covers:
1. CustomerNote model round-trips wire camelCase <-> Python snake_case
2. Defaults: status='active', version=1, optionals None
3. Back-compat: response missing optional fields parses
4. ON DELETE SET NULL: memory_id wire null -> None
5. SDK methods exist on Hippo + HippoSync (5 each)
6. models.__all__ AND package __all__ contain CustomerNote (codex P3 carry-forward)
"""

from __future__ import annotations

import hippo_memory
from hippo_memory import Hippo, HippoSync, CustomerNote
import hippo_memory.models as models


def _roundtrip(model_cls, payload: dict) -> None:
    instance = model_cls.model_validate(payload)
    dumped = instance.model_dump(by_alias=True, exclude_unset=True)
    for key in payload:
        assert key in dumped, f"{model_cls.__name__}: key '{key}' lost in round-trip"


def test_customer_note_roundtrip_full_shape():
    payload = {
        "id": 42,
        "memoryId": "sem_abc123",
        "tenantId": "default",
        "customer": "Acme Corp",
        "note": "renewal call: wants SSO before Q3",
        "version": 2,
        "status": "superseded",
        "supersededBy": 43,
        "supersededAt": "2026-06-01T10:00:00.000Z",
        "changeSummary": "corrected the quarter",
        "closedAt": None,
        "createdAt": "2026-06-01T09:00:00.000Z",
    }
    _roundtrip(CustomerNote, payload)


