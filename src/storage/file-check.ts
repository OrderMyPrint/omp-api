import { SaxesParser } from "saxes";

/**
 * Checks what a file really is from its contents, never from its name. This is not a virus scan
 * (D-29: a scanner comes later) and says nothing about print quality.
 */
export type FileType = "pdf" | "png" | "jpg" | "webp" | "svg" | "cdr" | "ai" | "eps" | "psd" | "tif";
export type FileWarning = { code: string; message: string };
export type FileCheck = {
  type: FileType | null;
  /** Set when the file can't be accepted. */
  failure: string | null;
  warnings: FileWarning[];
  width?: number;
  height?: number;
  dpi?: number;
  pages?: number;
  pageMm?: { width: number; height: number };
  /** SVG: what was taken out, and the cleaned file. */
  cleaned?: string[];
  cleanedFile?: Buffer;
};

export const CONTENT_TYPES: Record<FileType, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  svg: "image/svg+xml",
  cdr: "application/octet-stream",
  ai: "application/postscript",
  eps: "application/postscript",
  psd: "application/octet-stream",
  tif: "image/tiff",
};
const TYPE_NAMES: Record<FileType, string> = {
  pdf: "PDF",
  png: "PNG",
  jpg: "JPG",
  webp: "WebP",
  svg: "SVG",
  cdr: "CorelDRAW (CDR)",
  ai: "Illustrator (AI)",
  eps: "EPS",
  psd: "Photoshop (PSD)",
  tif: "TIFF",
};
const SVG_MAX = 10 * 1024 * 1024;

export const extensionOf = (name: string) => (/\.([a-z0-9]{1,5})$/i.exec(name)?.[1] ?? "").toLowerCase();
export const typeOfExtension = (ext: string): FileType | null =>
  ext === "jpeg" ? "jpg" : ext === "tiff" ? "tif" : ext in CONTENT_TYPES ? (ext as FileType) : null;

/** A storage-safe version of a file name: letters, digits, dots and dashes. */
export function safeFileName(name: string) {
  const ext = extensionOf(name);
  const stem = name
    .slice(0, ext ? -(ext.length + 1) : undefined)
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `${stem || "file"}${ext ? `.${ext}` : ""}`;
}

export function detectType(b: Buffer): FileType | null {
  if (b.length < 12) return null;
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  const tag = b.toString("latin1", 0, 12);
  if (tag.startsWith("RIFF") && tag.endsWith("WEBP")) return "webp";
  if (tag.startsWith("RIFF") && /^cdr/i.test(tag.slice(8))) return "cdr";
  if (tag.startsWith("8BPS")) return "psd";
  if (tag.startsWith("II*\0") || tag.startsWith("MM\0*")) return "tif";
  if (tag.startsWith("%!PS") || b.readUInt32BE(0) === 0xc5d0d3c6) return "eps";
  const start = b.toString("latin1", 0, 4096);
  // Newer CorelDRAW files are ZIP packages that name themselves in the first entries.
  if (start.startsWith("PK\u0003\u0004") && /corel|content\/riffdata\.cdr|content\/root\.dat/i.test(start))
    return "cdr";
  if (start.slice(0, 1024).includes("%PDF-")) return "pdf";
  const text = b
    .toString("utf8", 0, 4096)
    .replace(/^\uFEFF/, "")
    .trimStart();
  if (text.startsWith("<") && /<svg[\s>]/i.test(b.toString("utf8", 0, 65536))) return "svg";
  return null;
}

function pngInfo(b: Buffer) {
  const info: { width: number; height: number; dpi?: number } = {
    width: b.readUInt32BE(16),
    height: b.readUInt32BE(20),
  };
  let at = 8;
  while (at + 12 <= b.length) {
    const length = b.readUInt32BE(at);
    const kind = b.toString("latin1", at + 4, at + 8);
    if (kind === "pHYs" && at + 17 <= b.length && b[at + 16] === 1)
      info.dpi = Math.round(b.readUInt32BE(at + 8) * 0.0254);
    if (kind === "IDAT" || kind === "IEND") break;
    at += 12 + length;
  }
  return info;
}

function jpegInfo(b: Buffer) {
  let at = 2;
  let dpi: number | undefined;
  while (at + 9 < b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1];
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      at += 2;
      continue;
    }
    const length = b.readUInt16BE(at + 2);
    if (marker === 0xe0 && b.toString("latin1", at + 4, at + 8) === "JFIF") {
      const unit = b[at + 11];
      const x = b.readUInt16BE(at + 12);
      if (unit === 1 && x > 1) dpi = x;
      if (unit === 2 && x > 1) dpi = Math.round(x * 2.54);
    }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return { height: b.readUInt16BE(at + 5), width: b.readUInt16BE(at + 7), dpi };
    at += 2 + length;
  }
  return null;
}

function webpInfo(b: Buffer) {
  const kind = b.toString("latin1", 12, 16);
  if (b.length < 30) return null;
  if (kind === "VP8X") return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
  if (kind === "VP8 ") return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  if (kind === "VP8L") {
    const bits = b.readUInt32LE(21);
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
  }
  return null;
}

function pdfInfo(b: Buffer) {
  const text = b.toString("latin1");
  const box =
    /\/(?:TrimBox)\s*\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)/.exec(text) ??
    /\/(?:MediaBox)\s*\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)/.exec(text);
  const mm = (points: number) => Math.round((points * 25.4 * 10) / 72) / 10;
  const pages = text.match(/\/Type\s*\/Page(?![a-zA-Z])/g)?.length;
  const width = box ? Number(box[3]) - Number(box[1]) : 0;
  const height = box ? Number(box[4]) - Number(box[2]) : 0;
  return {
    complete: text.slice(-2048).includes("%%EOF"),
    protected: /\/Encrypt\s+\d+\s+\d+\s+R/.test(text),
    // Compressed page lists can't be read without a full PDF reader, so these may be unknown.
    pages: pages || undefined,
    pageMm: width > 0 && height > 0 ? { width: mm(width), height: mm(height) } : undefined,
  };
}

// ------------------------------------------------------------------ SVG

const ELEMENTS = new Set(
  (
    "svg g defs symbol use title desc metadata path rect circle ellipse line polyline polygon text tspan textPath " +
    "linearGradient radialGradient stop pattern clipPath mask marker image style switch a filter feBlend feColorMatrix " +
    "feComponentTransfer feFuncR feFuncG feFuncB feFuncA feComposite feFlood feGaussianBlur feMerge feMergeNode feOffset " +
    "feTurbulence feMorphology feDropShadow feDisplacementMap feConvolveMatrix feDiffuseLighting feSpecularLighting " +
    "feDistantLight fePointLight feSpotLight feTile"
  ).split(" "),
);
const DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i;
const escText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escAttr = (s: string) => escText(s).replace(/"/g, "&quot;").replace(/\n/g, "&#10;");
/** CSS may only point inside the same file. */
const unsafeCss = (css: string) =>
  /@import|expression\s*\(|javascript:|-moz-binding|behavior\s*:|\\/i.test(css) ||
  [...css.matchAll(/url\(\s*(['"]?)([^)]*?)\1\s*\)/gi)].some((m) => !m[2].trim().startsWith("#"));

/** Rebuilds an SVG from an allow-list: no scripts, event handlers, outside links or embedded pages. */
export function cleanSvg(source: string): { svg: string; removed: string[] } {
  const removed = new Set<string>();
  const out: string[] = [];
  /** Depth inside a dropped element; its whole content goes. */
  let skipping = 0;
  let style: string | null = null;
  let root = false;
  const parser = new SaxesParser({ xmlns: false });
  parser.on("error", (e) => {
    throw e;
  });
  parser.on("doctype", () => {
    removed.add("document type");
  });
  parser.on("opentag", (tag) => {
    if (!root) {
      if (tag.name !== "svg") throw new Error("The file doesn't start with an <svg> element");
      root = true;
    }
    if (skipping || !ELEMENTS.has(tag.name)) {
      if (!skipping) removed.add(tag.name.includes(":") ? "editor data" : `<${tag.name}>`);
      skipping += 1;
      return;
    }
    const attributes: string[] = [];
    for (const [name, raw] of Object.entries(tag.attributes as Record<string, string>)) {
      const value = String(raw);
      const local = name.toLowerCase();
      if (local.startsWith("on")) removed.add("event handlers");
      else if (local === "href" || local === "xlink:href") {
        if (value.startsWith("#") || (tag.name === "image" && DATA_IMAGE.test(value)))
          attributes.push(`${name}="${escAttr(value)}"`);
        else removed.add(tag.name === "image" ? "linked image" : "outside links");
      } else if (local === "src" || local === "xml:base" || local === "formaction") removed.add("outside links");
      else if (local.includes(":") && !["xmlns:xlink", "xml:space", "xml:lang"].includes(local)) {
        if (!local.startsWith("xmlns:")) removed.add("editor data");
      } else if (unsafeCss(value) || /^\s*(javascript|data):/i.test(value)) removed.add("outside links");
      else attributes.push(`${name}="${escAttr(value)}"`);
    }
    if (tag.name === "style") style = "";
    out.push(`<${tag.name}${attributes.length ? ` ${attributes.join(" ")}` : ""}>`);
  });
  const text = (value: string) => {
    if (skipping) return;
    if (style !== null) style += value;
    else out.push(escText(value));
  };
  parser.on("text", text);
  parser.on("cdata", text);
  parser.on("closetag", (tag) => {
    if (skipping) {
      skipping -= 1;
      return;
    }
    if (tag.name === "style") {
      if (unsafeCss(style ?? "")) removed.add("outside styles");
      else out.push(escText(style ?? ""));
      style = null;
    }
    out.push(`</${tag.name}>`);
  });
  parser.write(source.replace(/^\uFEFF/, "")).close();
  let svg = out.join("").trim();
  if (!/^<svg[^>]*\sxmlns=/.test(svg)) svg = svg.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
  return { svg: `<?xml version="1.0" encoding="UTF-8"?>\n${svg}\n`, removed: [...removed] };
}

// ------------------------------------------------------------------ the check

/** "85 × 55 mm trim" → 85 × 55 mm. Null when the print area isn't written as width × height. */
export function printAreaMm(text: string): { width: number; height: number } | null {
  const m = /(\d+(?:\.\d+)?)\s*[×x]\s*(\d+(?:\.\d+)?)\s*(mm|cm|in)\b/i.exec(text);
  if (!m) return null;
  const k = { mm: 1, cm: 10, in: 25.4 }[m[3].toLowerCase()]!;
  return { width: Number(m[1]) * k, height: Number(m[2]) * k };
}

/** Pixels per inch if the picture filled the print area, whichever way round fits best. */
function effectiveDpi(px: { width: number; height: number }, mm: { width: number; height: number }) {
  const fit = (w: number, h: number) => Math.min(px.width / (w / 25.4), px.height / (h / 25.4));
  return Math.round(Math.max(fit(mm.width, mm.height), fit(mm.height, mm.width)));
}

export function checkFile(
  b: Buffer,
  extension: string,
  opts: { allowed: FileType[]; printArea?: string; minimumDpi?: number },
): FileCheck {
  const expected = typeOfExtension(extension);
  const found = detectType(b);
  // Illustrator saves its files as PDF or PostScript inside.
  const type = expected === "ai" && (found === "pdf" || found === "eps") ? "ai" : found;
  const result: FileCheck = { type, failure: null, warnings: [] };
  const fail = (failure: string) => ({ ...result, failure });
  const names = opts.allowed.map((t) => TYPE_NAMES[t]).join(", ");
  if (!b.length) return fail("The file is empty.");
  if (!type) return fail(`This isn't a file type we can read. Send ${names}.`);
  if (type !== expected)
    return fail(
      `The name ends in .${extension}, but the file is really ${TYPE_NAMES[type]}. Save it again in the right format.`,
    );
  if (!opts.allowed.includes(type)) return fail(`${TYPE_NAMES[type]} isn't accepted here. Send ${names}.`);

  if (type === "png" || type === "jpg" || type === "webp") {
    const info = type === "png" ? pngInfo(b) : type === "jpg" ? jpegInfo(b) : webpInfo(b);
    if (!info || !info.width || !info.height) return fail("The image looks damaged. Export it again.");
    result.width = info.width;
    result.height = info.height;
    const area = opts.printArea ? printAreaMm(opts.printArea) : null;
    if (area) {
      result.dpi = effectiveDpi(info, area);
      if (opts.minimumDpi && result.dpi < opts.minimumDpi)
        result.warnings.push({
          code: "LOW_RESOLUTION",
          message: `Low resolution: about ${result.dpi} dpi if it fills the print area. Aim for ${opts.minimumDpi} dpi.`,
        });
    }
  } else if (type === "pdf") {
    const info = pdfInfo(b);
    result.pages = info.pages;
    result.pageMm = info.pageMm;
    if (!info.complete)
      result.warnings.push({ code: "PDF_INCOMPLETE", message: "The PDF may be cut short. Check that it opens fully." });
    if (info.protected)
      result.warnings.push({ code: "PDF_PROTECTED", message: "The PDF is protected. It may not open for printing." });
  } else if (type === "cdr") {
    result.warnings.push({
      code: "MANUAL_REVIEW",
      message: "CorelDRAW file: no preview or automatic checks. Open it in CorelDRAW.",
    });
  } else if (type === "ai" || type === "eps" || type === "psd" || type === "tif") {
    if (type === "psd" && b.length > 26) {
      result.height = b.readUInt32BE(14);
      result.width = b.readUInt32BE(18);
    }
    result.warnings.push({
      code: "MANUAL_REVIEW",
      message: `${TYPE_NAMES[type]} file: no preview or automatic checks. Open it to check it.`,
    });
  } else if (type === "svg") {
    if (b.length > SVG_MAX) return fail("SVG files can be up to 10 MB. Send a PDF instead.");
    try {
      const { svg, removed } = cleanSvg(b.toString("utf8"));
      result.cleaned = removed;
      result.cleanedFile = Buffer.from(svg, "utf8");
      const lost = removed.filter((r) => r !== "editor data" && r !== "document type");
      if (lost.length)
        result.warnings.push({
          code: "SVG_CLEANED",
          message: `Taken out for safety: ${lost.join(", ")}. Check that nothing visible is missing.`,
        });
    } catch {
      return fail("The SVG isn't valid. Export it again, or send a PDF.");
    }
  }
  return result;
}
