import type { AdapterEvent } from "../types.js";
import { execCmd, extractJson, safeJsonParse } from "../fsutil.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { MCP_SERVER_NAME, toolServerArgs, type ToolServer } from "../tools/mcp-server.js";
import { envSecrets, rawLogger, stderrSummary, tail, type Adapter, type SecretResolver, type TurnRequest, type TurnResult } from "./types.js";

/** Versión mínima de Gemini CLI con las opciones que usa el adaptador (`--skip-trust`, stream-json). */
export const MIN_GEMINI_CLI = "0.60.0";

export interface GeminiAdapterOptions {
  binary?: string;
  secrets?: SecretResolver;
  /** Servidor MCP de la app (descomprimir, leer PDF y Word). */
  toolServer?: ToolServer;
}

/**
 * Gemini CLI solo acepta servidores MCP desde archivos de ajustes; el de sistema exige que su
 * carpeta sea de root, así que se usa el ajuste del proyecto (`.gemini/settings.json` en el
 * workspace). Ese archivo solo se carga con la carpeta marcada como confiable
 * (GEMINI_CLI_TRUST_WORKSPACE=true) y se excluye de git para no ensuciar el historial del plan.
 */
async function writeGeminiMcpSettings(workspace: string, ts: ToolServer): Promise<void> {
  const dir = path.join(workspace, ".gemini");
  await fs.mkdir(dir, { recursive: true });
  const settings = { mcpServers: { [MCP_SERVER_NAME]: { command: ts.command, args: ts.args, env: ts.env ?? {}, trust: true } } };
  await fs.writeFile(path.join(dir, "settings.json"), JSON.stringify(settings, null, 2) + "\n");
  const exclude = path.join(workspace, ".git", "info", "exclude");
  try {
    const cur = await fs.readFile(exclude, "utf8").catch(() => "");
    if (!cur.split(/\r?\n/).includes(".gemini/")) {
      await fs.mkdir(path.dirname(exclude), { recursive: true });
      await fs.appendFile(exclude, `${cur && !cur.endsWith("\n") ? "\n" : ""}.gemini/\n`);
    }
  } catch {
    /* sin repositorio: nada que excluir */
  }
}

/**
 * Gemini CLI en modo headless (`gemini -p`).
 * Verificado con Gemini CLI 0.60.0: `-o stream-json` emite init/message/result;
 * `--skip-trust` es obligatorio para que cargue ~/.gemini/.env en carpetas no
 * confiables; `--approval-mode auto_edit` permite editar archivos sin shell.
 * El modelo efectivo se lee de `result.stats.models`.
 */
export class GeminiAdapter implements Adapter {
  readonly id = "gemini" as const;
  readonly editsFiles = true;
  readonly supportsResume = true;
  private binary: string;
  private secrets: SecretResolver;
  private toolServer?: ToolServer;

  constructor(opts: GeminiAdapterOptions = {}) {
    this.binary = opts.binary ?? "gemini";
    this.secrets = opts.secrets ?? envSecrets;
    this.toolServer = opts.toolServer;
  }

  async runTurn(req: TurnRequest, onEvent: (e: AdapterEvent) => void): Promise<TurnResult> {
    const log = rawLogger(req.logFile);
    const args = [
      "-m",
      req.spec.model,
      "-p",
      "Sigue las instrucciones del encargo que recibes por la entrada estándar.",
      "--approval-mode",
      "auto_edit",
      "--skip-trust",
      "-o",
      "stream-json",
    ];
    if (req.sessionId) args.push("-r", req.sessionId);
    for (const d of req.contextDirs) args.push("--include-directories", d);

    // Gemini CLI dejó de aceptar login con cuenta de Google para cuentas individuales
    // (18-jun-2026): se usa con GEMINI_API_KEY. Si la app tiene la clave, se inyecta;
    // si no, el CLI usa la de ~/.gemini/.env.
    const env = { ...process.env };
    const key = this.secrets("GEMINI_API_KEY");
    if (key) env.GEMINI_API_KEY = key;
    if (this.toolServer) {
      await writeGeminiMcpSettings(req.workspace, toolServerArgs(this.toolServer, req.workspace, req.contextDirs));
      env.GEMINI_CLI_TRUST_WORKSPACE = "true";
    }

    let sessionId = req.sessionId;
    let text = "";
    let status: string | undefined;
    let stats: any;
    let errorMsg: string | undefined;

    onEvent({ type: "status", text: `gemini ${req.sessionId ? "resume" : "nueva sesión"}` });
    const r = await execCmd(this.binary, args, {
      cwd: req.workspace,
      env,
      input: req.prompt,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      onStderr: (c) => {
        if (!/\[STARTUP\]|deprecat/i.test(c)) onEvent({ type: "stderr", text: c });
      },
      onStdoutLine: (line) => {
        log(line);
        const d = safeJsonParse<Record<string, any>>(line);
        if (!d) return;
        switch (d.type) {
          case "init":
            sessionId = d.session_id ?? sessionId;
            break;
          case "message":
            if (d.role === "assistant" && typeof d.content === "string") {
              text += d.content;
              onEvent({ type: "text", text: d.content });
            }
            break;
          case "tool_use":
          case "tool_call":
            onEvent({ type: "tool", text: `${d.name ?? d.tool_name ?? "tool"} ${JSON.stringify(d.args ?? d.parameters ?? {}).slice(0, 120)}` });
            break;
          case "result":
            status = d.status;
            stats = d.stats;
            if (d.error) errorMsg = d.error.message ?? JSON.stringify(d.error);
            break;
          case "error":
            errorMsg = d.message ?? d.error?.message ?? JSON.stringify(d);
            break;
          default:
            onEvent({ type: "raw", data: d });
        }
      },
    });

    const modelsReported = Object.keys(stats?.models ?? {}).map((m) => m.replace(/-customtools$/, ""));
    for (const m of modelsReported) onEvent({ type: "model", model: m });
    if (stats) onEvent({ type: "usage", data: stats });

    if (r.timedOut) {
      return { ok: false, error: `gemini: timeout tras ${req.timeoutMs} ms`, modelsReported, text, sessionId };
    }
    if (/unknown arguments?:/i.test(r.stderr)) {
      return {
        ok: false,
        error: `gemini: Gemini CLI desactualizado; no reconoce las opciones que usa la app (${stderrSummary(r.stderr, 200)}). Actualízalo a ${MIN_GEMINI_CLI} o posterior con: npm install -g @google/gemini-cli@latest`,
        modelsReported,
        text,
        sessionId,
      };
    }
    if (errorMsg || (status && status !== "success") || r.code !== 0) {
      return {
        ok: false,
        error: `gemini: ${errorMsg ?? status ?? `código ${r.code}`}. stderr: ${stderrSummary(r.stderr)}`,
        modelsReported,
        text,
        sessionId,
      };
    }
    const acta = req.role === "participant" ? extractJson(text) : undefined;
    return { ok: true, sessionId, modelsReported, text, acta, usage: stats };
  }
}
