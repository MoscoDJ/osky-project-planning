import Anthropic from "@anthropic-ai/sdk";
import type { AdapterEvent } from "../types.js";
import { parseInlineOutput } from "./inline.js";
import { actaRepairPrompt, MAX_ACTA_REPAIRS, MAX_TOOL_ROUNDS, parseRepairedActa, toolEventText, turnTooling, type ToolingOptions } from "./tooling.js";
import { envSecrets, rawLogger, tail, type Adapter, type SecretResolver, type TurnRequest, type TurnResult } from "./types.js";

export interface AnthropicAdapterOptions extends ToolingOptions {
  secrets?: SecretResolver;
  /** Para pruebas: fábrica del cliente. */
  clientFactory?: (apiKey: string, timeoutMs: number) => Anthropic;
}

/**
 * API oficial de Anthropic con el SDK de TypeScript. El plan va en el mensaje y vuelve completo
 * entre marcadores. Usa streaming (salidas largas), el esfuerzo del spec en `output_config.effort`,
 * la búsqueda web del servidor si el debate la permite y las herramientas de la app (carpetas de
 * contexto, documentos, imágenes, archivos comprimidos y lectura de URLs) como herramientas cliente.
 *
 * No activa los `fallbacks` del servidor a propósito: el sistema verifica la identidad del modelo
 * en cada turno y la sustitución la decide el motor (reintento y luego el sustituto configurado).
 */
export class AnthropicAdapter implements Adapter {
  readonly id = "anthropic" as const;
  readonly editsFiles = false;
  readonly supportsResume = false;
  private secrets: SecretResolver;
  private clientFactory: (apiKey: string, timeoutMs: number) => Anthropic;
  private tooling: ToolingOptions;

  constructor(opts: AnthropicAdapterOptions = {}) {
    this.secrets = opts.secrets ?? envSecrets;
    this.tooling = { webSearch: opts.webSearch, tools: opts.tools };
    this.clientFactory = opts.clientFactory ?? ((apiKey, timeoutMs) => new Anthropic({ apiKey, timeout: timeoutMs, maxRetries: 2 }));
  }

  async runTurn(req: TurnRequest, onEvent: (e: AdapterEvent) => void): Promise<TurnResult> {
    const log = rawLogger(req.logFile);
    const key = this.secrets("ANTHROPIC_API_KEY");
    if (!key) return { ok: false, error: "falta la clave de la API de Anthropic (ANTHROPIC_API_KEY)", modelsReported: [], text: "" };
    const client = this.clientFactory(key, req.timeoutMs);
    const model = req.spec.model;

    const tools: any[] = [];
    const serverSearch = req.allowWeb;
    if (serverSearch) {
      // La variante con filtrado dinámico requiere Opus 4.6+/Sonnet 4.6+; para el resto, la básica.
      const dynamic = /^claude-(opus|sonnet)-(4-[6-9]|5)/.test(model);
      tools.push({ type: dynamic ? "web_search_20260209" : "web_search_20250305", name: "web_search", max_uses: 8 });
    }
    const tooling = turnTooling(req, this.secrets, this.tooling, { nativeSearch: serverSearch });
    for (const d of tooling.toolkit?.defs ?? []) tools.push({ name: d.name, description: d.description, input_schema: d.parameters });

    const messages: Anthropic.MessageParam[] = [{ role: "user", content: req.prompt }];
    let text = "";
    let finalText = "";
    const models = new Set<string>();
    let usage: unknown;
    onEvent({ type: "status", text: `Anthropic API · ${model}` });
    log(JSON.stringify({ type: "request", model, promptChars: req.prompt.length, web: serverSearch, tools: tools.map((t) => t.name) }));

    try {
      // Las búsquedas del servidor pueden pausar el turno (pause_turn) y las herramientas cliente
      // lo detienen (tool_use); en ambos casos se continúa con el mismo historial.
      for (let i = 0; i < MAX_TOOL_ROUNDS + 6; i++) {
        const params: any = {
          model,
          max_tokens: 64000,
          system: tooling.system,
          messages,
          ...(tools.length ? { tools } : {}),
          ...(req.spec.effort ? { output_config: { effort: req.spec.effort } } : {}),
          ...(req.spec.params ?? {}),
        };
        if (i >= MAX_TOOL_ROUNDS && tools.length) params.tool_choice = { type: "none" };
        let roundText = "";
        const stream = client.messages.stream(params, { signal: req.signal });
        stream.on("text", (t) => {
          text += t;
          roundText += t;
          onEvent({ type: "text", text: t });
        });
        stream.on("streamEvent", (ev: any) => {
          if (ev.type === "content_block_start" && ev.content_block?.type === "server_tool_use") {
            onEvent({ type: "tool", text: `${ev.content_block.name ?? "server_tool"}` });
          }
        });
        const msg = await stream.finalMessage();
        log(JSON.stringify({ type: "message", id: msg.id, model: msg.model, stop_reason: msg.stop_reason, usage: msg.usage }));
        models.add(msg.model);
        usage = msg.usage;
        finalText = roundText;
        if (msg.stop_reason === "refusal") {
          const det: any = (msg as any).stop_details;
          return {
            ok: false,
            error: `anthropic: el modelo declinó la solicitud (refusal${det?.category ? `, categoría ${det.category}` : ""})`,
            modelsReported: [...models],
            text,
          };
        }
        if (msg.stop_reason === "max_tokens") {
          return { ok: false, error: "anthropic: la respuesta se cortó por max_tokens", modelsReported: [...models], text };
        }
        if (msg.stop_reason === "pause_turn") {
          messages.push({ role: "assistant", content: msg.content });
          continue;
        }
        if (msg.stop_reason === "tool_use" && tooling.toolkit) {
          messages.push({ role: "assistant", content: msg.content });
          const results: any[] = [];
          for (const block of msg.content as any[]) {
            if (block.type !== "tool_use") continue;
            onEvent({ type: "tool", text: toolEventText(block.name, block.input) });
            const out = await tooling.toolkit.run(block.name, block.input);
            log(JSON.stringify({ type: "tool_call", name: block.name, args: tail(JSON.stringify(block.input ?? {}), 1000), isError: !!out.isError, chars: out.text.length, preview: out.text.slice(0, 400) }));
            const content: any[] = [{ type: "text", text: out.text }];
            for (const img of out.images ?? []) content.push({ type: "image", source: { type: "base64", media_type: img.mime, data: img.data } });
            results.push({ type: "tool_result", tool_use_id: block.id, content, ...(out.isError ? { is_error: true } : {}) });
          }
          messages.push({ role: "user", content: results });
          continue;
        }
        break;
      }
    } catch (err: any) {
      if (err instanceof Anthropic.AuthenticationError) return { ok: false, error: "anthropic: clave inválida", modelsReported: [...models], text };
      if (err instanceof Anthropic.NotFoundError) return { ok: false, error: `anthropic: modelo no encontrado (${model})`, modelsReported: [...models], text };
      if (err instanceof Anthropic.RateLimitError) return { ok: false, error: "anthropic: límite de uso alcanzado", modelsReported: [...models], text };
      if (err instanceof Anthropic.APIUserAbortError) return { ok: false, error: "anthropic: cancelado", modelsReported: [...models], text };
      if (err instanceof Anthropic.APIError) return { ok: false, error: `anthropic: ${err.status ?? ""} ${err.message}`, modelsReported: [...models], text };
      return { ok: false, error: `anthropic: ${err?.message ?? err}`, modelsReported: [...models], text };
    }

    const modelsReported = [...models];
    for (const m of modelsReported) onEvent({ type: "model", model: m });
    if (usage) onEvent({ type: "usage", data: usage });
    // Con búsquedas del servidor el documento puede quedar repartido entre bloques de la última
    // ronda y anteriores: se busca primero en la última ronda y, si no, en todo el texto.
    const parsed = parseInlineOutput(finalText, req.role).fullDocument ? parseInlineOutput(finalText, req.role) : parseInlineOutput(text, req.role);
    if (!parsed.fullDocument) return { ok: false, error: "anthropic: la respuesta no contiene el documento entre marcadores", modelsReported, text };

    // Acta con errores de formato: se pide solo el acta corregida en la misma conversación.
    let acta = parsed.acta;
    if (req.role === "participant") {
      let lastReply = finalText || text;
      for (let i = 0; i < MAX_ACTA_REPAIRS; i++) {
        const fix = actaRepairPrompt(acta);
        if (!fix) break;
        log(JSON.stringify({ type: "acta_repair", attempt: i + 1, prompt: fix }));
        onEvent({ type: "status", text: "corrigiendo el formato del acta" });
        messages.push({ role: "assistant", content: lastReply }, { role: "user", content: fix });
        try {
          const params: any = {
            model,
            max_tokens: 16000,
            system: tooling.system,
            messages,
            ...(tools.length ? { tools, tool_choice: { type: "none" } } : {}),
            ...(req.spec.params ?? {}),
          };
          const msg = await client.messages.stream(params, { signal: req.signal }).finalMessage();
          lastReply = (msg.content as any[]).filter((b) => b.type === "text").map((b) => b.text).join("");
          log(JSON.stringify({ type: "acta_repair_reply", chars: lastReply.length, text: lastReply }));
          acta = parseRepairedActa(lastReply) ?? acta;
        } catch {
          break;
        }
      }
    }
    return { ok: true, modelsReported, text, fullDocument: parsed.fullDocument, acta, usage };
  }
}
