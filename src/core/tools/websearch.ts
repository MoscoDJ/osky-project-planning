import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { SecretResolver } from "../adapters/types.js";
import { htmlToText, IMAGE_MIME, MAX_IMAGE_BYTES, pdfText, type DocResult } from "./documents.js";

/** Buscadores que la app usa para dar búsqueda web a los modelos que van por API. */
export type WebSearchBackend = "auto" | "gemini" | "brave" | "tavily" | "none";

export interface SearchProviderDef {
  id: Exclude<WebSearchBackend, "auto" | "none">;
  label: string;
  keyEnv: string;
  keyUrl: string;
  notes: string;
}

export const SEARCH_PROVIDERS: SearchProviderDef[] = [
  {
    id: "brave",
    label: "Brave Search API",
    keyEnv: "BRAVE_SEARCH_API_KEY",
    keyUrl: "https://api-dashboard.search.brave.com/app/keys",
    notes: "Resultados web directos (título, URL y extracto).",
  },
  {
    id: "tavily",
    label: "Tavily",
    keyEnv: "TAVILY_API_KEY",
    keyUrl: "https://app.tavily.com/home",
    notes: "Búsqueda pensada para agentes; devuelve extractos de contenido.",
  },
  {
    id: "gemini",
    label: "Google Search vía Gemini",
    keyEnv: "GEMINI_API_KEY",
    keyUrl: "https://aistudio.google.com/apikey",
    notes: "Usa la misma clave de Gemini: un modelo Flash busca en Google y resume con sus fuentes. Se cobra en la cuenta de Gemini.",
  },
];

/** Modelo rápido que hace la búsqueda con Google Search como herramienta. */
export const GEMINI_SEARCH_MODEL = "gemini-flash-latest";

export interface WebSearcher {
  id: SearchProviderDef["id"];
  label: string;
  search(query: string, signal?: AbortSignal): Promise<string>;
}

export function resolveSearcher(backend: WebSearchBackend | undefined, secrets: SecretResolver, fetchImpl: typeof fetch = fetch): WebSearcher | undefined {
  const b = backend ?? "auto";
  if (b === "none") return undefined;
  const order: SearchProviderDef["id"][] = b === "auto" ? ["brave", "tavily", "gemini"] : [b];
  for (const id of order) {
    const def = SEARCH_PROVIDERS.find((p) => p.id === id)!;
    const key = secrets(def.keyEnv);
    if (!key) continue;
    return { id, label: def.label, search: (q, signal) => SEARCHERS[id](q, key, fetchImpl, signal) };
  }
  return undefined;
}

type SearchFn = (q: string, key: string, fetchImpl: typeof fetch, signal?: AbortSignal) => Promise<string>;

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const t = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, t]) : t;
}

const SEARCHERS: Record<SearchProviderDef["id"], SearchFn> = {
  async brave(q, key, fetchImpl, signal) {
    const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=8`;
    const r = await fetchImpl(url, { headers: { Accept: "application/json", "X-Subscription-Token": key }, signal: withTimeout(signal, 30000) });
    if (!r.ok) throw new Error(`Brave HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const j: any = await r.json();
    const items: any[] = j.web?.results ?? [];
    if (!items.length) return `Sin resultados para «${q}».`;
    return items
      .map((it, i) => `${i + 1}. ${it.title}\n   ${it.url}\n   ${htmlToText(String(it.description ?? "")).replace(/\s+/g, " ")}`)
      .join("\n\n");
  },
  async tavily(q, key, fetchImpl, signal) {
    const r = await fetchImpl("https://api.tavily.com/search", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query: q, max_results: 8, search_depth: "basic" }),
      signal: withTimeout(signal, 30000),
    });
    if (!r.ok) throw new Error(`Tavily HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const j: any = await r.json();
    const items: any[] = j.results ?? [];
    if (!items.length) return `Sin resultados para «${q}».`;
    return items.map((it, i) => `${i + 1}. ${it.title}\n   ${it.url}\n   ${String(it.content ?? "").replace(/\s+/g, " ").slice(0, 600)}`).join("\n\n");
  },
  async gemini(q, key, fetchImpl, signal) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_SEARCH_MODEL}:generateContent`;
    const prompt =
      `Busca en la web: ${q}\n\n` +
      "Devuelve los hallazgos relevantes como lista numerada. Para cada fuente: título, qué dice (datos concretos, fechas, cifras) " +
      "y de qué sitio viene. No opines ni completes con conocimiento propio: solo lo que dicen las fuentes encontradas.";
    const r = await fetchImpl(url, {
      method: "POST",
      headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], tools: [{ google_search: {} }] }),
      signal: withTimeout(signal, 90000),
    });
    if (!r.ok) throw new Error(`Gemini HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const j: any = await r.json();
    const cand = j.candidates?.[0];
    const text = (cand?.content?.parts ?? []).map((p: any) => p.text ?? "").join("").trim();
    const chunks: any[] = cand?.groundingMetadata?.groundingChunks ?? [];
    const sources = chunks
      .map((c) => c.web)
      .filter(Boolean)
      .map((w: any, i: number) => `[${i + 1}] ${w.title ?? "fuente"}: ${w.uri}`);
    return `${text || `Sin resultados para «${q}».`}${sources.length ? `\n\nFuentes (los enlaces redirigen a la página original; ábrelos con leer_url):\n${sources.join("\n")}` : ""}`;
  },
};

function isPrivateIp(ip: string): boolean {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v === "::1" || v === "::") return true;
    if (v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80")) return true;
    const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return mapped ? isPrivateIp(mapped[1]) : false;
  }
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** Rechaza direcciones locales y privadas: un modelo no debe poder sondear la red del usuario. */
export async function assertPublicUrl(raw: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`URL inválida: ${raw}`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("solo se admiten URLs http y https");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) throw new Error("no se permiten direcciones locales");
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (addrs.some((a) => isPrivateIp(a.address))) throw new Error("no se permiten direcciones de red privada");
  return u;
}

const MAX_PAGE_BYTES = 8 * 1024 * 1024;

/** Descarga una página o archivo público y lo convierte a texto (HTML, PDF, texto) o imagen. */
export async function fetchUrl(raw: string, opts: { vision: boolean; signal?: AbortSignal; fetchImpl?: typeof fetch; checkUrl?: (u: string) => Promise<URL> }): Promise<DocResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const check = opts.checkUrl ?? assertPublicUrl;
  let url = (await check(raw)).toString();
  let res: Response | undefined;
  for (let hop = 0; hop < 6; hop++) {
    res = await fetchImpl(url, {
      redirect: "manual",
      headers: { "User-Agent": "Mozilla/5.0 (compatible; OskyProjectPlanning/1.0)", Accept: "text/html,application/pdf,text/plain,*/*;q=0.8" },
      signal: withTimeout(opts.signal, 45000),
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      url = (await check(new URL(res.headers.get("location")!, url).toString())).toString();
      continue;
    }
    break;
  }
  if (!res) throw new Error("sin respuesta");
  if (!res.ok) throw new Error(`HTTP ${res.status} al abrir ${url}`);
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > MAX_PAGE_BYTES) throw new Error(`el recurso pesa ${(len / 1048576).toFixed(1)} MB; el límite es 8 MB`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length > MAX_PAGE_BYTES) throw new Error("el recurso supera 8 MB");
  const ctype = (res.headers.get("content-type") ?? "").toLowerCase();
  const ext = new URL(url).pathname.toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? "";

  if (ctype.startsWith("image/") || IMAGE_MIME[ext]) {
    const mime = ctype.startsWith("image/") ? ctype.split(";")[0] : IMAGE_MIME[ext];
    if (!opts.vision) return { text: `${url} es una imagen y este modelo no admite visión.` };
    if (!Object.values(IMAGE_MIME).includes(mime)) return { text: `${url} es una imagen ${mime}, formato no admitido (usa PNG, JPEG, GIF o WebP).` };
    if (buf.length > MAX_IMAGE_BYTES) throw new Error("la imagen supera 5 MB");
    return { text: `Imagen de ${url} adjunta para que la veas.`, image: { mime, data: Buffer.from(buf).toString("base64"), label: url } };
  }
  let text: string;
  if (ctype.includes("pdf") || ext === ".pdf") text = await pdfText(buf);
  else {
    const body = Buffer.from(buf).toString("utf8");
    const isHtml = ctype.includes("html") || /^\s*<(!doctype|html)/i.test(body);
    text = isHtml ? htmlToText(body) : body;
    if (isHtml && text.length < 600 && body.length > 5000) {
      text += "\n\n[La página casi no tiene texto en el HTML: probablemente se arma con JavaScript. Busca otra fuente con buscar_web.]";
    }
  }
  const max = 50_000;
  if (text.length > max) text = `${text.slice(0, max)}\n\n[… recortado: ${text.length - max} caracteres más.]`;
  return { text: `Contenido de ${url}:\n\n${text}` };
}
