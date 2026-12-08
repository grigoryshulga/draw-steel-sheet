import { useLocale } from "./i18n/locale";
import { lazy, Suspense, useRef } from "react";
import { LoadingScreen } from "./components/Topbar";
import { ViewErrorBoundary } from "./components/ViewErrorBoundary";
import { AuthGate } from "./views/AuthGate";

// Public reading and sign-in do not need hero calculations or editing data.
const loadWorkspaceApp = () => import("./WorkspaceApp");
const WorkspaceApp = lazy(loadWorkspaceApp);

export default function App() {
  const { t } = useLocale();
  const beforeSignOut = useRef<() => Promise<void>>(async () => undefined);
  return (
    <AuthGate
      beforeSignOut={() => beforeSignOut.current()}
      preloadWorkspace={loadWorkspaceApp}
    >
      <ViewErrorBoundary>
        <Suspense fallback={<LoadingScreen label={t("Загрузка листа", "Loading the sheet")} />}>
          <WorkspaceApp beforeSignOut={beforeSignOut} />
        </Suspense>
      </ViewErrorBoundary>
    </AuthGate>
  );
}
