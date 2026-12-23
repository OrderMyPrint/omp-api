/** One CSV file: every field quoted, spreadsheet formulas neutralised. */
export function toCsv(rows: unknown[][]) {
  const cell = (v: unknown) => {
    const s = v instanceof Date ? v.toISOString() : String(v ?? "");
    // A leading minus is kept for plain amounts (credit notes); anything else that could run as a formula isn't.
    const safe = /^[=+\-@\t\r]/.test(s) && !/^-\d+(\.\d+)?$/.test(s) ? `'${s}` : s;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  return rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}
