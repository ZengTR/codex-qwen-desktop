import ReactDOM from "react-dom/client";
import App from "./App";

// No StrictMode: this shell spawns a long-lived app-server bridge on mount.
// StrictMode's dev remount races async Tauri `listen()` and can leave duplicate
// notification handlers (streamed assistant text applied twice).
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <App />,
);
