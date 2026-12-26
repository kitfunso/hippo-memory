export type View = "health" | "board" | "lessons" | "review";

const VIEWS = [
  { key: "health", label: "health", aria: "Memory health" },
  { key: "board", label: "board", aria: "Card board" },
  { key: "lessons", label: "lessons", aria: "Lessons" },
  { key: "review", label: "review", aria: "Review queue" },
] as const;

interface ViewSwitchProps {
  view: View;
  onChange: (view: View) => void;
}

function stepOf(key: string): 1 | -1 | 0 {
  if (key === "ArrowRight" || key === "ArrowDown") return 1;
  if (key === "ArrowLeft" || key === "ArrowUp") return -1;
  return 0;
}

export function ViewSwitch({ view, onChange }: ViewSwitchProps) {
  function handleKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const step = stepOf(e.key);
    if (step === 0) return;
    e.preventDefault();
    const at = VIEWS.findIndex((v) => v.key === view);
    const next = (at + step + VIEWS.length) % VIEWS.length;
    e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[next]?.focus();
    onChange(VIEWS[next].key);
  }

  return (
    <div role="radiogroup" aria-label="Dashboard view" onKeyDown={handleKeyDown} className="seg txt view-switch">
      {VIEWS.map(({ key, label, aria }) => {
        const checked = view === key;
        return (
          <button
            key={key}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-label={aria}
            tabIndex={checked ? 0 : -1}
            onClick={() => {
              if (!checked) onChange(key);
            }}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}
