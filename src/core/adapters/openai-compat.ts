import type { AdapterEvent } from "../types.js";
import { extractJson } from "../fsutil.js";
import { getProvider } from "../providers.js";
import type { ImagePart } from "../tools/documents.js";
import { httpHint, parseInlineOutput, readSse } from "./inline.js";
import { actaRepairPrompt, MAX_ACTA_REPAIRS, MAX_TOOL_ROUNDS, parseRepairedActa, toolEventText, turnTooling, type ToolingOptions } from "./tooling.js";
import { envSecrets, rawLogger, tail, type Adapter, type SecretResolver, type TurnRequest, type TurnResult } from "./types.js";

export interface OpenAICompatOptions extends ToolingOptions {
  secrets?: SecretResolver;
  fetchImpl?: typeof fetch;
  /** Sobrescribe la URL base de un proveedor (pruebas o proveedores personalizados). */
  baseUrls?: Record<string, string>;
}

interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  [extra: string]: unknown;
}

interface Completion {
  content: string;
  toolCalls: ToolCall[];
  /** Razonamiento que algunos proveedores exigen devolver junto con las llamadas (DeepSeek, Kimi). */
  reasoning?: string;
  reasoningDetails?: unknown[];
  /** Campos propios del proveedor en el mensaje (p. ej. la firma de pensamiento de Gemini). */
  extra?: unknown;
  finish?: string;
  model?: string;
  usage?: unknown;
}

type RequestResult = { ok: true; c: Completion } | { ok: false; status?: number; body?: string; error: string };

/**
 * Cualquier API compatible con OpenAI Chat Completions: OpenAI, OpenRouter, DigitalOcean,
 * Google (endpoint compatible), xAI, Moonshot, DeepSeek, Alibaba, Z.ai…
 * Recibe el plan completo en el prompt y devuelve el documento completo más el acta entre
 * marcadores. Antes de eso puede usar las herramientas de la app (archivos de contexto,
 * documentos, imágenes, archivos comprimidos y búsqueda web) en un ciclo de llamadas.
 */
export class OpenAICompatAdapter implements Adapter {
  readonly id = "openai-compat" as const;
  readonly editsFiles = false;
  readonly supportsResume = false;
  private secrets: SecretResolver;
  private fetchImpl: typeof fetch;
  private baseUrls: Record<string, string>;
  private tooling: ToolingOptions;

  constructor(opts: OpenAICompatOptions = {}) {
    this.secrets = opts.secrets ?? envSecrets;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.baseUrls = opts.baseUrls ?? {};
    this.tooling = { webSearch: opts.webSearch, tools: opts.tools };
  }

  async runTurn(req: TurnRequest, onEvent: (e: AdapterEvent) => void): Promise<TurnResult> {
    const log = rawLogger(req.logFile);
    const providerId = req.spec.provider ?? "digitalocean";
    const provider = getProvider(providerId);
    const baseUrl = (this.baseUrls[providerId] ?? provider?.baseUrl ?? "").replace(/\/$/, "");
    if (!baseUrl) return { ok: false, error: `proveedor desconocido o sin URL: ${providerId}`, modelsReported: [], text: "" };
    const keyEnv = provider?.keyEnv ?? "OPENAI_API_KEY";
    const key = this.secrets(keyEnv);
    if (!key) return { ok: false, error: `falta la clave de ${provider?.label ?? providerId} (${keyEnv})`, modelsReported: [], text: "" };

    // En OpenRouter, si la app no tiene buscador propio, se usa el plugin web del proveedor.
    const usePlugin = req.allowWeb && providerId === "openrouter" && !this.hasSearcher();
    const tooling = turnTooling(req, this.secrets, this.tooling, { nativeSearch: usePlugin, fetchImpl: this.fetchImpl });
    let useTools = !!tooling.toolkit;

    const base: Record<string, unknown> = { model: req.spec.model, stream: true, stream_options: { include_usage: true } };
    if (req.spec.effort) {
      if (providerId === "openrouter") base.reasoning = { effort: req.spec.effort };
      else if (providerId === "openai" || providerId === "google" || providerId === "xai") base.reasoning_effort = req.spec.effort;
    }
    if (usePlugin) base.plugins = [{ id: "web" }];
    Object.assign(base, req.spec.params ?? {});

    const headers: Record<string, string> = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
    if (providerId === "openrouter") {
      headers["HTTP-Referer"] = "https://github.com/MoscoDJ/osky-project-planning";
      headers["X-Title"] = "Osky Project Planning";
    }

    const messages: any[] = [
      { role: "system", content: tooling.system },
      { role: "user", content: req.prompt },
    ];
    log(JSON.stringify({ type: "request", provider: providerId, model: req.spec.model, promptChars: req.prompt.length, tools: tooling.toolkit?.defs.map((d) => d.name) ?? [] }));
    onEvent({ type: "status", text: `${provider?.label ?? providerId} · ${req.spec.model}` });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), req.timeoutMs);
    req.signal?.addEventListener("abort", () => controller.abort(), { once: true });

    let allText = "";
    let finalText = "";
    let modelReported: string | undefined;
    let usage: unknown;
    let malformed = 0;
    let imagesStripped = false;
    try {
      for (let round = 0; ; round++) {
        const last = round >= MAX_TOOL_ROUNDS;
        const body: Record<string, unknown> = { ...base, messages };
        if (useTools && tooling.toolkit) {
          body.tools = tooling.toolkit.defs.map((d) => ({ type: "function", function: { name: d.name, description: d.description, parameters: d.parameters } }));
          if (last) body.tool_choice = "none";
        }
        const r = await this.request(providerId, `${baseUrl}/chat/completions`, headers, body, controller.signal, log, (t) => {
          allText += t;
          onEvent({ type: "text", text: t });
        });
        if (!r.ok) {
          // Proveedores o modelos sin soporte de herramientas: se reintenta en modo de solo texto.
          if (useTools && round === 0 && r.status === 400 && /tool|function/i.test(r.body ?? "")) {
            log(JSON.stringify({ type: "tools_unsupported", body: tail(r.body ?? "", 500) }));
            onEvent({ type: "status", text: "el proveedor no acepta herramientas; sigo sin ellas" });
            useTools = false;
            messages[0].content = tooling.systemNoTools;
            continue;
          }
          // Modelos sin visión: se quitan las imágenes y se avisa al modelo.
          if (!imagesStripped && r.status === 400 && stripImages(messages)) {
            imagesStripped = true;
            log(JSON.stringify({ type: "images_rejected", body: tail(r.body ?? "", 500) }));
            continue;
          }
          return { ok: false, error: r.error, modelsReported: [], text: allText };
        }
        const c = r.c;
        if (c.model) modelReported = c.model;
        if (c.usage) usage = c.usage;

        if (/MALFORMED_FUNCTION_CALL/i.test(c.finish ?? "") && malformed < 2 && !last) {
          malformed++;
          log(JSON.stringify({ type: "malformed_call", finish: c.finish }));
          messages.push({
            role: "user",
            content: "Tu última llamada a herramienta salió mal formada. Vuelve a intentarla con argumentos JSON válidos o, si ya terminaste, entrega tu respuesta final.",
          });
          continue;
        }

        if (useTools && tooling.toolkit && c.toolCalls.length && !last) {
          const assistant: any = { role: "assistant", content: c.content || null, tool_calls: c.toolCalls };
          if (c.reasoning) assistant.reasoning_content = c.reasoning;
          if (c.reasoningDetails?.length) assistant.reasoning_details = c.reasoningDetails;
          if (c.extra) assistant.extra_content = c.extra;
          messages.push(assistant);
          const images: ImagePart[] = [];
          for (const tc of c.toolCalls) {
            onEvent({ type: "tool", text: toolEventText(tc.function.name, tc.function.arguments) });
            const out = await tooling.toolkit.run(tc.function.name, tc.function.arguments);
            log(JSON.stringify({ type: "tool_call", name: tc.function.name, args: tail(tc.function.arguments, 1000), isError: !!out.isError, chars: out.text.length, preview: out.text.slice(0, 400) }));
            if (out.isError) onEvent({ type: "tool", text: toolEventText(tc.function.name, tc.function.arguments, out) });
            messages.push({ role: "tool", tool_call_id: tc.id, content: out.text });
            if (out.images) images.push(...out.images);
          }
          if (images.length && !imagesStripped) {
            messages.push({
              role: "user",
              content: [
                { type: "text", text: `Imágenes pedidas con las herramientas: ${images.map((i) => i.label).join(", ")}.` },
                ...images.map((i) => ({ type: "image_url", image_url: { url: `data:${i.mime};base64,${i.data}` } })),
              ],
            });
          }
          continue;
        }
        finalText = c.content;
        break;
      }
    } catch (err: any) {
      const aborted = controller.signal.aborted;
      return { ok: false, error: aborted ? `${providerId}: timeout o cancelación tras ${req.timeoutMs} ms` : `${providerId}: ${err?.message ?? err}`, modelsReported: [], text: allText };
    } finally {
      clearTimeout(timer);
    }
    log(JSON.stringify({ type: "final_text", chars: finalText.length, text: finalText }));

    const modelsReported = modelReported ? [normalizeReportedModel(providerId, modelReported)] : [];
    if (modelReported) onEvent({ type: "model", model: modelReported });
    if (usage) onEvent({ type: "usage", data: usage });

    const parsed = parseInlineOutput(finalText, req.role);
    if (!parsed.fullDocument) {
      return { ok: false, error: `${providerId}: la respuesta no contiene el documento entre marcadores`, modelsReported, text: finalText || allText };
    }

    // Acta con errores de formato: se pide solo el acta corregida en la misma conversación.
    let acta = parsed.acta;
    if (req.role === "participant") {
      let lastReply = finalText;
      for (let i = 0; i < MAX_ACTA_REPAIRS; i++) {
        const fix = actaRepairPrompt(acta);
        if (!fix) break;
        log(JSON.stringify({ type: "acta_repair", attempt: i + 1, prompt: fix }));
        onEvent({ type: "status", text: "corrigiendo el formato del acta" });
        messages.push({ role: "assistant", content: lastReply }, { role: "user", content: fix });
        const body: Record<string, unknown> = { ...base, messages };
        if (useTools && tooling.toolkit) {
          body.tools = tooling.toolkit.defs.map((d) => ({ type: "function", function: { name: d.name, description: d.description, parameters: d.parameters } }));
          body.tool_choice = "none";
        }
        const r = await this.request(providerId, `${baseUrl}/chat/completions`, headers, body, req.signal ?? new AbortController().signal, log, () => undefined).catch(
          (err: any): { ok: false; error: string } => ({ ok: false, error: String(err?.message ?? err) }),
        );
        if (!r.ok) break;
        lastReply = r.c.content;
        log(JSON.stringify({ type: "acta_repair_reply", chars: lastReply.length, text: lastReply }));
        acta = parseRepairedActa(lastReply) ?? acta;
      }
    }
    return { ok: true, modelsReported, text: finalText, fullDocument: parsed.fullDocument, acta, usage };
  }

  private hasSearcher(): boolean {
    return this.tooling.webSearch !== "none" && ["BRAVE_SEARCH_API_KEY", "TAVILY_API_KEY", "GEMINI_API_KEY"].some((k) => !!this.secrets(k));
  }

  /** Una petición de Chat Completions (streaming o no) con las llamadas a herramientas reensambladas. */
  private async request(
    label: string,
    url: string,
    headers: Record<string, string>,
    body: Record<string, unknown>,
    signal: AbortSignal,
    log: (l: string) => void,
    onText: (t: string) => void,
  ): Promise<RequestResult> {
    const res = await this.fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body), signal });
    if (!res.ok) {
      const errBody = await res.text();
      log(JSON.stringify({ type: "http_error", status: res.status, body: errBody.slice(0, 2000) }));
      return { ok: false, status: res.status, body: errBody, error: `${label}: HTTP ${res.status}${httpHint(res.status)}: ${tail(errBody, 300)}` };
    }
    const c: Completion = { content: "", toolCalls: [] };
    const ctype = res.headers.get("content-type") ?? "";
    if (ctype.includes("text/event-stream") && res.body) {
      let streamError: string | undefined;
      const slots: ToolCall[] = [];
      await readSse(res.body, (payload) => {
        if (payload === "[DONE]") return;
        const chunk = extractJson<any>(payload);
        if (!chunk) return;
        const choice = chunk.choices?.[0];
        const delta = choice?.delta ?? {};
        // Se registran solo los eventos sin texto (metadatos, uso, llamadas, errores); el texto va al final.
        if (!delta.content) log(payload);
        if (chunk.error) streamError = chunk.error.message ?? JSON.stringify(chunk.error);
        if (chunk.model) c.model = chunk.model;
        if (chunk.usage) c.usage = chunk.usage;
        if (choice?.finish_reason) c.finish = choice.finish_reason;
        if (typeof delta.content === "string" && delta.content) {
          c.content += delta.content;
          onText(delta.content);
        }
        const reasoning = delta.reasoning_content ?? (typeof delta.reasoning === "string" ? delta.reasoning : undefined);
        if (typeof reasoning === "string") c.reasoning = (c.reasoning ?? "") + reasoning;
        if (Array.isArray(delta.reasoning_details)) (c.reasoningDetails ??= []).push(...delta.reasoning_details);
        if (delta.extra_content) c.extra = delta.extra_content;
        for (const tc of delta.tool_calls ?? []) {
          const i = typeof tc.index === "number" ? tc.index : slots.length;
          const slot = (slots[i] ??= { id: "", type: "function", function: { name: "", arguments: "" } });
          if (tc.id) slot.id = tc.id;
          if (tc.function?.name && !slot.function.name) slot.function.name = tc.function.name;
          if (typeof tc.function?.arguments === "string") slot.function.arguments += tc.function.arguments;
          else if (tc.function?.arguments && typeof tc.function.arguments === "object") slot.function.arguments = JSON.stringify(tc.function.arguments);
          if (tc.extra_content) slot.extra_content = tc.extra_content;
        }
      });
      if (streamError) return { ok: false, error: `${label}: ${streamError}` };
      c.toolCalls = slots.filter(Boolean).map((s, i) => ({ ...s, id: s.id || `call_${Date.now()}_${i}` }));
    } else {
      const raw = await res.text();
      log(raw.slice(0, 20000));
      const d = extractJson<any>(raw);
      if (!d) return { ok: false, error: `${label}: respuesta no JSON: ${tail(raw, 300)}` };
      const msg = d.choices?.[0]?.message ?? {};
      c.model = d.model;
      c.usage = d.usage;
      c.finish = d.choices?.[0]?.finish_reason;
      c.content = typeof msg.content === "string" ? msg.content : "";
      c.reasoning = msg.reasoning_content;
      c.reasoningDetails = msg.reasoning_details;
      c.extra = msg.extra_content;
      c.toolCalls = (msg.tool_calls ?? []).map((tc: any, i: number) => ({
        ...tc,
        id: tc.id || `call_${Date.now()}_${i}`,
        type: "function",
        function: { name: tc.function?.name ?? "", arguments: typeof tc.function?.arguments === "string" ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {}) },
      }));
      if (c.content) onText(c.content);
    }
    return { ok: true, c };
  }
}

/** Reemplaza las imágenes de los mensajes por una nota; true si había alguna. */
function stripImages(messages: any[]): boolean {
  let found = false;
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    const parts = m.content.filter((p: any) => p.type !== "image_url");
    if (parts.length !== m.content.length) {
      found = true;
      m.content = [...parts, { type: "text", text: "(Las imágenes no se pudieron enviar: este modelo no admite visión.)" }];
    }
  }
  return found;
}

/**
 * Algunos proveedores reportan el modelo con prefijos o fechas. Se conserva tal cual,
 * salvo prefijos conocidos, para que la verificación de identidad compare lo comparable.
 */
function normalizeReportedModel(provider: string, m: string): string {
  if (provider === "google") return m.replace(/^models\//, "");
  return m;
}

/** Alias heredado: el adaptador de Kimi era un OpenAI-compatible sobre DigitalOcean. */
export { OpenAICompatAdapter as KimiAdapter };
export { parseInlineOutput as parseKimiOutput } from "./inline.js";
