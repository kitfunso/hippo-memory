/** @jsxImportSource preact */

// One memory, three futures, from calculateStrength and markRetrieved in src/base/memory/memory.ts at their defaults.
// Labels are HTML over a stretched SVG so text keeps its size at every width.

type Ev = { day: number; kind: 'recall' | 'wrong' };
type Pt = readonly [day: number, strength: number];

const END = 730;
const TOP = 1.1; // headroom above full strength for the recall labels

function simulate(events: readonly Ev[]): Pt[] {
  let anchor = 0;
  let halfLife = 365;
  let recalls = 0;
  let wrong = 0;
  const at = (d: number) => {
    const reward = wrong ? 1 - (0.5 * wrong) / (wrong + 1) : 1;
    const boost = wrong ? 1 : 1 + 0.1 * Math.log2(recalls + 1);
    return Math.min(1, boost * 0.5 ** ((d - anchor) / (halfLife * reward))) * 0.5 ** Math.min(wrong, 3);
  };
  const pts: Pt[] = [];
  let i = 0;
  for (let d = 0; d <= END; d += 2) {
    while (i < events.length && events[i].day <= d) {
      const e = events[i++];
      pts.push([e.day, at(e.day)]);
      if (e.kind === 'wrong') wrong += 1;
      else if (!wrong) {
        recalls += 1;
        anchor = e.day;
        halfLife += 2;
      }
      pts.push([e.day, at(e.day)]);
    }
    pts.push([d, at(d)]);
  }
  return pts;
}

const RECALLS = [120, 330, 540];
const WRONG_AT = 260;
const SUPERSEDED_AT = 450;

const alone = simulate([]);
const recalled = simulate(RECALLS.map((day) => ({ day, kind: 'recall' }))).filter(([d]) => d >= RECALLS[0]);
const wrongPts = simulate([{ day: WRONG_AT, kind: 'wrong' }]).filter(([d]) => d >= WRONG_AT && d <= SUPERSEDED_AT);
const strengthAt = (pts: Pt[], day: number) => [...pts].reverse().find(([d]) => d === day)?.[1] ?? 0;

const y = (s: number) => (TOP - s) * 100;
const path = (pts: Pt[]) => pts.map(([d, s], i) => `${i ? 'L' : 'M'}${d},${y(s).toFixed(2)}`).join(' ');
const pos = (day: number, s: number) => ({ left: `${(day / END) * 100}%`, top: `${((TOP - s) / TOP) * 100}%` });

// Dark page: colours are the tokens in styles/lagoon-page.css; SVG strokes read them through classes.

const ticks = [
  { day: 0, label: 'saved' },
  { day: 182, label: '6 mo' },
  { day: 365, label: '1 yr' },
  { day: 547, label: '18 mo' },
  { day: 730, label: '2 yr' },
];

// The chart draws with CSS only (stroke-dashoffset on mask paths, then dots and labels in order); reveal.js adds .in on view.
const DRAW = 1.6; // seconds for a line to run the full two years
const at = (day: number) => `${((day / END) * DRAW + 0.3).toFixed(2)}s`;
const MASK = { x: -20, y: -20, width: END + 40, height: TOP * 100 + 40 };

function Line({ id, d, cls, dashed, width, delay }: { id: string; d: string; cls: string; dashed?: boolean; width: number; delay: string }) {
  return (
    <>
      <mask id={id} maskUnits="userSpaceOnUse" {...MASK}>
        <path class="dc-draw" d={d} pathLength={1} fill="none" stroke="#fff" stroke-width="14" style={{ '--d': delay }} />
      </mask>
      <path class={cls} d={d} mask={`url(#${id})`} fill="none" stroke-width={width} stroke-dasharray={dashed ? '5 5' : undefined} stroke-linejoin="round" vector-effect="non-scaling-stroke" />
    </>
  );
}

export default function DecayCurve() {
  const wrongBefore = strengthAt(alone, WRONG_AT);
  const wrongAfter = wrongPts[1][1];
  const supersededS = strengthAt(wrongPts, SUPERSEDED_AT);
  const late = (day: number) => ({ ...pos(day, 0), '--d': at(day) });

  return (
    <div
      role="img"
      aria-label="Memory strength over two years. Left alone, a memory falls to half strength after a year. Each recall restores it to full. Marked wrong, it halves and fades faster; superseded, it leaves recall."
      class="dc"
    >
      <div class="dc-y" aria-hidden="true">
        {[1, 0.5, 0].map((s) => (
          <span style={{ top: pos(0, s).top }}>{s === 0.5 ? '½' : s}</span>
        ))}
      </div>

      <div class="dc-plot" aria-hidden="true">
        <svg viewBox={`0 0 ${END} ${TOP * 100}`} preserveAspectRatio="none" class="dc-svg">
          {[1, 0.5].map((s) => (
            <line class="dc-grid" x1="0" x2={END} y1={y(s)} y2={y(s)} stroke-dasharray="4 6" vector-effect="non-scaling-stroke" />
          ))}
          <line class="dc-base" x1="0" x2={END} y1={y(0)} y2={y(0)} vector-effect="non-scaling-stroke" />
          <Line id="dc-m-alone" d={path(alone)} cls="dc-alone" dashed width={2} delay="0.3s" />
          <Line id="dc-m-bad" d={path(wrongPts)} cls="dc-bad" width={2.5} delay={at(WRONG_AT)} />
          <Line id="dc-m-ok" d={path(recalled)} cls="dc-ok" width={2.5} delay={at(RECALLS[0])} />
        </svg>

        <div>
          {RECALLS.map((day) => <span class="dc-dot dc-ok" style={late(day)} />)}
          <span class="dc-lab dc-ok dc-l-recall" style={late(RECALLS[0])}>recall</span>
          <span class="dc-dot dc-bad" style={{ ...pos(WRONG_AT, wrongBefore), '--d': at(WRONG_AT) }} />
          <span class="dc-lab dc-bad dc-l-wrong" style={{ ...pos(WRONG_AT, wrongAfter), '--d': at(WRONG_AT) }}>marked wrong</span>
          <span class="dc-lab dc-bad dc-l-x" style={{ ...pos(SUPERSEDED_AT, supersededS), '--d': at(SUPERSEDED_AT) }}>×</span>
          <span class="dc-lab dc-bad dc-l-sup" style={{ ...pos(SUPERSEDED_AT, supersededS), '--d': at(SUPERSEDED_AT) }}>superseded</span>
          <span class="dc-lab dc-ok dc-l-end" style={{ ...pos(END, strengthAt(recalled, END)), '--d': at(END) }}>recalled</span>
          <span class="dc-lab dc-alone dc-l-end" style={{ ...pos(END, strengthAt(alone, END)), '--d': at(END) }}>left alone</span>
        </div>
      </div>

      <span />
      <div class="dc-x" aria-hidden="true">
        {ticks.map((t, i) => (
          <span class={i === 0 ? '' : i === ticks.length - 1 ? 'end' : 'mid'} style={{ left: pos(t.day, 0).left }}>
            {t.label}
          </span>
        ))}
      </div>
    </div>
  );
}
