import { promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import { extractArchive } from "./archive.js";
import { looksBinary, readDocument, type ImagePart } from "./documents.js";
import { displayPath, EXTRACT_DIR, resolveReadable, type Roots } from "./sandbox.js";
import { fetchUrl, type WebSearcher } from "./websearch.js";

/** Definición de herramienta en JSON Schema, común a todas las APIs. */
export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolOutput {
  text: string;
  images?: ImagePart[];
  isError?: boolean;
}

export interface ToolkitOptions extends Roots {
  /** Búsqueda web y lectura de URLs. */
  allowWeb: boolean;
  /** Si el modelo acepta imágenes. */
  vision: boolean;
  /** Buscador para `buscar_web`; sin él la herramienta no se ofrece. */
  searcher?: WebSearcher;
  /** Si el adaptador ya tiene búsqueda propia del proveedor, no se duplica `buscar_web`. */
  nativeSearch?: boolean;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** Solo pruebas: reemplaza la verificación de URL pública. */
  checkUrl?: (u: string) => Promise<URL>;
}

export interface Toolkit {
  defs: ToolDef[];
  run(name: string, args: unknown): Promise<ToolOutput>;
}

const MAX_RESULT_CHARS = 60_000;
const MAX_LIST = 500;
const MAX_MATCHES = 200;
const SKIP_DIRS = new Set([".git", "node_modules", ".debate", "__pycache__", ".venv", "dist", "build", ".next"]);

const DEFS: Record<string, ToolDef> = {
  listar_archivos: {
    name: "listar_archivos",
    description:
      "Lista archivos y carpetas del workspace del debate o de una carpeta de contexto. Devuelve rutas con su tamaño. " +
      "Úsala primero para saber qué documentos hay.",
    parameters: {
      type: "object",
      properties: {
        ruta: { type: "string", description: "Carpeta a listar: absoluta o relativa al workspace. Por defecto, el workspace." },
        recursivo: { type: "boolean", description: "Incluir subcarpetas (por defecto true)." },
        patron: { type: "string", description: "Filtro opcional por nombre, con * como comodín (p. ej. *.pdf)." },
      },
      additionalProperties: false,
    },
  },
  leer_archivo: {
    name: "leer_archivo",
    description:
      "Lee un archivo del workspace o de una carpeta de contexto. Texto plano y código con números de línea; PDF y Word (.docx) " +
      "como texto; imágenes (PNG, JPEG, GIF, WebP) se adjuntan para que las veas.",
    parameters: {
      type: "object",
      properties: {
        ruta: { type: "string", description: "Ruta absoluta o relativa al workspace." },
        desde_linea: { type: "integer", description: "Texto: primera línea a leer (base 1)." },
        lineas: { type: "integer", description: "Texto: cuántas líneas leer (máximo 4000)." },
        paginas: { type: "string", description: "PDF: páginas a leer, p. ej. \"3\", \"2-5\" o \"1,4-6\"." },
      },
      required: ["ruta"],
      additionalProperties: false,
    },
  },
  buscar_texto: {
    name: "buscar_texto",
    description: "Busca una expresión regular (sin distinguir mayúsculas) en los archivos de texto de una carpeta. Devuelve archivo, línea y contenido.",
    parameters: {
      type: "object",
      properties: {
        patron: { type: "string", description: "Expresión regular de JavaScript." },
        ruta: { type: "string", description: "Carpeta o archivo donde buscar. Por defecto, el workspace." },
        archivos: { type: "string", description: "Filtro de nombre con * como comodín (p. ej. *.md)." },
      },
      required: ["patron"],
      additionalProperties: false,
    },
  },
  descomprimir: {
    name: "descomprimir",
    description:
      `Extrae un .zip, .tar, .tar.gz, .tgz o .gz a una carpeta nueva dentro de ${EXTRACT_DIR.split(path.sep).join("/")} del workspace ` +
      "y devuelve la lista de archivos extraídos. Después léelos con leer_archivo.",
    parameters: {
      type: "object",
      properties: { ruta: { type: "string", description: "Ruta del archivo comprimido." } },
      required: ["ruta"],
      additionalProperties: false,
    },
  },
  buscar_web: {
    name: "buscar_web",
    description: "Busca en internet y devuelve resultados con título, URL y extracto. Úsala para verificar datos cambiantes y citar fuentes.",
    parameters: {
      type: "object",
      properties: { consulta: { type: "string", description: "Consulta de búsqueda." } },
      required: ["consulta"],
      additionalProperties: false,
    },
  },
  leer_url: {
    name: "leer_url",
    description: "Descarga una página web pública, un PDF o una imagen por URL y devuelve su texto (o la imagen para que la veas).",
    parameters: {
      type: "object",
      properties: { url: { type: "string", description: "URL http o https." } },
      required: ["url"],
      additionalProperties: false,
    },
  },
};

function globToRegex(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${esc}$`, "i");
}

async function walk(root: string, recursive: boolean, visit: (abs: string, isDir: boolean, size: number) => boolean | void): Promise<void> {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (visit(abs, true, 0) === false) return;
        if (recursive && !SKIP_DIRS.has(e.name)) stack.push(abs);
      } else if (e.isFile()) {
        let size = 0;
        try {
          size = (await fs.stat(abs)).size;
        } catch {
          /* desapareció */
        }
        if (visit(abs, false, size) === false) return;
      }
    }
  }
}

function human(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

function clip(s: string): string {
  return s.length > MAX_RESULT_CHARS ? `${s.slice(0, MAX_RESULT_CHARS)}\n[… recortado]` : s;
}

export function createToolkit(o: ToolkitOptions): Toolkit {
  const roots: Roots = { workspace: o.workspace, contextDirs: o.contextDirs };
  let wsReal = path.resolve(o.workspace);
  try {
    wsReal = realpathSync(o.workspace);
  } catch {
    /* el workspace aún no existe */
  }
  const reserved = (abs: string) => /^(\.git|\.debate|debate\.json)(\/|$)/.test(path.relative(wsReal, abs).split(path.sep).join("/")) && !abs.includes(`${path.sep}extraidos${path.sep}`);
  const names = ["listar_archivos", "leer_archivo", "buscar_texto", "descomprimir"];
  if (o.allowWeb) {
    if (o.searcher && !o.nativeSearch) names.push("buscar_web");
    names.push("leer_url");
  }
  const defs = names.map((n) => DEFS[n]);

  const handlers: Record<string, (a: any) => Promise<ToolOutput>> = {
    async listar_archivos(a) {
      const dir = resolveReadable(roots, a.ruta || o.workspace);
      const st = await fs.stat(dir);
      if (!st.isDirectory()) return { text: `${displayPath(roots, dir)} es un archivo (${human(st.size)}).` };
      const filter = a.patron ? globToRegex(a.patron) : undefined;
      const lines: string[] = [];
      let truncated = false;
      await walk(dir, a.recursivo !== false, (abs, isDir, size) => {
        const rel = path.relative(dir, abs).split(path.sep).join("/");
        if (reserved(abs)) return;
        if (filter && (isDir || !filter.test(path.basename(abs)))) return;
        if (lines.length >= MAX_LIST) {
          truncated = true;
          return false;
        }
        lines.push(isDir ? `${rel}/` : `${rel}  (${human(size)})`);
      });
      const head = `Contenido de ${displayPath(roots, dir)}${filter ? ` que coincide con ${a.patron}` : ""}:`;
      return { text: `${head}\n${lines.join("\n") || "(vacío)"}${truncated ? `\n[… más de ${MAX_LIST} entradas; filtra con patron o lista una subcarpeta.]` : ""}` };
    },

    async leer_archivo(a) {
      const abs = resolveReadable(roots, a.ruta);
      const r = await readDocument(abs, displayPath(roots, abs), { fromLine: a.desde_linea, lines: a.lineas, pages: a.paginas, vision: o.vision });
      return { text: r.text, images: r.image ? [r.image] : undefined };
    },

    async buscar_texto(a) {
      let re: RegExp;
      try {
        re = new RegExp(a.patron, "i");
      } catch (e: any) {
        return { text: `expresión regular inválida: ${e.message}`, isError: true };
      }
      const start = resolveReadable(roots, a.ruta || o.workspace);
      const filter = a.archivos ? globToRegex(a.archivos) : undefined;
      const hits: string[] = [];
      const files: string[] = [];
      const st = await fs.stat(start);
      if (st.isFile()) files.push(start);
      else
        await walk(start, true, (abs, isDir, size) => {
          if (isDir || size > 5 * 1024 * 1024) return;
          if (reserved(abs)) return;
          if (filter && !filter.test(path.basename(abs))) return;
          files.push(abs);
        });
      for (const f of files) {
        if (hits.length >= MAX_MATCHES) break;
        const buf = await fs.readFile(f).catch(() => undefined);
        if (!buf || looksBinary(buf)) continue;
        const lines = buf.toString("utf8").split(/\r?\n/);
        for (let i = 0; i < lines.length && hits.length < MAX_MATCHES; i++) {
          if (re.test(lines[i])) hits.push(`${displayPath(roots, f)}:${i + 1}: ${lines[i].slice(0, 300)}`);
        }
      }
      return { text: hits.length ? `${hits.join("\n")}${hits.length >= MAX_MATCHES ? "\n[… se alcanzó el máximo de coincidencias]" : ""}` : `Sin coincidencias para /${a.patron}/i (PDF y Word no se buscan aquí: léelos con leer_archivo).` };
    },

    async descomprimir(a) {
      const abs = resolveReadable(roots, a.ruta);
      const r = await extractArchive(abs, path.join(o.workspace, EXTRACT_DIR));
      // Rutas completas, listas para leer_archivo (el archivo puede traer su propia carpeta raíz).
      const list = r.files.slice(0, 300).map((f) => `${displayPath(roots, path.join(r.dest, f.name)).split(path.sep).join("/")}  (${human(f.size)})`);
      return {
        text:
          `Extraído en ${displayPath(roots, r.dest)} (${r.files.length} archivos). Rutas para leer_archivo:\n${list.join("\n")}` +
          (r.files.length > 300 ? `\n[… ${r.files.length - 300} más; usa listar_archivos]` : "") +
          (r.skipped.length ? `\nSe omitieron ${r.skipped.length} entradas con rutas inseguras.` : ""),
      };
    },

    async buscar_web(a) {
      if (!o.searcher) return { text: "la búsqueda web no está configurada", isError: true };
      if (!a.consulta?.trim()) return { text: "falta la consulta", isError: true };
      return { text: await o.searcher.search(String(a.consulta), o.signal) };
    },

    async leer_url(a) {
      const r = await fetchUrl(String(a.url ?? ""), { vision: o.vision, signal: o.signal, fetchImpl: o.fetchImpl, checkUrl: o.checkUrl });
      return { text: r.text, images: r.image ? [r.image] : undefined };
    },
  };

  return {
    defs,
    async run(name, args) {
      if (!names.includes(name)) return { text: `herramienta no disponible: ${name}`, isError: true };
      let parsed: any = args ?? {};
      if (typeof args === "string") {
        try {
          parsed = args.trim() ? JSON.parse(args) : {};
        } catch {
          return { text: "los argumentos no son JSON válido", isError: true };
        }
      }
      try {
        const out = await handlers[name](parsed);
        return { ...out, text: clip(out.text) };
      } catch (err: any) {
        return { text: `error: ${err?.message ?? err}`, isError: true };
      }
    },
  };
}

/** Sección del prompt que explica las herramientas reales de este turno. */
export function toolsPromptSection(o: { defs: ToolDef[]; workspace: string; contextDirs: string[]; webNote?: string }): string {
  if (!o.defs.length) {
    return (
      "\n## Herramientas\n\nEn esta vía no tienes herramientas: no intentes llamar funciones. Trabaja con lo que viene en el mensaje. " +
      "Si algo requiere consultar archivos o la web, márcalo como pendiente de verificar.\n"
    );
  }
  const lines = [
    "",
    "## Herramientas",
    "",
    `Tienes estas herramientas, que se ejecutan de verdad: ${o.defs.map((d) => `\`${d.name}\``).join(", ")}.`,
    `- Workspace del debate: \`${o.workspace}\` (ahí están el plan y la petición del usuario).`,
  ];
  if (o.contextDirs.length) lines.push(`- Carpetas de contexto (solo lectura): ${o.contextDirs.map((d) => `\`${d}\``).join(", ")}. Revísalas antes de opinar sobre su contenido.`);
  if (o.webNote) lines.push(`- ${o.webNote}`);
  lines.push(
    "- Antes de afirmar algo sobre un documento, ábrelo. Cita la ruta y la página o línea de donde sale cada dato.",
    "- Llama las herramientas que necesites; cuando termines de investigar, deja de llamarlas y entrega tu respuesta final con el formato de entrega indicado.",
  );
  return lines.join("\n") + "\n";
}
