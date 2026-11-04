import { promises as fs } from "node:fs";
import path from "node:path";

/** Imagen que se adjunta al modelo para que la vea (visión). */
export interface ImagePart {
  mime: string;
  /** Contenido en base64. */
  data: string;
  label: string;
}

export interface DocResult {
  text: string;
  image?: ImagePart;
}

export const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/** Las APIs aceptan imágenes de hasta ~5 MB (Anthropic); se usa ese límite común. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TEXT_CHARS = 60_000;
const MAX_FILE_BYTES = 100 * 1024 * 1024;

export function looksBinary(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function clip(text: string, max = MAX_TEXT_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n\n[… recortado: ${text.length - max} caracteres más. Pide un rango menor de líneas o páginas.]`;
}

/** "3", "2-5" o "1,4-6" → números de página (base 1). */
export function parsePages(spec: string | undefined, total: number): number[] {
  if (!spec) return Array.from({ length: total }, (_, i) => i + 1);
  const out = new Set<number>();
  for (const part of String(spec).split(",")) {
    const m = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) continue;
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    for (let p = Math.max(1, a); p <= Math.min(total, b); p++) out.add(p);
  }
  return [...out].sort((x, y) => x - y);
}

export async function pdfText(buf: Uint8Array, pages?: string): Promise<string> {
  const { extractText } = await import("unpdf");
  const r = await extractText(new Uint8Array(buf), { mergePages: false });
  const texts = r.text as string[];
  const wanted = parsePages(pages, r.totalPages);
  const body = wanted.map((p) => `--- Página ${p} ---\n${(texts[p - 1] ?? "").trim()}`).join("\n\n");
  const empty = !body.replace(/--- Página \d+ ---/g, "").trim();
  return `PDF de ${r.totalPages} páginas${pages ? ` (páginas ${pages})` : ""}.\n\n${
    empty ? "[El PDF no tiene texto extraíble: probablemente es un escaneo.]" : body
  }`;
}

export async function docxText(buf: Buffer): Promise<string> {
  const mammoth = await import("mammoth");
  const r = await (mammoth as any).extractRawText({ buffer: buf });
  return String(r.value ?? "").trim();
}

/** Texto legible de un HTML: quita scripts, estilos y etiquetas, y decodifica entidades. */
export function htmlToText(html: string): string {
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim();
  let s = html
    .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)\b[^>]*>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<[^>]+>/g, " ");
  s = s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
  s = s
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .filter((l, i, a) => l || (a[i - 1] ?? "") !== "")
    .join("\n")
    .trim();
  return title ? `# ${title}\n\n${s}` : s;
}

export interface ReadOptions {
  fromLine?: number;
  lines?: number;
  pages?: string;
  vision: boolean;
}

/** Lee un archivo según su tipo: texto, PDF, Word o imagen. */
export async function readDocument(abs: string, label: string, opts: ReadOptions): Promise<DocResult> {
  const st = await fs.stat(abs);
  if (st.isDirectory()) throw new Error(`${label} es una carpeta; usa listar_archivos`);
  if (st.size > MAX_FILE_BYTES) throw new Error(`${label} pesa ${(st.size / 1048576).toFixed(0)} MB; el límite es 100 MB`);
  const ext = path.extname(abs).toLowerCase();

  if (IMAGE_MIME[ext]) {
    if (!opts.vision) return { text: `${label} es una imagen y este modelo no admite visión.` };
    if (st.size > MAX_IMAGE_BYTES) throw new Error(`${label} pesa ${(st.size / 1048576).toFixed(1)} MB; las imágenes admiten hasta 5 MB`);
    const data = (await fs.readFile(abs)).toString("base64");
    return {
      text: `Imagen ${label} (${IMAGE_MIME[ext]}, ${(st.size / 1024).toFixed(0)} KB) adjunta para que la veas.`,
      image: { mime: IMAGE_MIME[ext], data, label },
    };
  }

  const buf = await fs.readFile(abs);
  if (ext === ".pdf") return { text: clip(await pdfText(buf, opts.pages)) };
  if (ext === ".docx") return { text: clip(`Documento Word ${label}:\n\n${await docxText(buf)}`) };
  if ([".zip", ".tar", ".tgz", ".gz"].includes(ext) || label.toLowerCase().endsWith(".tar.gz")) {
    return { text: `${label} es un archivo comprimido; usa descomprimir para extraerlo y luego lee su contenido.` };
  }
  if (looksBinary(buf)) {
    return { text: `${label} es un archivo binario (${ext || "sin extensión"}, ${st.size} bytes) que no puedo mostrar como texto.` };
  }

  const all = buf.toString("utf8").split(/\r?\n/);
  const from = Math.max(1, Math.floor(opts.fromLine ?? 1));
  const count = Math.max(1, Math.min(4000, Math.floor(opts.lines ?? 2000)));
  const slice = all.slice(from - 1, from - 1 + count);
  const width = String(from + slice.length).length;
  const numbered = slice.map((l, i) => `${String(from + i).padStart(width)}  ${l}`).join("\n");
  const more = from - 1 + slice.length < all.length ? `\n[… ${all.length - (from - 1 + slice.length)} líneas más; usa desde_linea para seguir.]` : "";
  return { text: clip(`${label} (líneas ${from}-${from + slice.length - 1} de ${all.length}):\n${numbered}${more}`) };
}
