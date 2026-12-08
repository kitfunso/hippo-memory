"""E2 policy first-class object (bi-temporal-first) - Python SDK tests.

Docs: docs/plans/2026-05-30-e2-policy-object.md

Covers:
1. Policy model round-trips wire camelCase <-> Python snake_case
2. Defaults: status='active', version=1, valid_to=None, optionals None
3. Back-compat: response missing optional fields parses
4. ON DELETE SET NULL: memory_id wire null -> None
5. SDK methods exist on Hippo + HippoSync (6 each)
6. models.__all__ contains Policy (codex P3 carry-forward from the process episode)
"""

from __future__ import annotations

from hippo_memory import Hippo, HippoSync, Policy
import hippo_memory.models as models


def _roundtrip(model_cls, payload: dict) -> None:
    instance = model_cls.model_validate(payload)
    dumped = instance.model_dump(by_alias=True, exclude_unset=True)
    for key in payload:
        assert key in dumped, f"{model_cls.__name__}: key '{key}' lost in round-trip"


def test_policy_roundtrip_full_shape():
    payload = {
        "id": 42,
        "memoryId": "sem_abc123",
        "tenantId": "default",
        "policyName": "Retention",
        "policyText": "Delete logs after 90 days",
        "validFrom": "2026-01-01T00:00:00.000Z",
        "validTo": "2026-06-01T00:00:00.000Z",
        "version": 2,
        "status": "superseded",
        "supersededBy": 43,
        "supersededAt": "2026-05-30T10:00:00.000Z",
        "changeSummary": "tightened window",
        "closedAt": None,
        "createdAt": "2026-05-30T09:00:00.000Z",
    }
    _roundtrip(Policy, payload)


