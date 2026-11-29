import React from "react";
import ReactDOM from "react-dom/client";
import "./theme";
import App from "./App";
import PopoutRoot from "./PopoutRoot";
import { parseBootMode } from "./workspace/popout";

// Every window loads the same bundle; pop-out windows are told apart by their URL.
const boot = parseBootMode(window.location.search);

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    {boot.mode === "popout" ? <PopoutRoot id={boot.id} /> : <App />}
  </React.StrictMode>,
);
