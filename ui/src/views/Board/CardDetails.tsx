import type { CardDetail } from "../../types.js";
import { Stamp } from "./Stamp.js";

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

/** Everything about a card beyond its title, status and messages; renders nothing for a plain card. */
export function CardDetails({ detail, now }: { detail: CardDetail; now: number }) {
  const { card, deps, runs, handoff } = detail;
  const fields = card.repo !== null || card.budget !== null || card.heartbeatAt !== null || deps.parents.length > 0 || deps.children.length > 0;
  return (
    <>
      {fields && (
        <dl className="cd-dl">
          {card.repo !== null && <Field label="Repo">{card.repo}</Field>}
          {card.budget !== null && <Field label="Budget">{card.budget}</Field>}
          {card.heartbeatAt !== null && <Field label="Heartbeat"><Stamp iso={card.heartbeatAt} now={now} /></Field>}
          {deps.parents.length > 0 && <Field label="Waits on">{deps.parents.join(", ")}</Field>}
          {deps.children.length > 0 && <Field label="Unblocks">{deps.children.join(", ")}</Field>}
        </dl>
      )}
      {card.contract !== null && (
        <section className="cd-sec">
          <h3 className="cd-sec-h">Contract</h3>
          <p className="cd-prose">{card.contract}</p>
        </section>
      )}
      {runs.length > 0 && (
        <section className="cd-sec">
          <h3 className="cd-sec-h">Runs</h3>
          <ol className="cd-runs">
            {runs.map((run) => (
              <li key={run.id}>
                <span className="cd-run-n">Run {run.id}</span>
                <span className="chip-rt">{run.runtime}</span>
                <span className="cd-run-t">
                  <Stamp iso={run.started} now={now} prefix="started " />
                  {run.ended !== null ? (
                    <>, <Stamp iso={run.ended} now={now} prefix="ended " />{run.outcome !== null && <>, {run.outcome}</>}</>
                  ) : (
                    ", open"
                  )}
                </span>
              </li>
            ))}
          </ol>
        </section>
      )}
      {handoff !== null && (
        <section className="cd-sec">
          <h3 className="cd-sec-h">Latest handoff</h3>
          <p className="cd-prose">{handoff.summary}</p>
          <p className="cd-sub">
            Session <span className="mono">{handoff.sessionId}</span>, <Stamp iso={handoff.updatedAt} now={now} />
          </p>
        </section>
      )}
    </>
  );
}
