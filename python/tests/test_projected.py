"""Unit tests for ContextEntry.projected() helper (v0.2.0).

Pure model tests — no server required.
"""

from __future__ import annotations

from hippo_memory.models import ContextEntry, MemoryEnvelope


def test_projected_carries_lead_in_only_when_set():
    led = MemoryEnvelope.model_validate({"id": "mem_led", "content": "Three times a week", "leadIn": "user: How often?"})
    projected = ContextEntry(entry=led, score=0.5, tokens=5).projected()
    assert projected["lead_in"] == "user: How often?"
    assert list(projected).index("lead_in") == list(projected).index("content") + 1
    plain = MemoryEnvelope(id="mem_plain", content="no lead-in")
    assert "lead_in" not in ContextEntry(entry=plain, score=0.5, tokens=5).projected()
