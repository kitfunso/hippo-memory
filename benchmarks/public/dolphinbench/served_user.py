"""Whose notes a benchmark run is served: the asking person's, another person's or nobody's. Takes one user id for
each different person, and nothing from the benchmark."""
from __future__ import annotations

from collections.abc import Sequence

STORE_CHOICES = ("own", "other", "none")
NOBODY = "casey"  # a plain person's name, since the agent can see it


def served_user(users: Sequence[str], asking: str, store: str) -> str:
    """own is the asking person; other is the next id in sorted order, wrapping; none is a person with no notes."""
    ordered = sorted(set(users))
    if store not in STORE_CHOICES or asking not in ordered or len(ordered) < 2 or NOBODY in ordered:
        raise ValueError(f"no served user for asking={asking!r}, store={store!r}, users={ordered}")
    if store == "own":
        return asking
    return NOBODY if store == "none" else ordered[(ordered.index(asking) + 1) % len(ordered)]
