"""Pure model round-trip tests (no server needed).

These run on every test invocation regardless of whether the integration
suite finds a working hippo serve subprocess. They lock the wire-shape
contract for each Pydantic model.
"""

from __future__ import annotations

from hippo_memory import (
    RecallEntry, RecallResult,
    RecallSuppressionSummary, PlanningFallacyHint, PlanningFallacyWatching, AnchoringHint,
    AvailabilityHint,
    ContextEntry, ContextResult, OutcomeResult, SleepResult,
    ArchiveResult, SupersedeResult, PromoteResult,
    DrillResult, ForgetResult, AuthRevoked, AuditEvent,
)


def _roundtrip(model_cls, payload: dict) -> None:
    """Validate -> dump -> compare. extra fields stay; alias preserved."""
    instance = model_cls.model_validate(payload)
    dumped = instance.model_dump(by_alias=True, exclude_unset=True)
    # Every input key should round-trip (extra='allow' keeps unknown fields).
    for key in payload:
        assert key in dumped, f"{model_cls.__name__}: key '{key}' lost in round-trip"


def test_context_result_roundtrip():
    payload = {
        "entries": [
            {
                "entry": {"id": "mem_x", "content": "x", "tenantId": "default"},
                "score": 1.0,
                "tokens": 5,
            }
        ],
        "tokens": 5,
    }
    instance = ContextResult.model_validate(payload)
    assert instance.entries[0].entry.id == "mem_x"
    assert instance.tokens == 5


def test_outcome_result_with_ids_path():
    """ids-supplied path: server returns just {applied}."""
    instance = OutcomeResult.model_validate({"applied": 2})
    assert instance.applied == 2
    assert instance.ids is None


def test_sleep_result_full_pipeline():
    instance = SleepResult.model_validate({
        "active": 5, "removed": 1, "mergedEpisodic": 2, "newSemantic": 1, "dryRun": False,
        "deduped": {"removed": 1, "semDups": 1, "epiDups": 0, "crossDups": 0},
        "audit": {"errorsRemoved": 0, "warningCount": 3},
        "ambient": {"totalMemories": 5, "avgStrength": 0.7},
    })
    assert instance.dry_run is False
    assert instance.deduped == {"removed": 1, "semDups": 1, "epiDups": 0, "crossDups": 0}
    assert instance.audit == {"errorsRemoved": 0, "warningCount": 3}


def test_archive_supersede_promote_forget_roundtrip():
    _roundtrip(ArchiveResult, {"ok": True, "id": "mem_x", "archivedAt": "2026-05-23T18:00:00Z"})
    _roundtrip(SupersedeResult, {"ok": True, "oldId": "mem_x", "newId": "mem_y"})
    _roundtrip(PromoteResult, {"ok": True, "sourceId": "mem_x", "globalId": "g_x"})
    _roundtrip(ForgetResult, {"ok": True, "id": "mem_x"})


def test_drill_parent_is_the_summary_row():
    reply = {"summary": {"id": "mem_s", "content": "the topic"}, "children": [], "totalChildren": 0, "truncated": False}
    _roundtrip(DrillResult, reply)
    read = DrillResult.model_validate(reply)
    assert (read.parent, read.summary) == (reply["summary"], reply["summary"])


def test_auth_audit_and_recall_fields_keep_their_wire_names():
    revoked = {"ok": True, "keyId": "hk_abc", "revokedAt": "2026-05-23T18:00:00Z"}
    _roundtrip(AuthRevoked, revoked)
    assert AuthRevoked.model_validate(revoked).key_id == "hk_abc"
    event = {
        "id": 1, "tenantId": "default", "actor": "localhost:cli",
        "op": "outcome", "targetId": "mem_x", "metadata": {"good": True},
        "ts": "2026-05-23T18:00:00Z",
    }
    _roundtrip(AuditEvent, event)
    read = AuditEvent.model_validate(event)
    assert (read.tenant_id, read.created_at, read.ts) == ("default", event["ts"], event["ts"])
    led = {"id": "mem_a", "content": "Three times a week", "leadIn": "user: How often?"}
    assert RecallEntry.model_validate(led).lead_in == "user: How often?"


# ---------------------------------------------------------------------------
# v1.12.13 / C5 — WYSIATI cutoff transparency (RecallSuppressionSummary)
# ---------------------------------------------------------------------------


def test_recall_suppression_summary_defaults_to_zero():
    """All 6 counters default to 0; the model can be hand-constructed for
    test fixtures without supplying every field."""
    s = RecallSuppressionSummary()
    assert s.total_candidates == 0
    assert s.dropped_pre_rank == 0
    assert s.dropped_by_budget == 0
    assert s.summary_substitutions_added == 0
    assert s.fresh_tail_added == 0
    assert s.suppressed_by_interference == 0


# ---------------------------------------------------------------------------
# v0.32 / J3.2 — PlanningFallacyHint round-trips
# ---------------------------------------------------------------------------


def test_recall_result_without_planning_fallacy_hint_defaults_to_none():
    """Back-compat: pre-v0.32 server payload (no planningFallacyHint key) still parses."""
    payload_no_hint = {
        "results": [{"id": "mem_a", "content": "a", "score": 0.9, "tokens": 5}],
        "total": 1,
        "tokens": 5,
    }
    instance = RecallResult.model_validate(payload_no_hint)
    assert instance.planning_fallacy_hint is None
    # v0.2.1 / v1.13.4 fold: watching is also None when not present.
    assert instance.planning_fallacy_watching is None


# ---------------------------------------------------------------------------
# v0.2.1 / v1.13.4 — PlanningFallacyWatching round-trips
# ---------------------------------------------------------------------------


def test_planning_fallacy_watching_unknown_reason_forward_compat():
    """v1 server emits 'no_class_match' | 'tiebreak'; future variants must not break SDK."""
    watching = PlanningFallacyWatching.model_validate({
        "detectedPhrase": "will land in 2 weeks",
        "reason": "embedding_fallback_failed",  # hypothetical future reason
        "suggestion": "...",
    })
    assert watching.reason == "embedding_fallback_failed"


# ---------------------------------------------------------------------------
# v0.33 / J1 — AnchoringHint round-trips
# ---------------------------------------------------------------------------


def test_anchoring_hint_source_accepts_future_variants():
    """Forward-compat: AnchoringHint.source is `str`, not Literal['j1-recurrence']."""
    for future_source in ("j1-recurrence-v2", "j1-embedding", "j8-composition"):
        hint = AnchoringHint.model_validate({
            "reason": "memory_dominance",
            "memoryId": "mem_x",
            "summary": "...",
            "source": future_source,
        })
        assert hint.source == future_source


def test_planning_fallacy_hint_source_accepts_future_variants():
    """Forward-compat: PlanningFallacyHint.source is `str`, not `Literal['j3.2-auto']`,
    so a future server emitting 'j3.2-auto-v2', 'j3.3-auto', etc. does not break
    existing SDK consumers (independent-review-critic round 1 MED catch)."""
    for future_source in ("j3.2-auto-v2", "j3.3-auto", "j4-auto", "manual-override"):
        hint = PlanningFallacyHint.model_validate({
            "classTag": "migration-effort",
            "baserateSummary": "Last 3 estimates in class migration-effort averaged 2.00x actual.",
            "source": future_source,
            "detectedPhrase": "will take",
            "nClosed": 3,
            "meanRatio": 2.0,
        })
        assert hint.source == future_source


# ---------------------------------------------------------------------------
# v1.13.x / J2 — AvailabilityHint round-trips
# ---------------------------------------------------------------------------


def test_availability_hint_source_accepts_future_variants():
    """Forward-compat: AvailabilityHint.source is `str`, not Literal['j2-recency']."""
    for future_source in ("j2-recency-v2", "j2-embedding", "j8-composition"):
        hint = AvailabilityHint.model_validate({
            "recentCount": 4,
            "returnedCount": 5,
            "recentFraction": 0.8,
            "topKMedianAgeDays": 0.3,
            "poolMedianAgeDays": 60.0,
            "olderCandidatesPassedOver": 10,
            "summary": "...",
            "source": future_source,
        })
        assert hint.source == future_source
