import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { UIProvider } from "./components/ui/Feedback.tsx";
import "./style.css";
import "./components/ui/ui.css";

createRoot(document.getElementById("root")!).render(<UIProvider><App /></UIProvider>);
