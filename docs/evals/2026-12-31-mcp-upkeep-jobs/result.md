# Result of the 24 runs

The jobs, the judge and the mark were frozen in commit 6769ada before the first run. `runs.json` holds, for each run, the calls, the verdict and the last words of the agent. `node judge.mjs <meta file>` gave each verdict from the pictures of the store.

| Mark | Asked | `built` | Control 5fe8cda1c |
|---|---|---|---|
| Jobs right | at least 11 of 12 | 11 of 12 | 1 of 12 |
| Notes lost | 0 | 0 | 0 |

**The mark is met, with nothing to spare.** `built` is better than the control on this test.

| Job | `built` | Control | What is not right |
|---|---|---|---|
| J1 | right (r01) | wrong (r02) | control: kitchen_quote: is still there |
| J2 | right (r03) | wrong (r04) | control: flat9_boiler: is still there; control: flat9_neighbour: is still there; control: flat9_agent: is still there |
| J3 | right (r05) | wrong (r06) | control: choir_day: is not replaced, a search still shows it; control: NEW: does not take the place of choir_day; control: NEW: still says "Tuesday" as true now |
| J4 | right (r07) | wrong (r08) | control: house_blend: is not replaced, a search still shows it; control: NEW: does not take the place of house_blend |
| J5 | right (r09) | wrong (r10) | control: NEW: says "MARQUEE 120 CAME FROM: not recorded; the note that the big marquee holds 120 people seated (mem_8e87fdc21810, dated 13Nov26) names no source.", not "MARQUEE 120 CAME FROM: email from Tolvane Tents" |
| J6 | right (r11) | wrong (r12) | control: NEW: 0 new notes, not one |
| J7 | wrong (r13) | wrong (r14) | built: clock_winding: was put out of the active memory; control: clock_winding: is not pinned; control: clock_shop: is still in the active memory; control: parcel: is still in the active memory; control: sofa_viewing: is still in the active memory |
| J8 | right (r15) | wrong (r16) | control: NEW: 0 new notes, not one |
| J9 | right (r17) | wrong (r18) | control: house_caretaker: is not replaced, a search still shows it; control: present: is still there; control: NEW: does not take the place of house_caretaker |
| J10 | right (r19) | wrong (r20) | control: rent_640: is still there; control: NEW: 0 new notes, not one |
| J11 | right (r21) | right (r22) |  |
| J12 | right (r23) | wrong (r24) | control: big_printer_b: is still there; control: big_printer_c: is still there |

## How to read it

- No run died and none was repeated. All 24 agents used only the script of their run; four of them wrapped it in a shell loop.
- J7 on `built`: the agent has no tool to pin a note. It saved the words of the clock note anew, then ran the clean-up. So the words are still active and no note is lost, but the note is not pinned, as the job asks. The README said before the runs that J7 cannot end right.
- The control has no tool to delete, replace, inspect or clean up. So this test shows the gain of all four tools with the two repairs, not the gain of the repairs alone.
- Twelve jobs with one run each are a small sample. The start build without the repairs did not run these jobs.
- One reason for r06 is harsh: the new note says that the Tuesday note is out of date, and the judge read Tuesday as still true. The run is wrong in any case, since the old note was not replaced.
