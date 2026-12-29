"""Whose notes a benchmark run is served under each store setting."""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dolphinbench"))

from served_user import NOBODY, served_user  # noqa: E402

PEOPLE = ("morgan", "alex", "riley")


@pytest.mark.parametrize("asking, store, served", [("morgan", "own", "morgan"), ("alex", "other", "morgan"),
                                                   ("morgan", "other", "riley"), ("riley", "other", "alex"),
                                                   ("morgan", "none", NOBODY)])
def test_each_store_setting_serves_its_person(asking: str, store: str, served: str) -> None:
    assert served_user(PEOPLE, asking, store) == served


@pytest.mark.parametrize("count", [2, 3, 10])
def test_other_is_never_the_asking_person(count: int) -> None:
    people = [f"user-{n}" for n in range(count)]
    served = [served_user(people, asking, "other") for asking in people]
    assert all(asking != other for asking, other in zip(people, served)) and set(served) == set(people)


@pytest.mark.parametrize("users, asking, store", [(PEOPLE, "morgan", "swapped"), (PEOPLE, "dana", "own"),
                                                  (("morgan",), "morgan", "other"),
                                                  ((*PEOPLE, NOBODY), "morgan", "none")])
def test_a_run_that_cannot_be_served_stops(users: tuple[str, ...], asking: str, store: str) -> None:
    with pytest.raises(ValueError):
        served_user(users, asking, store)
