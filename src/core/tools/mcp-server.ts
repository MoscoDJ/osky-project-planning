import path from "node:path";
import { createToolkit, type ToolDef } from "./toolkit.js";

/**
 * Servidor MCP mínimo (stdio, JSON-RPC por líneas) que ofrece a los CLIs (Claude Code, Codex,
 * Gemini CLI) las herramientas de la app que ellos no traen: descomprimir archivos y leer PDF y
 * Word como texto. Los CLIs ya leen texto e imágenes, buscan en la web y abren URLs por su cuenta.
 *
 * Uso: mcp-server --workspace <dir> [--dir <carpeta de contexto>]...
 */

/** Cómo lanzar este servidor: lo decide quien empaqueta la app (Electron o la CLI). */
export interface ToolServer {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/** Nombre del servidor en la configuración de los CLIs; las herramientas quedan como mcp__osky__*. */
export const MCP_SERVER_NAME = "osky";
export const MCP_TOOLS = ["descomprimir", "leer_documento"] as const;

/** Argumentos del servidor para un turno concreto. */
export function toolServerArgs(base: ToolServer, workspace: string, contextDirs: string[]): ToolServer {
  return { ...base, args: [...base.args, "--workspace", workspace, ...contextDirs.flatMap((d) => ["--dir", d])] };
}

function parseArgs(argv: string[]): { workspace: string; dirs: string[] } {
  let workspace = process.cwd();
  const dirs: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--workspace") workspace = path.resolve(argv[++i]);
    else if (argv[i] === "--dir") dirs.push(path.resolve(argv[++i]));
  }
  return { workspace, dirs };
}

/** Atiende un mensaje JSON-RPC; devuelve la respuesta, o undefined para notificaciones. */
export function createMcpHandler(o: { workspace: string; dirs: string[] }): (m: any) => Promise<unknown> {
  const kit = createToolkit({ workspace: o.workspace, contextDirs: o.dirs, allowWeb: false, vision: true });
  const byName = new Map(kit.defs.map((d) => [d.name, d]));
  const exposed: Array<{ name: string; impl: string; def: ToolDef }> = [
    { name: "descomprimir", impl: "descomprimir", def: byName.get("descomprimir")! },
    {
      name: "leer_documento",
      impl: "leer_archivo",
      def: {
        ...byName.get("leer_archivo")!,
        description: "Lee PDF y Word (.docx) como texto, por páginas en el caso del PDF. También lee texto plano. Úsala para documentos que tus herramientas no abren.",
      },
    },
  ];
  const ok = (id: unknown, result: unknown) => ({ jsonrpc: "2.0", id, result });
  const err = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

  return async (m: any) => {
    if (m?.id === undefined) return undefined; // notificaciones (initialized, cancelled…)
    switch (m.method) {
      case "initialize":
        return ok(m.id, {
          protocolVersion: m.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: MCP_SERVER_NAME, version: "1.0.0" },
        });
      case "ping":
        return ok(m.id, {});
      case "tools/list":
        return ok(m.id, { tools: exposed.map((t) => ({ name: t.name, description: t.def.description, inputSchema: t.def.parameters })) });
      case "tools/call": {
        const t = exposed.find((x) => x.name === m.params?.name);
        if (!t) return err(m.id, -32602, `herramienta desconocida: ${m.params?.name}`);
        const out = await kit.run(t.impl, m.params?.arguments ?? {});
        const content: any[] = [{ type: "text", text: out.text }];
        for (const img of out.images ?? []) content.push({ type: "image", data: img.data, mimeType: img.mime });
        return ok(m.id, { content, isError: !!out.isError });
      }
      default:
        return err(m.id, -32601, `método no soportado: ${m.method}`);
    }
  };
}

export function startMcpServer(argv = process.argv.slice(2)): void {
  const handle = createMcpHandler(parseArgs(argv));
  const send = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\n");
  const fail = (id: unknown, code: number, message: string) => send({ jsonrpc: "2.0", id, error: { code, message } });

  let buf = "";
  let pending = 0;
  let ended = false;
  const maybeExit = () => {
    if (ended && pending === 0) process.exit(0);
  };
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        fail(null, -32700, "JSON inválido");
        continue;
      }
      pending++;
      handle(msg)
        .then((res) => {
          if (res) send(res);
        })
        .catch((err) => fail(msg?.id ?? null, -32603, String(err?.message ?? err)))
        .finally(() => {
          pending--;
          maybeExit();
        });
    }
  });
  process.stdin.on("end", () => {
    ended = true;
    maybeExit();
  });
}
