"""Parts A, B, G and H: build the store with T, ask T and N the same questions. stores.py <part> <cases.jsonl>"""
import sys

from lib import (WORK, ask_arm, build_full, build_global_unembedded, build_half, changelog_lines, later, load_cases,
                 made_up_lines, write)

# the kinds that the marks read on each store; A and G ask all, for the cost line
KINDS = {"A": "RXVZ", "B": "RXZ", "G": "RXVZ", "H": "VZ"}


def build(part: str, cases: list[dict]):
    root = WORK / f"part-{part}"
    box = root / "pristine"
    root.mkdir(parents=True, exist_ok=True)
    if part == "A":
        build_full(box, cases, made_up_lines())
    elif part == "B":
        build_full(box, cases, changelog_lines())
    elif part == "G":
        build_global_unembedded(box, cases)
    else:
        build_full(root / "full", cases, made_up_lines())
        build_half(box, root / "full", cases)
    return box


def rows_of(box, cases: list[dict], arms: dict) -> list[dict]:
    return [{"id": c["id"], "kind": c["kind"], "q": c["q"], "note": c.get("note"), **{a: r[i] for a, r in arms.items()}}
            for i, c in enumerate(cases)]


def main(part: str, path: str) -> None:
    cases = load_cases(path)
    box = build(part, cases)
    asked = [c for c in cases if c["kind"] in KINDS[part]]
    now = later()
    arms = {}
    for arm in ("T", "N"):
        arms[arm] = ask_arm(arm, box, asked, now, part)
        print(f"part {part}: arm {arm} asked {len(asked)}", flush=True)
    write(part, {"part": part, "now": now, "rows": rows_of(box, asked, arms)})


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
