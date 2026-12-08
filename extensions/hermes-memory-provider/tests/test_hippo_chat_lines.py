from __future__ import annotations

from agent.prompt_builder import STEER_MARKER_OPEN, steer_user_row
from session_rules.turns import (
    SUMMARY_PREFIX, _MERGED_PRIOR_CONTEXT_HEADER, _MERGED_SUMMARY_DELIMITER,
)

from hippo import chat_lines

ASK = {"role": "user", "content": "please fix the deploy script"}
REPLY = {"role": "assistant", "content": "Fixed it."}
SKILL_NOTE = ('[IMPORTANT: The user has invoked the "deploy" skill, indicating they want you to follow its '
              "instructions. The full skill content is loaded below.]")


def texts(rows: list[dict]) -> list[str]:
    return [line["content"] for line in chat_lines(rows)]


def test_a_plain_turn_keeps_the_ask_and_the_reply_only():
    rows = [{"role": "system", "content": "You are Hermes."}, ASK,
            {"role": "tool", "tool_call_id": "c1", "content": "tool output"}, REPLY]
    assert chat_lines(rows) == [{"role": "user", "content": "please fix the deploy script"},
                                {"role": "assistant", "content": "Fixed it."}]


def test_a_steer_row_keeps_the_typed_text_and_drops_the_marker():
    steer = steer_user_row("use the staging box instead")
    replayed = {"role": "user", "content": steer["content"]}
    assert texts([ASK, steer, replayed]) == ["please fix the deploy script", "use the staging box instead",
                                             "use the staging box instead"]
    assert STEER_MARKER_OPEN not in str(chat_lines([steer, replayed]))


