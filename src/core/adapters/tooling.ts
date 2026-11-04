import { CATALOG } from "../catalog.js";
import { extractJson } from "../fsutil.js";
import { INLINE_ACTA_MARKER, INLINE_END_MARKER } from "../prompts.js";
import { validateActa } from "../schema.js";
import { createToolkit, toolsPromptSection, type Toolkit, type ToolOutput } from "../tools/toolkit.js";
import { resolveSearcher, type WebSearchBackend } from "../tools/websearch.js";
import { inlineSystemPrompt } from "./inline.js";
import type { SecretResolver, TurnRequest } from "./types.js";

/** Opciones de herramientas comunes a los adaptadores por API. */
export interface ToolingOptions {
  /** Buscador para `buscar_web` (por defecto "auto": el primero con clave). */
  webSearch?: WebSearchBackend;
  /** false desactiva las herramientas (vuelve al modo de solo texto). */
  tools?: boolean;
}

/** Máximo de rondas de herramientas por turno antes de exigir la respuesta final. */
export const MAX_TOOL_ROUNDS = 25;

/** ¿Acepta imágenes el modelo? Los del catálogo lo declaran; los personalizados se asumen con visión. */
export function modelHasVision(req: TurnRequest): boolean {
  const m = CATALOG.find((c) => c.id === req.spec.catalogId);
  return m?.vision !== false;
}

export interface TurnTooling {
  toolkit?: Toolkit;
  /** Prompt de sistema con la sección de herramientas reales. */
  system: string;
  /** Prompt de sistema para reintentar sin herramientas si el proveedor no las acepta. */
  systemNoTools: string;
}

export function turnTooling(req: TurnRequest, secrets: SecretResolver, opts: ToolingOptions, extra: { nativeSearch?: boolean; fetchImpl?: typeof fetch } = {}): TurnTooling {
  const base = inlineSystemPrompt(req);
  const systemNoTools = base + toolsPromptSection({ defs: [], workspace: req.workspace, contextDirs: req.contextDirs });
  if (opts.tools === false) return { system: systemNoTools, systemNoTools };
  const searcher = req.allowWeb ? resolveSearcher(opts.webSearch, secrets, extra.fetchImpl) : undefined;
  const toolkit = createToolkit({
    workspace: req.workspace,
    contextDirs: req.contextDirs,
    allowWeb: req.allowWeb,
    vision: modelHasVision(req),
    searcher,
    nativeSearch: extra.nativeSearch,
    signal: req.signal,
    fetchImpl: extra.fetchImpl,
  });
  let webNote: string | undefined;
  if (req.allowWeb) {
    if (extra.nativeSearch) webNote = "Búsqueda web: tienes la búsqueda propia del proveedor, y `leer_url` para abrir páginas.";
    else if (!searcher) webNote = "Búsqueda web: no hay buscador configurado en la app; solo puedes abrir URLs concretas con `leer_url`.";
    else webNote = "Investiga en internet con `buscar_web` y abre las fuentes con `leer_url` antes de citarlas.";
  }
  const system = base + toolsPromptSection({ defs: toolkit.defs, workspace: req.workspace, contextDirs: req.contextDirs, webNote });
  return { toolkit, system, systemNoTools };
}

/** Resumen de una llamada para el registro y la interfaz. */
export function toolEventText(name: string, args: unknown, out?: ToolOutput): string {
  let a = typeof args === "string" ? args : JSON.stringify(args ?? {});
  if (a.length > 140) a = `${a.slice(0, 140)}…`;
  return `${name} ${a}${out?.isError ? " → error" : ""}`;
}

/** Máximo de rondas de corrección del acta antes de dar el turno por fallido. */
export const MAX_ACTA_REPAIRS = 2;

/**
 * Si el acta de un participante no cumple el schema, el mensaje que pide solo el acta corregida.
 * Corregirla en la misma conversación evita repetir todo el turno (herramientas y plan) por un
 * campo mal nombrado.
 */
export function actaRepairPrompt(acta: unknown): string | undefined {
  const v = validateActa(acta);
  if (v.ok) return undefined;
  const errors = acta === undefined ? ["no encontré el acta entre los marcadores"] : (v.errors ?? []);
  return [
    "El plan quedó bien, pero el acta no cumple el schema:",
    ...errors.slice(0, 20).map((e) => `- ${e}`),
    "",
    `Devuelve únicamente el acta corregida y completa, entre ${INLINE_ACTA_MARKER} y ${INLINE_END_MARKER}, sin repetir el plan. ` +
      "Usa exactamente las propiedades del schema, sin propiedades adicionales y con todas las obligatorias.",
  ].join("\n");
}

/** Acta de una respuesta de corrección: lo que venga tras el marcador o, si no, el primer JSON. */
export function parseRepairedActa(text: string): unknown {
  const i = text.indexOf(INLINE_ACTA_MARKER);
  const body = i >= 0 ? text.slice(i + INLINE_ACTA_MARKER.length) : text;
  const end = body.indexOf(INLINE_END_MARKER);
  return extractJson(end >= 0 ? body.slice(0, end) : body);
}
