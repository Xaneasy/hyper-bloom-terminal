import { useState } from "react";
import { useCapabilities } from "./lib/useCapabilities";
import { PanelHost, panels } from "./panels";
import "./App.css";

// Single fixed panel until M2 brings the dockview workspace.
const quoteDef = panels.get("quote");
if (!quoteDef) throw new Error('Panel "quote" is not registered');
const workspacePanel = quoteDef;

function App() {
  const [params, setParams] = useState(workspacePanel.defaultParams);
  const capabilities = useCapabilities();

  return (
    <div className="hbt-app">
      <header className="hbt-app__bar">
        <span className="hbt-app__brand metal-text">Hyper Bloom Terminal</span>
        {capabilities.status === "error" && (
          <span className="hbt-app__warning" role="alert" title={capabilities.error.message}>
            Could not load provider status: {capabilities.error.message}
          </span>
        )}
      </header>
      <main className="hbt-app__workspace">
        <div className="hbt-app__slot">
          <PanelHost
            def={workspacePanel}
            params={params}
            onParamsChange={setParams}
            capabilities={capabilities.status === "ok" ? capabilities.data : undefined}
          />
        </div>
      </main>
    </div>
  );
}

export default App;
