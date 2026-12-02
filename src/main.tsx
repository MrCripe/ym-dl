import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/roboto";
import "./styles/icons.css";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/components.css";
import "./styles/pages.css";
import App from "./App";

// The icon font is inlined in the stylesheet, but a webview still resolves it
// asynchronously and paints an icon as a blank box until it is ready. Asking for
// it once at startup means it is already there when the first screen mounts.
void document.fonts?.load('24px "Material Symbols Rounded"');

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
