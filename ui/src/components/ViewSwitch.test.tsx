import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ViewSwitch } from "./ViewSwitch.js";

describe("ViewSwitch", () => {
  it("V1: exposes a named radiogroup of three radios whose checked radio has aria-checked true and tabindex 0", () => {
    render(<ViewSwitch view="health" onChange={vi.fn()} />);
    expect(screen.getByRole("radiogroup", { name: "Dashboard view" })).toBeInTheDocument();
    expect(screen.getAllByRole("radio").map((r) => r.getAttribute("aria-label"))).toEqual(["Memory health", "Card board", "Lessons"]);

    const healthRadio = screen.getByRole("radio", { name: "Memory health" });
    const boardRadio = screen.getByRole("radio", { name: "Card board" });
    const lessonsRadio = screen.getByRole("radio", { name: "Lessons" });
    expect(healthRadio).toHaveAttribute("aria-checked", "true");
    expect(healthRadio).toHaveAttribute("tabindex", "0");
    for (const other of [boardRadio, lessonsRadio]) {
      expect(other).toHaveAttribute("aria-checked", "false");
      expect(other).toHaveAttribute("tabindex", "-1");
    }
    expect(lessonsRadio).toHaveTextContent("lessons");
  });

  it("V2: clicking an unchecked radio calls onChange once with its view; clicking the checked radio does not", () => {
    const onChange = vi.fn();
    render(<ViewSwitch view="health" onChange={onChange} />);
    fireEvent.click(screen.getByRole("radio", { name: "Memory health" }));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("radio", { name: "Card board" }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("board");
    fireEvent.click(screen.getByRole("radio", { name: "Lessons" }));
    expect(onChange).toHaveBeenLastCalledWith("lessons");
  });

  it("V3: Right and Down move to the next view and Left and Up to the previous one, with wrap", () => {
    const onChange = vi.fn();
    const { rerender } = render(<ViewSwitch view="health" onChange={onChange} />);
    const group = screen.getByRole("radiogroup", { name: "Dashboard view" });
    const pressed = (key: string) => {
      onChange.mockClear();
      fireEvent.keyDown(group, { key });
      return onChange.mock.calls.map((c) => c[0]);
    };
    const expected = {
      health: { ArrowRight: "board", ArrowDown: "board", ArrowLeft: "lessons", ArrowUp: "lessons" },
      board: { ArrowRight: "lessons", ArrowDown: "lessons", ArrowLeft: "health", ArrowUp: "health" },
      lessons: { ArrowRight: "health", ArrowDown: "health", ArrowLeft: "board", ArrowUp: "board" },
    } as const;
    for (const view of ["health", "board", "lessons"] as const) {
      rerender(<ViewSwitch view={view} onChange={onChange} />);
      for (const [key, next] of Object.entries(expected[view])) expect(pressed(key)).toEqual([next]);
    }
  });

  it("V3b: other keys do nothing", () => {
    const onChange = vi.fn();
    render(<ViewSwitch view="board" onChange={onChange} />);
    fireEvent.keyDown(screen.getByRole("radiogroup", { name: "Dashboard view" }), { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("V4: an arrow key moves focus to the radio that is about to be checked, and nothing steals focus on mount", () => {
    const { rerender } = render(<ViewSwitch view="health" onChange={vi.fn()} />);
    expect(document.body).toHaveFocus();

    const healthRadio = screen.getByRole("radio", { name: "Memory health" });
    healthRadio.focus();
    fireEvent.keyDown(healthRadio, { key: "ArrowRight" });
    expect(screen.getByRole("radio", { name: "Card board" })).toHaveFocus();

    rerender(<ViewSwitch view="lessons" onChange={vi.fn()} />);
    const lessonsRadio = screen.getByRole("radio", { name: "Lessons" });
    lessonsRadio.focus();
    fireEvent.keyDown(lessonsRadio, { key: "ArrowRight" });
    expect(healthRadio).toHaveFocus();
  });

  it("V5: focus follows the checked radio from lessons to health and from health to lessons", () => {
    const { rerender } = render(<ViewSwitch view="lessons" onChange={vi.fn()} />);
    const lessonsRadio = screen.getByRole("radio", { name: "Lessons" });
    lessonsRadio.focus();
    fireEvent.keyDown(lessonsRadio, { key: "ArrowRight" });
    expect(screen.getByRole("radio", { name: "Memory health" })).toHaveFocus();

    rerender(<ViewSwitch view="health" onChange={vi.fn()} />);
    fireEvent.keyDown(screen.getByRole("radio", { name: "Memory health" }), { key: "ArrowLeft" });
    expect(lessonsRadio).toHaveFocus();
  });
});
