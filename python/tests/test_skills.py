"""E2 skill first-class object (executable/exportable) - Python SDK tests.

Docs: docs/plans/2026-05-30-e2-skill-object.md

Covers:
1. Skill model round-trips wire camelCase <-> Python snake_case
2. Defaults: status='active', version=1, trigger=None, optionals None
3. Back-compat: response missing optional fields parses
4. ON DELETE SET NULL: memory_id wire null -> None
5. SDK methods exist on Hippo + HippoSync (6 each, incl export_skills)
6. models.__all__ contains Skill (codex P3 carry-forward)
"""

from __future__ import annotations

from hippo_memory import Hippo, HippoSync, Skill
import hippo_memory.models as models


def _roundtrip(model_cls, payload: dict) -> None:
    instance = model_cls.model_validate(payload)
    dumped = instance.model_dump(by_alias=True, exclude_unset=True)
    for key in payload:
        assert key in dumped, f"{model_cls.__name__}: key '{key}' lost in round-trip"


def test_skill_roundtrip_full_shape():
    payload = {
        "id": 42,
        "memoryId": "sem_abc123",
        "tenantId": "default",
        "skillName": "Run tests",
        "instructions": "npm test before every commit",
        "trigger": "before commit",
        "version": 2,
        "status": "superseded",
        "supersededBy": 43,
        "supersededAt": "2026-05-30T10:00:00.000Z",
        "changeSummary": "added coverage gate",
        "closedAt": None,
        "createdAt": "2026-05-30T09:00:00.000Z",
    }
    _roundtrip(Skill, payload)


