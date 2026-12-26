import { useSyncExternalStore } from "react";

/** The phone layout: a narrow screen, or a touch screen of any size (a phone in landscape is wider than 760px). board.css repeats this text. */
export const PHONE_QUERY = "(max-width: 760px), (pointer: coarse)";

/** Width alone, for the Health and Lessons layouts, whose CSS keys on it. */
export const NARROW_QUERY = "(max-width: 760px)";

/** A touch screen is among the pointers, whatever the width. */
export const COARSE_QUERY = "(any-pointer: coarse)";

/** The main pointer is a finger: a phone or tablet, not a laptop that also has a touch screen. */
export const PRIMARY_COARSE_QUERY = "(pointer: coarse)";

function subscribeTo(query: string) {
  return (notify: () => void) => {
    const mq = window.matchMedia?.(query);
    if (!mq) return () => {};
    mq.addEventListener("change", notify);
    return () => mq.removeEventListener("change", notify);
  };
}

function matches(query: string): boolean {
  return window.matchMedia?.(query).matches === true;
}

/** Live `matchMedia` result; false where matchMedia is missing (jsdom). */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(subscribeTo(query), () => matches(query), () => false);
}

/** True at the narrow width (see NARROW_QUERY). */
export function useIsPhone(): boolean {
  return useMediaQuery(NARROW_QUERY);
}

/** True when any attached pointer is coarse (touch); input behaviour keys on this, never on width. */
export function useHasTouch(): boolean {
  return useMediaQuery(COARSE_QUERY);
}

/** True when the user asked for reduced motion; read at call time by animations. */
export function prefersReducedMotion(): boolean {
  return matches("(prefers-reduced-motion: reduce)");
}
