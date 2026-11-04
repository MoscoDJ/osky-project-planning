import { realpathSync } from "node:fs";
import path from "node:path";

/** Carpeta del workspace donde `descomprimir` deja lo extraído. */
export const EXTRACT_DIR = path.join(".debate", "extraidos");

export interface Roots {
  workspace: string;
  contextDirs: string[];
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resuelve una ruta pedida por un modelo y verifica que quede dentro del workspace o de una
 * carpeta de contexto. Dentro del workspace se ocultan el historial de git, el estado del
 * debate y los registros de turnos, que revelarían la identidad de los participantes; lo
 * extraído con `descomprimir` sí es legible.
 */
export function resolveReadable(roots: Roots, requested: string): string {
  if (!requested || typeof requested !== "string") throw new Error("falta la ruta");
  const abs = path.isAbsolute(requested) ? requested : path.resolve(roots.workspace, requested);
  const target = real(abs);
  const ws = real(roots.workspace);
  if (inside(target, ws)) {
    const rel = path.relative(ws, target).split(path.sep);
    const extracted = inside(target, path.join(ws, EXTRACT_DIR));
    if (!extracted && (rel[0] === ".git" || rel[0] === ".debate" || rel[0] === "debate.json")) {
      throw new Error(`ruta reservada del sistema de debate: ${requested}`);
    }
    return target;
  }
  for (const d of roots.contextDirs) {
    if (inside(target, real(d))) return target;
  }
  throw new Error(`ruta fuera del workspace y de las carpetas de contexto: ${requested}`);
}

/** Une una ruta de una entrada de archivo comprimido a su destino sin permitir que se salga. */
export function safeJoin(destDir: string, entryName: string): string | undefined {
  const clean = entryName.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!clean || clean.split("/").some((seg) => seg === "..")) return undefined;
  const out = path.resolve(destDir, clean);
  return inside(out, destDir) ? out : undefined;
}

/** Ruta corta para mostrar al modelo: relativa al workspace si cae dentro, absoluta si no. */
export function displayPath(roots: Roots, abs: string): string {
  const rel = path.relative(real(roots.workspace), abs);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : abs;
}
