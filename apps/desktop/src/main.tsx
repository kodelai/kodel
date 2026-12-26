/** @jsxImportSource preact */
import { initTheme, usage } from "@kodel-ai/ui";
import { render } from "preact";
import { routeExternalLinks } from "./external-links.ts";
import { Shell } from "./shell.tsx";
import { USAGE_HOST } from "./usage-host.ts";

routeExternalLinks(window);
initTheme();
usage.init(USAGE_HOST);

const root = document.getElementById("app");
if (root) render(<Shell />, root);
