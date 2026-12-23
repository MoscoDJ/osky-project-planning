import type { AccessMode, ModelSpec } from "./types.js";
import { getProvider } from "./providers.js";

/**
 * Catálogo de modelos frontera (solo topes de gama) y las vías para usarlos.
 * Actualizado el 23-dic-2026 contra los listados de modelos de Google y DigitalOcean (con las claves
 * del usuario), el catálogo público de OpenRouter y las páginas de cada proveedor. Cada modelo nuevo
 * se probó en vivo por al menos una vía. Los modelos que tienen sucesor se quitan del catálogo y los
 * ajustes guardados que los usan pasan al sucesor (ver SUCCESSORS).
 * Los precios son de la API oficial, en USD por millón de tokens de entrada / salida.
 */

export interface Offering {
  provider: string;
  access: AccessMode;
  /** Id del modelo en ese proveedor. */
  model: string;
  effort?: string;
  params?: Record<string, unknown>;
  /** Nota visible: cuotas, versión distinta, etc. */
  note?: string;
}

export interface CatalogModel {
  id: string;
  label: string;
  vendor: string;
  priceIn: number;
  priceOut: number;
  contextK: number;
  /** false si el modelo no acepta imágenes; sin declarar se asume que sí. */
  vision?: boolean;
  notes?: string;
  offerings: Offering[];
}

export const CATALOG: CatalogModel[] = [
  {
    id: "claude-fable-5.2",
    label: "Claude Fable 5.2",
    vendor: "Anthropic",
    priceIn: 8,
    priceOut: 40,
    contextK: 1000,
    notes: "El modelo más capaz de Anthropic (9-nov-2026). Sucesor de Fable 5.1.",
    offerings: [
      { provider: "claude-code", access: "cli-key", model: "claude-fable-5-2", effort: "high", note: "Claude Code con clave de API: conserva herramientas, búsqueda web y lectura de carpetas de contexto." },
      { provider: "anthropic", access: "api", model: "claude-fable-5-2", effort: "high" },
      { provider: "claude-code", access: "cli-login", model: "claude-fable-5-2", effort: "high", note: "Pro: solo con créditos de uso. Max y Team: con límite semanal propio de Fable; después, créditos de uso." },
      { provider: "openrouter", access: "api", model: "anthropic/claude-fable-5.2", effort: "high" },
      { provider: "digitalocean", access: "api", model: "anthropic-claude-fable-5.2" },
    ],
  },
  {
    id: "claude-opus-5.6",
    label: "Claude Opus 5.6",
    vendor: "Anthropic",
    priceIn: 4,
    priceOut: 20,
    contextK: 1000,
    notes: "Opus actual (21-dic-2026), mismo precio que Opus 5.5; incluido en los límites normales de Pro y Max en Claude Code.",
    offerings: [
      { provider: "claude-code", access: "cli-login", model: "claude-opus-5-6", effort: "high", note: "Incluido en la suscripción Pro/Max." },
      { provider: "claude-code", access: "cli-key", model: "claude-opus-5-6", effort: "high" },
      { provider: "anthropic", access: "api", model: "claude-opus-5-6", effort: "high" },
      { provider: "openrouter", access: "api", model: "anthropic/claude-opus-5.6", effort: "high" },
      { provider: "digitalocean", access: "api", model: "anthropic-claude-opus-5.6" },
    ],
  },
  {
    id: "gpt-6.3-astra",
    label: "GPT-6.3 Astra",
    vendor: "OpenAI",
    priceIn: 8,
    priceOut: 40,
    contextK: 1050,
    notes: "Tope de gama de OpenAI (11-dic-2026). Sucesor de GPT-6 Astra y GPT-6.2 Astra.",
    offerings: [
      { provider: "codex", access: "cli-login", model: "gpt-6.3-astra", effort: "high", note: "Incluido en ChatGPT Plus y Pro. Requiere Codex CLI 0.177.1 o posterior." },
      { provider: "codex", access: "cli-key", model: "gpt-6.3-astra", effort: "high", note: "Requiere Codex CLI 0.177.1 o posterior." },
      { provider: "openai", access: "api", model: "gpt-6.3-astra", effort: "high" },
      { provider: "openrouter", access: "api", model: "openai/gpt-6.3-astra", effort: "high" },
      { provider: "digitalocean", access: "api", model: "openai-gpt-6.3-astra" },
    ],
  },
  {
    id: "gemini-4-carbon",
    label: "Gemini 4 Carbon",
    vendor: "Google",
    priceIn: 4,
    priceOut: 20,
    contextK: 1048,
    notes: "Tope de gama de Google (GA desde el 10-nov-2026). Reemplaza a Gemini 4 Argon, que Google retiró el 15-dic-2026.",
    offerings: [
      { provider: "google", access: "api", model: "gemini-4-carbon", effort: "high" },
      { provider: "openrouter", access: "api", model: "google/gemini-4-carbon", effort: "high" },
      { provider: "gemini-cli", access: "cli-key", model: "gemini-4-carbon", note: "Requiere Gemini CLI 0.60 o posterior. Probado el 23-dic-2026 con la 0.74.1." },
    ],
  },
  {
    id: "gemini-3.1-pro",
    label: "Gemini 3.1 Pro",
    vendor: "Google",
    priceIn: 2,
    priceOut: 12,
    contextK: 1048,
    notes: "Generación anterior a Gemini 4 (preview). Se conserva porque es el Gemini que ofrece Replicate.",
    offerings: [
      { provider: "gemini-cli", access: "cli-key", model: "gemini-3.1-pro-preview", note: "Gemini CLI ya no acepta login con cuenta de Google desde el 18-jun-2026; solo clave." },
      { provider: "google", access: "api", model: "gemini-3.1-pro-preview", effort: "high" },
      { provider: "openrouter", access: "api", model: "google/gemini-3.1-pro-preview", effort: "high" },
      { provider: "replicate", access: "api", model: "google/gemini-3.1-pro" },
    ],
  },
  {
    id: "grok-4.7",
    label: "Grok 4.7",
    vendor: "xAI",
    priceIn: 2,
    priceOut: 6,
    contextK: 500,
    notes: "Sigue siendo el más reciente de xAI al 23-dic-2026 (Grok 5 no ha salido).",
    offerings: [
      { provider: "xai", access: "api", model: "grok-4.7" },
      { provider: "openrouter", access: "api", model: "x-ai/grok-4.7", effort: "high" },
    ],
  },
  {
    id: "kimi-k3.1-pro",
    label: "Kimi K3.1 Pro",
    vendor: "Moonshot AI",
    priceIn: 2,
    priceOut: 10,
    contextK: 1048,
    notes: "Sucesor de Kimi K3 (23-oct-2026), más barato.",
    offerings: [
      { provider: "digitalocean", access: "api", model: "kimi-k3.1-pro" },
      { provider: "moonshot", access: "api", model: "kimi-k3.1-pro" },
      { provider: "openrouter", access: "api", model: "moonshotai/kimi-k3.1-pro" },
    ],
  },
  {
    id: "deepseek-v4-pro",
    label: "DeepSeek V4 Pro",
    vendor: "DeepSeek",
    priceIn: 0.66,
    priceOut: 1.98,
    contextK: 1000,
    vision: false,
    offerings: [
      { provider: "deepseek", access: "api", model: "deepseek-v4-pro" },
      { provider: "openrouter", access: "api", model: "deepseek/deepseek-v4-pro-0813" },
      { provider: "digitalocean", access: "api", model: "deepseek-v4-pro-0813" },
    ],
  },
  {
    id: "qwen4-max",
    label: "Qwen4 Max",
    vendor: "Alibaba",
    priceIn: 1.5,
    priceOut: 4.5,
    contextK: 1000,
    notes: "Tope de gama de Alibaba (GA desde el 16-nov-2026).",
    offerings: [
      { provider: "alibaba", access: "api", model: "qwen4-max" },
      { provider: "openrouter", access: "api", model: "qwen/qwen4-max" },
    ],
  },
  {
    id: "qwen3.8-max",
    label: "Qwen3.8 Max",
    vendor: "Alibaba",
    priceIn: 2,
    priceOut: 6,
    contextK: 1000,
    vision: false,
    notes: "Generación anterior a Qwen4 Max. Se conserva porque DigitalOcean todavía no ofrece Qwen4 Max.",
    offerings: [{ provider: "digitalocean", access: "api", model: "qwen3.8-max" }],
  },
  {
    id: "glm-5.4",
    label: "GLM-5.4",
    vendor: "Z.ai",
    priceIn: 1.4,
    priceOut: 4.4,
    contextK: 1048,
    notes: "Tope de gama de Z.ai (API desde el 2-dic-2026), el primero con visión nativa.",
    offerings: [
      { provider: "zai", access: "api", model: "glm-5.4" },
      { provider: "openrouter", access: "api", model: "z-ai/glm-5.4" },
    ],
  },
  {
    id: "glm-5.3",
    label: "GLM-5.3",
    vendor: "Z.ai",
    priceIn: 1.4,
    priceOut: 4.4,
    contextK: 1000,
    vision: false,
    notes: "Generación anterior a GLM-5.4. Se conserva porque DigitalOcean todavía no ofrece GLM-5.4.",
    offerings: [{ provider: "digitalocean", access: "api", model: "glm-5.3" }],
  },
];

/**
 * Modelos que salieron del catálogo y su sucesor. Los ajustes guardados y las referencias de la CLI
 * que los usan pasan al sucesor por la misma vía; si el sucesor no la ofrece, se dejan como estaban.
 * Los debates ya creados no se tocan: conservan el modelo con el que empezaron.
 */
export const SUCCESSORS: Record<string, string> = {
  "claude-fable-5.1": "claude-fable-5.2",
  "claude-opus-5.5": "claude-opus-5.6",
  "gpt-6-astra": "gpt-6.3-astra",
  "gemini-4-argon": "gemini-4-carbon",
  "kimi-k3": "kimi-k3.1-pro",
  "glm-5.3": "glm-5.4",
  "qwen3.8-max": "qwen4-max",
};

export function getCatalogModel(id: string): CatalogModel | undefined {
  return CATALOG.find((m) => m.id === id);
}

export function offeringKey(o: Pick<Offering, "provider" | "access">): string {
  return `${o.provider}:${o.access}`;
}

/** Referencia compacta "catalogId@provider:access", usada en config.json y en la CLI. */
export function specRef(catalogId: string, o: Pick<Offering, "provider" | "access">): string {
  return `${catalogId}@${offeringKey(o)}`;
}

/** Construye el ModelSpec de una vía del catálogo. */
export function specFromOffering(m: CatalogModel, o: Offering): ModelSpec {
  const p = getProvider(o.provider);
  if (!p) throw new Error(`Proveedor desconocido en el catálogo: ${o.provider}`);
  return {
    adapter: p.adapter,
    provider: o.provider,
    access: o.access,
    model: o.model,
    effort: o.effort,
    params: o.params,
    label: m.label,
    catalogId: m.id,
  };
}

/** Resuelve "catalogId@provider:access" (o solo "catalogId", que toma la primera vía). */
export function resolveSpecRef(ref: string): ModelSpec {
  const [id, via] = ref.split("@");
  const succ = SUCCESSORS[id];
  const own = getCatalogModel(id);
  const offers = (c?: CatalogModel) => !!c && (!via || c.offerings.some((x) => offeringKey(x) === via));
  // Un id retirado (o una vía que ya no tiene) se resuelve con su sucesor.
  const m = offers(own) ? own : succ && offers(getCatalogModel(succ)) ? getCatalogModel(succ) : own;
  if (!m) throw new Error(`Modelo no está en el catálogo: ${id}. Modelos: ${CATALOG.map((c) => c.id).join(", ")}`);
  const o = via ? m.offerings.find((x) => offeringKey(x) === via) : m.offerings[0];
  if (!o) throw new Error(`${m.label} no se ofrece por ${via}. Vías: ${m.offerings.map(offeringKey).join(", ")}`);
  return specFromOffering(m, o);
}

/**
 * Pasa al sucesor una configuración guardada que usa un modelo retirado del catálogo, conservando
 * la vía (proveedor y acceso) y el esfuerzo elegido. Si el sucesor no se ofrece por esa vía, la deja igual.
 */
export function upgradeSpec(spec: ModelSpec): ModelSpec {
  const succId = spec.catalogId ? SUCCESSORS[spec.catalogId] : undefined;
  const succ = succId ? getCatalogModel(succId) : undefined;
  const o = succ?.offerings.find((x) => x.provider === spec.provider && x.access === spec.access);
  if (!succ || !o) return spec;
  const next = specFromOffering(succ, o);
  return { ...next, effort: spec.effort ?? next.effort, params: spec.params ?? next.params };
}

/** Estimación grosera del costo de un turno con API, para mostrar en la interfaz. */
export function estimateTurnCostUsd(m: CatalogModel, inputTokens = 60000, outputTokens = 12000): number {
  return (inputTokens * m.priceIn + outputTokens * m.priceOut) / 1e6;
}
