/**
 * Reads the first worksheet of an .xlsx file into a grid of strings.
 *
 * Browser-only, no dependency. An .xlsx is a zip of XML parts; the zip is
 * walked by hand (central directory → local headers) and each part inflated
 * with the platform's `DecompressionStream("deflate-raw")`. Enough for a
 * route book or an order list: values and shared strings, no formulas (the
 * cached result is read), no styles, no dates-as-dates (a date cell comes back
 * as Excel's serial number).
 *
 * Kept deliberately small rather than pulling in a spreadsheet library — the
 * well-known one on npm is unmaintained there and carries open advisories.
 */

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Every file in the zip, by path. Only the parts we ask for are inflated. */
function zipEntries(buf: ArrayBuffer) {
  const view = new DataView(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65_557); i -= 1) {
    if (view.getUint32(i, true) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not an .xlsx file (no zip directory found).");

  const count = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  const entries = new Map<string, { method: number; size: number; offset: number }>();

  for (let n = 0; n < count; n += 1) {
    if (view.getUint32(p, true) !== CENTRAL) throw new Error("Corrupt .xlsx directory.");
    const method = view.getUint16(p + 10, true);
    const size = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const offset = view.getUint32(p + 42, true);
    const name = decoder.decode(new Uint8Array(buf, p + 46, nameLen));
    entries.set(name, { method, size, offset });
    p += 46 + nameLen + extraLen + commentLen;
  }

  return async (path: string): Promise<string | null> => {
    const e = entries.get(path);
    if (!e) return null;
    if (view.getUint32(e.offset, true) !== LOCAL) throw new Error(`Corrupt .xlsx part ${path}.`);
    const start = e.offset + 30 + view.getUint16(e.offset + 26, true) + view.getUint16(e.offset + 28, true);
    const raw = new Uint8Array(buf, start, e.size);
    const bytes = e.method === 0 ? raw : e.method === 8 ? await inflateRaw(raw) : null;
    if (!bytes) throw new Error(`Unsupported compression in ${path}.`);
    return decoder.decode(bytes);
  };
}

const xml = (text: string) => new DOMParser().parseFromString(text, "application/xml");
const all = (node: Document | Element, tag: string) =>
  Array.from(node.getElementsByTagNameNS("*", tag));

/** "AB12" → 27 (zero-based column). */
function columnIndex(ref: string): number {
  let n = 0;
  for (const ch of ref.replace(/\d+$/, "")) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export async function readXlsxFirstSheet(buf: ArrayBuffer): Promise<string[][]> {
  const read = zipEntries(buf);

  // The first sheet in tab order, resolved through the workbook relationships
  // rather than assumed to be sheet1.xml.
  let sheetPath = "xl/worksheets/sheet1.xml";
  const workbook = await read("xl/workbook.xml");
  const rels = await read("xl/_rels/workbook.xml.rels");
  if (workbook && rels) {
    const first = all(xml(workbook), "sheet")[0];
    const rid =
      first?.getAttributeNS(
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
        "id",
      ) ?? first?.getAttribute("r:id");
    const target = all(xml(rels), "Relationship")
      .find((r) => r.getAttribute("Id") === rid)
      ?.getAttribute("Target");
    if (target) sheetPath = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
  }

  const sharedXml = await read("xl/sharedStrings.xml");
  const shared = sharedXml
    ? all(xml(sharedXml), "si").map((si) => all(si, "t").map((t) => t.textContent ?? "").join(""))
    : [];

  const sheet = await read(sheetPath);
  if (!sheet) throw new Error("The workbook has no readable worksheet.");

  const grid: string[][] = [];
  for (const row of all(xml(sheet), "row")) {
    const r = Number(row.getAttribute("r") ?? grid.length + 1) - 1;
    const cells: string[] = [];
    for (const c of all(row, "c")) {
      const ref = c.getAttribute("r");
      const i = ref ? columnIndex(ref) : cells.length;
      const type = c.getAttribute("t");
      const v = all(c, "v")[0]?.textContent ?? "";
      let value: string;
      if (type === "s") value = shared[Number(v)] ?? "";
      else if (type === "inlineStr") value = all(c, "t").map((t) => t.textContent ?? "").join("");
      else if (type === "b") value = v === "1" ? "TRUE" : "FALSE";
      else value = v;
      while (cells.length < i) cells.push("");
      cells[i] = value;
    }
    grid[r] = cells;
  }
  // Rows Excel skipped (entirely empty) become empty arrays, not holes.
  return Array.from(grid, (row) => row ?? []);
}
