import { createRoot } from "react-dom/client";

import "@fontsource/geist-sans/latin-400.css";
import "@fontsource/geist-sans/latin-500.css";
import "@fontsource/geist-sans/latin-600.css";
import "@fontsource/geist-sans/latin-700.css";

import App from "./App.jsx";
import "./styles.css";

const root = createRoot(document.getElementById("root"));
const history = window.location.pathname === "/history";
if (!history) root.render(<App />);
fetch("/api/dashboard-capabilities", { cache: "no-store" })
  .then(response => response.ok ? response.json() : {})
  .catch(() => ({}))
  .then(capabilities => root.render(<App capabilities={capabilities} />));
