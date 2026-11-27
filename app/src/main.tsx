import React from "react";
import ReactDOM from "react-dom/client";
import { HashRouter } from "react-router-dom";
import App from "./App";
import { demoRequested } from "./config";
import { demoSource } from "./data/demo";
import { SourceCtx } from "./data";
import { liveSource } from "./data/live";
import { isLive, loadDeployments } from "./deployments";
import "./styles.css";

const base = import.meta.env.BASE_URL;
const dep = await loadDeployments(base);
// Demo when ?demo=1, or when no real deployment is known yet (zero addresses).
const forced = demoRequested();
const source = forced === true || (forced === null && !isLive(dep)) ? demoSource : liveSource;

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <SourceCtx.Provider value={source}>
      <HashRouter>
        <App canGoLive={isLive(dep)} />
      </HashRouter>
    </SourceCtx.Provider>
  </React.StrictMode>,
);
