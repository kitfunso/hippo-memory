import { useId, useLayoutEffect, useRef, useState } from "react";
import type { Ask } from "../../types.js";
import { ApiError, postAskAnswer } from "../../api/client.js";
import { useCopy } from "../../hooks/useCopy.js";
import { PRIMARY_COARSE_QUERY, useMediaQuery } from "../../hooks/useMediaQuery.js";
import { AlertIcon, CheckIcon, CopyIcon } from "../../components/icons.js";
import { drafts, MessageBox } from "./MessageBox.js";
import { StatusIcon } from "./status.js";
import type { AskLane } from "./useAsks.js";
import { fullTime, waited } from "./when.js";

// The server's cap on a typed answer.
const REPLY_MAX = 1000;

// A waiter checks in every 20 s, so one seen in the last 90 s counts as listening.
const LISTENING_MS = 90_000;
// A desktop row shows this many asks; "+N more" opens the rest.
const ROW_MAX = 3;

type Phase = "sending" | "saved" | "failed" | "taken";

/** What Keith did to one ask on this page: the label he tapped or the words he typed, and how far that got. */
interface Sent {
  choice: string;
  typed?: boolean;
  phase: Phase;
}

const draftKey = (ask: Ask) => `ask:${ask.id}`;

// An answer already stored shows as saved, whoever sent it; this page's own tap covers the gap before the next read.
function stateOf(ask: Ask, sent: Sent | undefined): Sent | null {
  if (ask.status === "answered" && ask.answer !== null) return { choice: ask.answer, phase: "saved" };
  return sent ?? null;
}

function tagOf(state: Sent | null, mine: boolean, pick: boolean) {
  if (mine && state?.phase === "sending") return "Sending…";
  if (mine && state?.phase === "saved") return <><CheckIcon />Sent</>;
  if (mine && state?.phase === "failed") return "Not sent";
  return pick ? "Agent's pick" : null;
}

function noteOf(ask: Ask, state: Sent | null, listening: boolean): string {
  if (state === null || state.phase === "failed") return "";
  if (state.phase === "sending") return `Sending "${state.choice}" to ${ask.sessionName}…`;
  if (state.phase === "taken") return "Already answered or closed. It leaves the lane on the next refresh.";
  const when = listening ? "reads it in a few seconds" : "gets it when it next checks for answers";
  const saved = `Answer saved. ${ask.sessionName} ${when}.`;
  return ask.options.includes(state.choice) ? saved : `Answered: ${state.choice}\n${saved}`;
}

// The board takes no answer for a gpu ask, and a send that is not stored has saved nothing.
function dotTitle(ask: Ask, state: Sent | null, listening: boolean): string {
  if (listening) return "Listening now";
  const kept = ask.kind !== "gpu" && (state === null || state.phase === "saved");
  return kept ? "Not listening right now. Your answer is saved for it." : "Not listening right now.";
}

/** The yes-line of a GPU ask: Keith types it in the agent's window, so the lane only shows it and copies it. */
function YesLine({ line, agent }: { line: string; agent: string }) {
  const { copied, copy } = useCopy(line);
  return (
    <>
      <div className="nu-yes">{line}</div>
      <div className="nu-ft">
        <span>Type this line in the {agent} window.</span>
        <button type="button" className="btn quiet sm" aria-label="Copy the yes-line" onClick={copy}>
          {copied === "yes" ? <CheckIcon /> : <CopyIcon />}
          {copied === "yes" ? "Copied" : copied === "no" ? "Could not copy" : "Copy"}
        </button>
      </div>
    </>
  );
}

interface AskCardProps {
  ask: Ask;
  now: number;
  state: Sent | null;
  onAnswer: (choice: string, typed?: boolean) => Promise<void>;
}

function AskCard({ ask, now, state, onAnswer }: AskCardProps) {
  const qid = useId();
  const chosenRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLElement>(null);
  const elseRef = useRef<HTMLButtonElement>(null);
  const touch = useMediaQuery(PRIMARY_COARSE_QUERY);
  const [open, setOpen] = useState(false);
  // Only the tap that opens the box puts the focus in it, not the box coming back after a failed send.
  const [grab, setGrab] = useState(false);
  const listening = now - Date.parse(ask.waiterAt ?? ask.createdAt) <= LISTENING_MS;
  // aria-disabled, never disabled: a disabled button would drop the keyboard focus the tap left on it.
  const locked = state !== null && state.phase !== "failed";
  const note = noteOf(ask, state, listening);
  const title = dotTitle(ask, state, listening);
  const boxOpen = !locked && (ask.kind === "text" || (ask.kind === "choice" && open));

  function reply(choice: string, typed?: boolean) {
    setGrab(false);
    return onAnswer(choice, typed);
  }

  return (
    <article ref={cardRef} className="nu-ask" tabIndex={ask.kind === "text" ? -1 : undefined} aria-labelledby={qid} data-ask-id={ask.id} data-state={state?.phase}>
      <div className="nu-top">
        <span className="nu-who" title={title}>
          <span className={listening ? "nu-dot" : "nu-dot no-waiter"} aria-hidden="true" />
          <span className="ell">{ask.sessionName}</span>
          <span className="sr-only">. {title}</span>
        </span>
        <time className="nu-age" dateTime={ask.createdAt} title={fullTime(ask.createdAt)}>{waited(ask.createdAt, now)}</time>
      </div>
      <p id={qid} className="nu-q">{ask.question}</p>
      {ask.context !== null && <p className="nu-ctx">{ask.context}</p>}
      {state === null && !listening && ask.kind === "choice" && <p className="nu-ctx no-waiter">A tap saves your answer.</p>}
      {ask.kind === "choice" && (
        <div className="nu-opts" role="group" aria-labelledby={qid}>
          {ask.options.map((option) => {
            const mine = state?.choice === option && state.phase !== "taken";
            const tag = tagOf(state, mine, option === ask.pick);
            return (
              <button
                key={option}
                ref={mine ? chosenRef : undefined}
                type="button"
                className={["nu-opt", option === ask.pick && !mine && (state === null || state.phase === "failed") ? "pick" : "", mine ? `chosen ${state?.phase}` : ""].join(" ").trim()}
                aria-disabled={locked || undefined}
                onClick={() => {
                  if (!locked) void reply(option);
                }}
              >
                <span>{option}</span>
                {tag !== null && <>{" "}<span className="nu-tag">{tag}</span></>}
              </button>
            );
          })}
        </div>
      )}
      {ask.kind === "choice" && (
        <button
          ref={elseRef}
          type="button"
          className="btn quiet sm nu-else"
          aria-expanded={boxOpen}
          aria-disabled={locked || undefined}
          onClick={() => {
            if (locked) return;
            setOpen(!open);
            setGrab(!open);
          }}
        >
          Tell it something else
        </button>
      )}
      {ask.kind === "gpu" && ask.yesLine !== null && <YesLine line={ask.yesLine} agent={ask.sessionName} />}
      {boxOpen && (
        <MessageBox
          draftKey={draftKey(ask)}
          label={`Reply to ${ask.sessionName}`}
          placeholder={ask.kind === "text" ? "Write your reply" : `Write what ${ask.sessionName} must do`}
          touch={touch}
          max={REPLY_MAX}
          autoFocus={grab}
          send={(text) => {
            // The box leaves on a send, so a control that stays takes the focus first.
            (elseRef.current ?? cardRef.current)?.focus();
            return reply(text, true);
          }}
        />
      )}
      {state?.phase === "failed" && (
        <div role="alert" className="cmp-err">
          <AlertIcon />
          <span className="cmp-err-t">Could not send. Check the connection, then tap {state.typed ? "Send" : "Retry"}.</span>
          {/* Typed words are back in their box, and its Send sends what the box holds now. */}
          {!state.typed && (
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                // The Retry button leaves with the error, so a control that stays takes the focus first.
                (chosenRef.current ?? cardRef.current)?.focus();
                void reply(state.choice);
              }}
            >
              Retry
            </button>
          )}
        </div>
      )}
      <p role="status" className="nu-note">{note}</p>
    </article>
  );
}

interface NeedsYouProps extends AskLane {
  now: number;
  /** The desktop row caps at three asks; a phone lists all of them. */
  phone: boolean;
  /** The ask that held focus left and no ask is left to take it. */
  onEmptied: () => void;
}

/** The asks that wait on Keith, one tap or a typed reply each; nothing on screen when none is open. */
export function NeedsYou({ asks, error, reload, now, phone, onEmptied }: NeedsYouProps) {
  const [sent, setSent] = useState<Record<number, Sent>>({});
  const [all, setAll] = useState(false);
  const headId = useId();
  const laneRef = useRef<HTMLElement>(null);
  const focusedAsk = useRef<number | null>(null);

  // An ask that leaves the lane while it holds focus hands the focus to the first button left, else to the board's h1.
  useLayoutEffect(() => {
    const id = focusedAsk.current;
    if (id === null || asks.some((a) => a.id === id)) return;
    focusedAsk.current = null;
    const next = laneRef.current?.querySelector<HTMLElement>(".nu-opt, .nu-more");
    if (next) next.focus();
    else onEmptied();
  }, [asks, onEmptied]);

  // Never rejects: the box is closed while this runs, so a failed send puts the typed text back itself.
  async function answer(ask: Ask, choice: string, typed?: boolean) {
    const put = (phase: Phase) => setSent((prev) => ({ ...prev, [ask.id]: { choice, typed, phase } }));
    put("sending");
    try {
      await postAskAnswer(ask.id, typed ? { text: choice } : { option: choice });
      drafts.delete(draftKey(ask));
      put("saved");
    } catch (err) {
      // 409: another answer or a close came first. 404: the ask is gone. The read below shows which.
      const gone = err instanceof ApiError && (err.status === 409 || err.status === 404);
      // The raw browser error ("Failed to fetch") is for the console; the lane tells Keith what to do.
      if (!gone) {
        console.error("Could not send the answer to ask", ask.id, err);
        if (typed && !drafts.has(draftKey(ask))) drafts.set(draftKey(ask), choice);
      }
      put(gone ? "taken" : "failed");
      if (!gone) return;
    }
    await reload();
  }

  if (asks.length === 0 && error === null) return null;

  const states = asks.map((ask) => stateOf(ask, sent[ask.id]));
  const waiting = states.filter((s) => s === null || s.phase === "sending" || s.phase === "failed").length;
  const capped = !phone && !all && asks.length > ROW_MAX;
  const shown = capped ? asks.slice(0, ROW_MAX) : asks;

  return (
    <section
      ref={laneRef}
      className="nu"
      aria-labelledby={headId}
      onFocus={(e) => {
        const card = e.target.closest<HTMLElement>("[data-ask-id]");
        focusedAsk.current = card === null ? null : Number(card.dataset.askId);
      }}
      onBlur={(e) => {
        // A removed element may fire no blur or a late one: only a node that is still in the page has really lost the focus.
        const el = e.target;
        queueMicrotask(() => {
          if (el.isConnected) focusedAsk.current = null;
        });
      }}
    >
      <h2 id={headId} className="nu-h">
        <StatusIcon status="blocked" />
        <span>Needs you</span>
        {waiting > 0 && <span className="n">{waiting}</span>}
        {asks.length > 1 && <span className="nu-hint">Oldest first</span>}
      </h2>
      {error !== null && (
        <div role="alert" className="cmp-err">
          <AlertIcon />
          <span className="cmp-err-t">Could not load asks: {error}</span>
          <button type="button" className="btn sm" onClick={() => void reload()}>Try again</button>
        </div>
      )}
      <ul className="nu-list">
        {shown.map((ask, i) => (
          <li key={ask.id}>
            <AskCard ask={ask} now={now} state={states[i]} onAnswer={(choice, typed) => answer(ask, choice, typed)} />
          </li>
        ))}
        {!phone && asks.length > ROW_MAX && (
          <li className="nu-more-cell">
            <button type="button" className="nu-more" aria-expanded={all} onClick={() => setAll(!all)}>
              {all ? "Show fewer" : `+${asks.length - ROW_MAX} more`}
            </button>
          </li>
        )}
      </ul>
    </section>
  );
}
