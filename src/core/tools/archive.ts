import { promises as fs } from "node:fs";
import path from "node:path";
import { gunzipSync, unzipSync } from "fflate";
import { safeJoin } from "./sandbox.js";

const MAX_ARCHIVE_BYTES = 300 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const MAX_ENTRIES = 10_000;

export interface ExtractResult {
  dest: string;
  files: Array<{ name: string; size: number }>;
  skipped: string[];
}

export function archiveKind(file: string): "zip" | "tar" | "tgz" | "gz" | undefined {
  const f = file.toLowerCase();
  if (f.endsWith(".zip")) return "zip";
  if (f.endsWith(".tar.gz") || f.endsWith(".tgz")) return "tgz";
  if (f.endsWith(".tar")) return "tar";
  if (f.endsWith(".gz")) return "gz";
  return undefined;
}

/** Nombre de carpeta libre dentro de `base` a partir del nombre del archivo comprimido. */
async function freeDir(base: string, archive: string): Promise<string> {
  const stem = path.basename(archive).replace(/\.(tar\.gz|tgz|tar|zip|gz)$/i, "").replace(/[^\w.\- ]+/g, "_") || "archivo";
  for (let i = 1; ; i++) {
    const dir = path.join(base, i === 1 ? stem : `${stem}-${i}`);
    try {
      await fs.access(dir);
    } catch {
      return dir;
    }
  }
}

function octal(buf: Uint8Array, off: number, len: number): number {
  const s = Buffer.from(buf.subarray(off, off + len)).toString("latin1").replace(/\0.*$/, "").trim();
  return s ? parseInt(s, 8) : 0;
}

function str(buf: Uint8Array, off: number, len: number): string {
  return Buffer.from(buf.subarray(off, off + len)).toString("utf8").replace(/\0.*$/s, "");
}

/** Lector mínimo de tar (ustar, nombres largos de GNU y rutas pax). */
export function readTar(buf: Uint8Array): Array<{ name: string; data: Uint8Array; dir: boolean }> {
  const out: Array<{ name: string; data: Uint8Array; dir: boolean }> = [];
  let off = 0;
  let longName: string | undefined;
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = str(header, 345, 155);
    let name = str(header, 0, 100);
    if (prefix) name = `${prefix}/${name}`;
    const dataStart = off + 512;
    const data = buf.subarray(dataStart, dataStart + size);
    off = dataStart + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = str(data, 0, data.length);
      continue;
    }
    if (type === "x") {
      const m = Buffer.from(data).toString("utf8").match(/\d+ path=([^\n]*)\n/);
      if (m) longName = m[1];
      continue;
    }
    if (type === "g") continue;
    if (longName) {
      name = longName;
      longName = undefined;
    }
    if (type === "5") out.push({ name, data: new Uint8Array(), dir: true });
    else if (type === "0" || type === "\0" || type === "7") out.push({ name, data, dir: false });
    // Enlaces y dispositivos se omiten a propósito.
  }
  return out;
}

/** Extrae un .zip, .tar, .tar.gz/.tgz o .gz dentro de `baseDir`, en una carpeta nueva. */
export async function extractArchive(archive: string, baseDir: string): Promise<ExtractResult> {
  const kind = archiveKind(archive);
  if (!kind) throw new Error("formato no soportado: se admiten .zip, .tar, .tar.gz, .tgz y .gz (no .rar ni .7z)");
  const st = await fs.stat(archive);
  if (st.size > MAX_ARCHIVE_BYTES) throw new Error(`el archivo pesa ${(st.size / 1048576).toFixed(0)} MB; el límite es 300 MB`);
  const raw = new Uint8Array(await fs.readFile(archive));
  await fs.mkdir(baseDir, { recursive: true });
  const dest = await freeDir(baseDir, archive);
  await fs.mkdir(dest, { recursive: true });

  let entries: Array<{ name: string; data: Uint8Array; dir: boolean }>;
  if (kind === "zip") {
    let total = 0;
    let count = 0;
    const files = unzipSync(raw, {
      filter: (f) => {
        count++;
        total += f.originalSize;
        if (count > MAX_ENTRIES) throw new Error(`el archivo tiene más de ${MAX_ENTRIES} entradas`);
        if (total > MAX_TOTAL_BYTES) throw new Error("el contenido descomprimido supera 1 GB");
        return true;
      },
    });
    entries = Object.entries(files).map(([name, data]) => ({ name, data, dir: name.endsWith("/") }));
  } else if (kind === "gz") {
    const data = gunzipSync(raw);
    entries = [{ name: path.basename(archive).replace(/\.gz$/i, ""), data, dir: false }];
  } else {
    const tarBuf = kind === "tgz" ? gunzipSync(raw) : raw;
    entries = readTar(tarBuf);
    if (entries.length > MAX_ENTRIES) throw new Error(`el archivo tiene más de ${MAX_ENTRIES} entradas`);
    if (entries.reduce((s, e) => s + e.data.length, 0) > MAX_TOTAL_BYTES) throw new Error("el contenido descomprimido supera 1 GB");
  }

  const result: ExtractResult = { dest, files: [], skipped: [] };
  for (const e of entries) {
    // Metadatos de macOS que no aportan nada.
    if (e.name.startsWith("__MACOSX/") || /(^|\/)\.DS_Store$/.test(e.name)) continue;
    const out = safeJoin(dest, e.name);
    if (!out) {
      result.skipped.push(e.name);
      continue;
    }
    if (e.dir) {
      await fs.mkdir(out, { recursive: true });
      continue;
    }
    await fs.mkdir(path.dirname(out), { recursive: true });
    await fs.writeFile(out, e.data);
    result.files.push({ name: path.relative(dest, out).split(path.sep).join("/"), size: e.data.length });
  }
  return result;
}
