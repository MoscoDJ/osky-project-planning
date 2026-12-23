import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync, strToU8, zipSync } from "fflate";
import { createToolkit } from "../src/core/tools/toolkit.js";
import { resolveReadable, safeJoin } from "../src/core/tools/sandbox.js";
import { extractArchive } from "../src/core/tools/archive.js";
import { htmlToText, parsePages } from "../src/core/tools/documents.js";
import { assertPublicUrl, resolveSearcher } from "../src/core/tools/websearch.js";
import { createMcpHandler, toolServerArgs } from "../src/core/tools/mcp-server.js";
import { codexMcpArgs } from "../src/core/adapters/codex.js";
import { stderrSummary, type TurnRequest } from "../src/core/adapters/types.js";
import { OpenAICompatAdapter } from "../src/core/adapters/openai-compat.js";
import { AnthropicAdapter } from "../src/core/adapters/anthropic.js";
import { resolveSpecRef } from "../src/core/catalog.js";

let root: string;
let ws: string;
let ref: string;

beforeEach(async () => {
  // Ruta real: en macOS la carpeta temporal está detrás de un enlace (/var → /private/var).
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "osky-tools-")));
  ws = path.join(root, "ws");
  ref = path.join(root, "ref");
  await fs.mkdir(path.join(ws, ".debate", "turns"), { recursive: true });
  await fs.mkdir(path.join(ws, ".git"), { recursive: true });
  await fs.mkdir(ref, { recursive: true });
  await fs.writeFile(path.join(ws, "plan.md"), "# Plan\n");
  await fs.writeFile(path.join(ws, "debate.json"), '{"secreto":"modelos"}');
  await fs.writeFile(path.join(ws, ".debate", "turns", "t.jsonl"), "log");
  await fs.writeFile(path.join(ref, "notas.txt"), "linea uno\nEl presupuesto es 48500\nlinea tres\n");
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10 });
});

/** Tar mínimo (ustar) para las pruebas. */
function makeTar(files: Record<string, string>): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = strToU8(content);
    const h = new Uint8Array(512);
    h.set(strToU8(name), 0);
    h.set(strToU8("0000644\0"), 100);
    h.set(strToU8("0000000\0"), 108);
    h.set(strToU8("0000000\0"), 116);
    h.set(strToU8(data.length.toString(8).padStart(11, "0") + "\0"), 124);
    h.set(strToU8("00000000000\0"), 136);
    h[156] = 48;
    h.set(strToU8("ustar\0"), 257);
    h.set(strToU8("        "), 148);
    const sum = h.reduce((a, b) => a + b, 0);
    h.set(strToU8(sum.toString(8).padStart(6, "0") + "\0 "), 148);
    blocks.push(h);
    const padded = new Uint8Array(Math.ceil(data.length / 512) * 512);
    padded.set(data);
    blocks.push(padded);
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((a, b) => a + b.length, 0));
  let off = 0;
  for (const b of blocks) {
    out.set(b, off);
    off += b.length;
  }
  return out;
}

function docx(text: string): Uint8Array {
  return zipSync({
    "[Content_Types].xml": strToU8(
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ),
    "_rels/.rels": strToU8(
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    ),
    "word/document.xml": strToU8(
      `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
    ),
  });
}

/** PDF de una página con texto, con la tabla xref calculada. */
function pdf(text: string): Uint8Array {
  const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return strToU8(body);
}

const PNG_1PX = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

describe("límites de acceso", () => {
  it("permite el workspace, las carpetas de contexto y lo extraído; bloquea el resto", () => {
    const roots = { workspace: ws, contextDirs: [ref] };
    expect(resolveReadable(roots, "plan.md")).toBe(path.join(ws, "plan.md"));
    expect(resolveReadable(roots, path.join(ref, "notas.txt"))).toContain("notas.txt");
    expect(resolveReadable(roots, ".debate/extraidos/x/a.txt")).toContain("extraidos");
    expect(() => resolveReadable(roots, "debate.json")).toThrow(/reservada/);
    expect(() => resolveReadable(roots, ".debate/turns/t.jsonl")).toThrow(/reservada/);
    expect(() => resolveReadable(roots, ".git/config")).toThrow(/reservada/);
    expect(() => resolveReadable(roots, "/etc/passwd")).toThrow(/fuera/);
    expect(() => resolveReadable(roots, "../ref/../../x")).toThrow(/fuera/);
  });

  it("no deja que una entrada comprimida se salga de su carpeta", () => {
    expect(safeJoin("/tmp/dest", "../../etc/passwd")).toBeUndefined();
    expect(safeJoin("/tmp/dest", "a/../../b")).toBeUndefined();
    expect(safeJoin("/tmp/dest", "/abs/ok.txt")).toBe(path.resolve("/tmp/dest/abs/ok.txt"));
  });
});

describe("archivos comprimidos", () => {
  it("extrae zip omitiendo rutas inseguras y metadatos de macOS", async () => {
    const zip = path.join(ref, "anexos.zip");
    await fs.writeFile(zip, zipSync({ "docs/a.txt": strToU8("hola"), "../malo.txt": strToU8("x"), "__MACOSX/._a": strToU8("m") }));
    const r = await extractArchive(zip, path.join(ws, ".debate", "extraidos"));
    expect(r.files.map((f) => f.name)).toEqual(["docs/a.txt"]);
    expect(r.skipped).toEqual(["../malo.txt"]);
    expect(await fs.readFile(path.join(r.dest, "docs", "a.txt"), "utf8")).toBe("hola");
    // Una segunda extracción no pisa la primera.
    const r2 = await extractArchive(zip, path.join(ws, ".debate", "extraidos"));
    expect(r2.dest).not.toBe(r.dest);
  });

  it("extrae tar.gz y gz", async () => {
    const tgz = path.join(ref, "datos.tar.gz");
    await fs.writeFile(tgz, gzipSync(makeTar({ "carpeta/b.txt": "contenido tar" })));
    const r = await extractArchive(tgz, path.join(ws, ".debate", "extraidos"));
    expect(r.files[0].name).toBe("carpeta/b.txt");
    const gz = path.join(ref, "solo.txt.gz");
    await fs.writeFile(gz, gzipSync(strToU8("comprimido")));
    const r2 = await extractArchive(gz, path.join(ws, ".debate", "extraidos"));
    expect(await fs.readFile(path.join(r2.dest, "solo.txt"), "utf8")).toBe("comprimido");
    await expect(extractArchive(path.join(ref, "notas.txt"), ws)).rejects.toThrow(/formato no soportado/);
  });
});

describe("herramientas", () => {
  it("lista, lee y busca ocultando el estado del debate", async () => {
    const kit = createToolkit({ workspace: ws, contextDirs: [ref], allowWeb: false, vision: true });
    expect(kit.defs.map((d) => d.name)).toEqual(["listar_archivos", "leer_archivo", "buscar_texto", "descomprimir"]);
    const ls = await kit.run("listar_archivos", {});
    expect(ls.text).toContain("plan.md");
    expect(ls.text).not.toContain("debate.json");
    expect(ls.text).not.toContain(".debate");
    const read = await kit.run("leer_archivo", JSON.stringify({ ruta: path.join(ref, "notas.txt"), desde_linea: 2, lineas: 1 }));
    expect(read.text).toContain("2  El presupuesto es 48500");
    expect(read.text).not.toContain("linea tres");
    const grep = await kit.run("buscar_texto", { patron: "presupuesto", ruta: ref });
    expect(grep.text).toMatch(/notas\.txt:2: El presupuesto/);
    const bad = await kit.run("leer_archivo", { ruta: "debate.json" });
    expect(bad.isError).toBe(true);
    expect((await kit.run("buscar_web", { consulta: "x" })).isError).toBe(true);
  });

  it("lee PDF, Word e imágenes; respeta modelos sin visión", async () => {
    await fs.writeFile(path.join(ref, "contrato.pdf"), pdf("Clausula 7 uso exclusivo de la Sala D"));
    await fs.writeFile(path.join(ref, "minuta.docx"), docx("Presupuesto aprobado 48500 pesos"));
    await fs.writeFile(path.join(ref, "logo.png"), PNG_1PX);
    const kit = createToolkit({ workspace: ws, contextDirs: [ref], allowWeb: false, vision: true });
    expect((await kit.run("leer_archivo", { ruta: path.join(ref, "contrato.pdf") })).text).toContain("Clausula 7 uso exclusivo");
    expect((await kit.run("leer_archivo", { ruta: path.join(ref, "minuta.docx") })).text).toContain("Presupuesto aprobado 48500");
    const img = await kit.run("leer_archivo", { ruta: path.join(ref, "logo.png") });
    expect(img.images?.[0].mime).toBe("image/png");
    const blind = createToolkit({ workspace: ws, contextDirs: [ref], allowWeb: false, vision: false });
    const noImg = await blind.run("leer_archivo", { ruta: path.join(ref, "logo.png") });
    expect(noImg.images).toBeUndefined();
    expect(noImg.text).toMatch(/no admite visión/);
  });

  it("descomprime y deja lo extraído legible", async () => {
    await fs.writeFile(path.join(ref, "a.zip"), zipSync({ "x/nota.txt": strToU8("dentro del zip") }));
    const kit = createToolkit({ workspace: ws, contextDirs: [ref], allowWeb: false, vision: true });
    const out = await kit.run("descomprimir", { ruta: path.join(ref, "a.zip") });
    expect(out.text).toContain(".debate/extraidos/a".split("/").join(path.sep));
    expect(out.text).toContain(".debate/extraidos/a/x/nota.txt");
    expect((await kit.run("leer_archivo", { ruta: ".debate/extraidos/a/x/nota.txt" })).text).toContain("dentro del zip");
  });

  it("ofrece búsqueda web solo con buscador y lee URLs públicas", async () => {
    const fetchImpl = (async (url: string) => new Response("<html><title>Pagina</title><body><p>Dato publico</p><script>no</script></body></html>", { headers: { "content-type": "text/html" } })) as any;
    const kit = createToolkit({
      workspace: ws,
      contextDirs: [],
      allowWeb: true,
      vision: true,
      searcher: { id: "brave", label: "Brave", search: async (q) => `resultado de ${q}` },
      fetchImpl,
      checkUrl: async (u) => new URL(u),
    });
    expect(kit.defs.map((d) => d.name)).toContain("buscar_web");
    expect((await kit.run("buscar_web", { consulta: "precio" })).text).toBe("resultado de precio");
    const page = await kit.run("leer_url", { url: "https://ejemplo.com/a" });
    expect(page.text).toContain("# Pagina");
    expect(page.text).toContain("Dato publico");
    expect(page.text).not.toContain("no");
  });
});

describe("búsqueda web y URLs", () => {
  it("elige el buscador según las claves disponibles", () => {
    expect(resolveSearcher("auto", () => undefined)).toBeUndefined();
    expect(resolveSearcher("auto", (n) => (n === "GEMINI_API_KEY" ? "g" : undefined))?.id).toBe("gemini");
    expect(resolveSearcher("auto", (n) => (n === "BRAVE_SEARCH_API_KEY" || n === "GEMINI_API_KEY" ? "k" : undefined))?.id).toBe("brave");
    expect(resolveSearcher("none", () => "k")).toBeUndefined();
    expect(resolveSearcher("tavily", (n) => (n === "GEMINI_API_KEY" ? "g" : undefined))).toBeUndefined();
  });

  it("la búsqueda con Gemini devuelve el resumen con sus fuentes", async () => {
    const fetchImpl = (async (_url: string, init: any) => {
      expect(JSON.parse(init.body).tools).toEqual([{ google_search: {} }]);
      return Response.json({
        candidates: [{ content: { parts: [{ text: "1. Fuente oficial: cuesta 2 USD." }] }, groundingMetadata: { groundingChunks: [{ web: { title: "google.dev", uri: "https://r/1" } }] } }],
      });
    }) as any;
    const s = resolveSearcher("gemini", () => "k", fetchImpl)!;
    const out = await s.search("precio");
    expect(out).toContain("cuesta 2 USD");
    expect(out).toContain("[1] google.dev: https://r/1");
  });

  it("rechaza direcciones locales y privadas", async () => {
    await expect(assertPublicUrl("http://localhost:3000")).rejects.toThrow(/locales/);
    await expect(assertPublicUrl("http://127.0.0.1/")).rejects.toThrow(/privada/);
    await expect(assertPublicUrl("http://10.0.0.5/")).rejects.toThrow(/privada/);
    await expect(assertPublicUrl("http://[::1]/")).rejects.toThrow(/privada/);
    await expect(assertPublicUrl("file:///etc/passwd")).rejects.toThrow(/http/);
  });

  it("convierte HTML a texto", () => {
    expect(htmlToText("<p>Hola&nbsp;<b>mundo</b> &amp; más</p><style>x{}</style>")).toBe("Hola mundo & más");
    expect(parsePages("2-3,5", 6)).toEqual([2, 3, 5]);
  });
});

describe("servidor MCP para los CLIs", () => {
  it("expone descomprimir y leer_documento con los límites de acceso", async () => {
    await fs.writeFile(path.join(ref, "minuta.docx"), docx("Texto del Word"));
    const handle = createMcpHandler({ workspace: ws, dirs: [ref] });
    const init: any = await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    expect(init.result.serverInfo.name).toBe("osky");
    expect(await handle({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined();
    const list: any = await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(list.result.tools.map((t: any) => t.name)).toEqual(["descomprimir", "leer_documento"]);
    const call: any = await handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "leer_documento", arguments: { ruta: path.join(ref, "minuta.docx") } } });
    expect(call.result.content[0].text).toContain("Texto del Word");
    const denied: any = await handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "leer_documento", arguments: { ruta: "/etc/hostname" } } });
    expect(denied.result.isError).toBe(true);
  });

  it("arma la configuración de Codex con aprobación previa", () => {
    const ts = toolServerArgs({ command: "/app/osky", args: ["mcp.cjs"], env: { ELECTRON_RUN_AS_NODE: "1" } }, "/ws", ["/ref"]);
    expect(ts.args).toEqual(["mcp.cjs", "--workspace", "/ws", "--dir", "/ref"]);
    expect(codexMcpArgs(ts)).toEqual([
      "-c",
      'mcp_servers.osky.command="/app/osky"',
      "-c",
      'mcp_servers.osky.args=["mcp.cjs","--workspace","/ws","--dir","/ref"]',
      "-c",
      'mcp_servers.osky.env={ELECTRON_RUN_AS_NODE="1"}',
      "-c",
      'mcp_servers.osky.default_tools_approval_mode="approve"',
    ]);
  });

  it("el resumen de errores de un CLI toma la causa y no la ayuda", () => {
    const stderr = "Usage: gemini [options]\n  -m, --model  Model\nUnknown arguments: skip-trust, skipTrust\n  -h, --help  Show help  [boolean]\n";
    expect(stderrSummary(stderr)).toBe("Unknown arguments: skip-trust, skipTrust");
  });
});

function sse(events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function turnReq(spec: ReturnType<typeof resolveSpecRef>, extra: Partial<TurnRequest> = {}): TurnRequest {
  return {
    workspace: ws,
    prompt: "Revisa la carpeta de contexto.",
    systemPrompt: "Reglas.",
    schemaFile: "",
    schema: {},
    spec,
    role: "consolidator",
    allowWeb: false,
    contextDirs: [ref],
    targetFile: "plan.candidate.md",
    planContent: "",
    logFile: path.join(ws, ".debate", "turns", "t.jsonl"),
    timeoutMs: 30000,
    turnNumber: 1,
    ...extra,
  };
}

describe("ciclo de herramientas en las APIs", () => {
  it("OpenAI-compatible: ejecuta la llamada, devuelve el resultado y conserva la firma de Gemini", async () => {
    const bodies: any[] = [];
    const fetchImpl = (async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      if (bodies.length === 1) {
        return sse([
          {
            model: "gemini-4-carbon",
            choices: [
              {
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      type: "function",
                      function: { name: "leer_archivo", arguments: JSON.stringify({ ruta: path.join(ref, "notas.txt") }) },
                      extra_content: { google: { thought_signature: "firma" } },
                    },
                  ],
                },
                finish_reason: "stop",
              },
            ],
          },
        ]);
      }
      return sse([{ model: "gemini-4-carbon", choices: [{ delta: { content: "===PLAN===\n# Plan\nPresupuesto 48500\n===FIN===" }, finish_reason: "stop" }] }]);
    }) as any;
    const a = new OpenAICompatAdapter({ secrets: () => "k", fetchImpl, webSearch: "none" });
    const tools: string[] = [];
    const r = await a.runTurn(turnReq(resolveSpecRef("gemini-4-carbon@google:api")), (e) => {
      if (e.type === "tool") tools.push(e.text);
    });
    expect(r.ok).toBe(true);
    expect(r.fullDocument).toContain("Presupuesto 48500");
    expect(bodies[0].tools.map((t: any) => t.function.name)).toContain("leer_archivo");
    expect(bodies[0].messages[0].content).toContain("## Herramientas");
    const second = bodies[1].messages;
    const assistant = second.find((m: any) => m.role === "assistant");
    expect(assistant.tool_calls[0].extra_content.google.thought_signature).toBe("firma");
    const toolMsg = second.find((m: any) => m.role === "tool");
    expect(toolMsg.tool_call_id).toBe("call_1");
    expect(toolMsg.content).toContain("El presupuesto es 48500");
    expect(tools[0]).toMatch(/^leer_archivo/);
  });

  it("OpenAI-compatible: si el proveedor rechaza las herramientas, sigue sin ellas", async () => {
    const bodies: any[] = [];
    const fetchImpl = (async (_url: string, init: any) => {
      bodies.push(JSON.parse(init.body));
      if (bodies.length === 1) return new Response('{"error":"tools are not supported for this model"}', { status: 400 });
      return sse([{ model: "m", choices: [{ delta: { content: "===PLAN===\n# P\n===FIN===" }, finish_reason: "stop" }] }]);
    }) as any;
    const a = new OpenAICompatAdapter({ secrets: () => "k", fetchImpl });
    const r = await a.runTurn(turnReq(resolveSpecRef("kimi-k3.1-pro@digitalocean:api")), () => undefined);
    expect(r.ok).toBe(true);
    expect(bodies[1].tools).toBeUndefined();
    expect(bodies[1].messages[0].content).toContain("no tienes herramientas");
  });

  it("OpenAI-compatible: adjunta imágenes como mensaje del usuario", async () => {
    await fs.writeFile(path.join(ref, "logo.png"), PNG_1PX);
    const bodies: any[] = [];
    const fetchImpl = (async (_url: string, init: any) => {
      bodies.push(JSON.parse(init.body));
      if (bodies.length === 1) {
        return sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c", function: { name: "leer_archivo", arguments: JSON.stringify({ ruta: path.join(ref, "logo.png") }) } }] }, finish_reason: "tool_calls" }] }]);
      }
      return sse([{ choices: [{ delta: { content: "===PLAN===\n# P\n===FIN===" }, finish_reason: "stop" }] }]);
    }) as any;
    const a = new OpenAICompatAdapter({ secrets: () => "k", fetchImpl });
    const r = await a.runTurn(turnReq(resolveSpecRef("gpt-6.3-astra@openai:api")), () => undefined);
    expect(r.ok).toBe(true);
    const userImg = bodies[1].messages.at(-1);
    expect(userImg.role).toBe("user");
    expect(userImg.content[1].image_url.url).toMatch(/^data:image\/png;base64,/);
  });

  it("Anthropic: herramientas cliente con tool_result e imagen, y búsqueda del servidor", async () => {
    await fs.writeFile(path.join(ref, "logo.png"), PNG_1PX);
    const calls: any[] = [];
    const replies = [
      {
        stop_reason: "tool_use",
        text: "Reviso. ",
        content: [
          { type: "text", text: "Reviso. " },
          { type: "tool_use", id: "tu_1", name: "leer_archivo", input: { ruta: path.join(ref, "logo.png") } },
        ],
      },
      { stop_reason: "end_turn", text: "===PLAN===\n# Plan con logo\n===FIN===", content: [{ type: "text", text: "===PLAN===\n# Plan con logo\n===FIN===" }] },
    ];
    const fakeClient: any = {
      messages: {
        stream(params: any) {
          calls.push(structuredClone(params));
          const reply = replies[calls.length - 1];
          const handlers: Record<string, (x: any) => void> = {};
          return {
            on(ev: string, fn: (x: any) => void) {
              handlers[ev] = fn;
              return this;
            },
            async finalMessage() {
              handlers.text?.(reply.text);
              return { id: `m${calls.length}`, model: "claude-opus-5-6", stop_reason: reply.stop_reason, usage: {}, content: reply.content };
            },
          };
        },
      },
    };
    const a = new AnthropicAdapter({ secrets: () => "k", clientFactory: () => fakeClient });
    const r = await a.runTurn(turnReq(resolveSpecRef("claude-opus-5.6@anthropic:api"), { role: "consolidator", allowWeb: true }), () => undefined);
    expect(r.ok).toBe(true);
    expect(r.fullDocument).toContain("Plan con logo");
    const names = calls[0].tools.map((t: any) => t.name);
    expect(names).toContain("web_search");
    expect(names).toContain("leer_archivo");
    expect(names).not.toContain("buscar_web");
    const result = calls[1].messages.at(-1).content[0];
    expect(result.type).toBe("tool_result");
    expect(result.tool_use_id).toBe("tu_1");
    expect(result.content[1]).toMatchObject({ type: "image", source: { type: "base64", media_type: "image/png" } });
  });
});

describe("corrección del acta", () => {
  const ACTA = { resumen: "ok", evaluacion: "bien", cambios: [], acuerdos: [], rechazos: [], desacuerdos: [], riesgos: [], preguntas_usuario: [], fuentes: [], sin_cambios: false };

  it("pide solo el acta corregida en la misma conversación sin repetir el turno", async () => {
    const bodies: any[] = [];
    const fetchImpl = (async (_url: string, init: any) => {
      bodies.push(JSON.parse(init.body));
      if (bodies.length === 1) {
        const bad = { ...ACTA, extra: 1 };
        return sse([{ model: "m", choices: [{ delta: { content: `===PLAN===\n# Plan bueno\n===ACTA===\n${JSON.stringify(bad)}\n===FIN===` }, finish_reason: "stop" }] }]);
      }
      return sse([{ model: "m", choices: [{ delta: { content: `===ACTA===\n${JSON.stringify(ACTA)}\n===FIN===` }, finish_reason: "stop" }] }]);
    }) as any;
    const a = new OpenAICompatAdapter({ secrets: () => "k", fetchImpl, webSearch: "none" });
    const r = await a.runTurn(turnReq(resolveSpecRef("kimi-k3.1-pro@digitalocean:api"), { role: "participant" }), () => undefined);
    expect(r.ok).toBe(true);
    expect(r.fullDocument).toContain("Plan bueno");
    expect(r.acta).toEqual(ACTA);
    expect(bodies).toHaveLength(2);
    const repair = bodies[1].messages.at(-1);
    expect(repair.role).toBe("user");
    expect(repair.content).toContain("must NOT have additional properties");
    expect(bodies[1].tool_choice).toBe("none");
  });
});
