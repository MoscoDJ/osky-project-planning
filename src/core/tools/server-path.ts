import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ToolServer } from "./mcp-server.js";

/**
 * Servidor MCP para la CLI de terminal: el mismo Node que corre la CLI ejecuta mcp-main
 * (compilado en dist/ o, en desarrollo con tsx, el .ts con los mismos argumentos del cargador).
 */
export function cliToolServer(): ToolServer | undefined {
  const here = import.meta.url;
  const ext = here.endsWith(".ts") ? ".ts" : ".js";
  const file = fileURLToPath(new URL(`./mcp-main${ext}`, here));
  if (!existsSync(file)) return undefined;
  const loader = ext === ".ts" ? process.execArgv.filter((a) => !a.startsWith("--inspect")) : [];
  return { command: process.execPath, args: [...loader, file] };
}
