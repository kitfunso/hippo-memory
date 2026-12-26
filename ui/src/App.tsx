import { useCallback, useEffect } from "react";
import { type View } from "./components/ViewSwitch";
import { LESSONS_ROUTE, OVERVIEW_ROUTE, type Route, navigate, useRoute } from "./router";
import { Board } from "./views/Board/Board";
import { ActionsProvider } from "./views/Health/actions";
import { Header } from "./views/Health/Header";
import { HealthProvider, useHealth } from "./views/Health/HealthContext";
import { Overview } from "./views/Health/Overview";
import { ProjectView } from "./views/Health/ProjectView";
import { Tip } from "./views/Health/Tip";
import { Toast } from "./views/Health/Toast";
import { Lessons } from "./views/Lessons/Lessons";
import { Review } from "./views/Review/Review";

function Page({ route }: { route: Route }) {
  if (route.view === "board") return <Board />;
  if (route.view === "review") return <Review />;
  if (route.view === "lessons") return <Lessons route={route} />;
  if (route.projectKey === null) return <Overview />;
  return <ProjectView key={route.projectKey} projectKey={route.projectKey} memoryId={route.memoryId} />;
}

function Shell() {
  const route = useRoute();
  const { notice, setNotice, tip } = useHealth();
  const view: View = route.view;
  const projectKey = route.view === "health" ? route.projectKey : null;

  const changeView = useCallback((next: View) => {
    if (next === "board" || next === "review") navigate({ view: next });
    else navigate(next === "lessons" ? LESSONS_ROUTE : OVERVIEW_ROUTE);
  }, []);

  useEffect(() => {
    if (projectKey !== null) setNotice(null);
  }, [projectKey, setNotice]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") tip.current?.hide();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tip]);

  return (
    <div className="app">
      <Header view={view} onViewChange={changeView} />
      <main>
        {view === "health" && projectKey === null && <h1 className="sr-only">Memory health</h1>}
        {view === "health" && notice && (
          <div className="notice" role="status">
            <span>{notice}</span>
            <button type="button" className="btn quiet" onClick={() => setNotice(null)}>
              Dismiss
            </button>
          </div>
        )}
        <Page route={route} />
      </main>
      <Tip ref={tip} />
      <Toast />
    </div>
  );
}

export function App() {
  const route = useRoute();
  return (
    <HealthProvider enabled={route.view === "health"}>
      <ActionsProvider>
        <Shell />
      </ActionsProvider>
    </HealthProvider>
  );
}
