"use client";

import { useEffect, useState, useTransition } from "react";

import { Badge, Button, Icon } from "@/components/ui";
import { parseCsv } from "@/lib/csv";
import { importRouteBook, type RouteImportResult } from "@/lib/data/routes";
import {
  nameKey,
  parseRouteBook,
  routeVehicleLabel,
  type ParsedRouteBook,
  type RouteBook,
} from "@/lib/preferred-routes";
import { readXlsxFirstSheet } from "@/lib/xlsx";

const MAX_BYTES = 10 * 1024 * 1024;

/**
 * Load the route book spreadsheet: pick a file, see what it holds, import.
 *
 * Read in the browser (first sheet of an .xlsx, or a CSV); the server only
 * receives the parsed rows. Re-importing a newer sheet updates what it fills
 * and never deletes — see `importRouteBook`.
 */
export function ImportRouteBook({
  book,
  onClose,
  onDone,
}: {
  book: RouteBook;
  onClose: () => void;
  onDone: () => void;
}) {
  const [fileName, setFileName] = useState<string | null>(null);
  const [parsed, setParsed] = useState<ParsedRouteBook | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<RouteImportResult | null>(null);
  const [reading, setReading] = useState(false);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const read = async (file: File) => {
    setError(null);
    setParsed(null);
    setResult(null);
    setFileName(file.name);
    if (file.size > MAX_BYTES) return setError("That file is over 10 MB.");
    setReading(true);
    try {
      let cells: string[][];
      if (/\.csv$/i.test(file.name)) {
        const table = parseCsv(await file.text());
        cells = [table.headers, ...table.rows];
      } else {
        cells = await readXlsxFirstSheet(await file.arrayBuffer());
      }
      const book = parseRouteBook(cells);
      if (book.rows.length === 0) setError(book.warnings[0] ?? "No customers found in that file.");
      else setParsed(book);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not read that file.");
    } finally {
      setReading(false);
    }
  };

  const existingRoutes = new Set(book.routes.map((r) => r.name.trim().toLowerCase()));
  const existingCodes = new Set(book.customers.map((c) => c.customer_code).filter(Boolean));
  const existingNames = new Set(book.customers.map((c) => nameKey(c.customer_name)));
  const newRoutes = parsed?.routes.filter((r) => !existingRoutes.has(r.name.toLowerCase())) ?? [];
  const known = parsed
    ? parsed.rows.filter(
        (r) =>
          (r.customer.customer_code && existingCodes.has(r.customer.customer_code)) ||
          existingNames.has(nameKey(r.customer.customer_name)),
      ).length
    : 0;

  const runImport = () =>
    parsed &&
    startTransition(async () => {
      setError(null);
      const res = await importRouteBook(parsed.rows);
      if (!res.ok) setError(res.message);
      else {
        setResult(res);
        onDone();
      }
    });

  return (
    <>
      <div
        className="fixed inset-0 z-50 bg-ink/25 backdrop-blur-[1px]"
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Import route book"
        className="fixed inset-x-3 top-[5vh] z-50 mx-auto flex max-h-[90vh] max-w-3xl flex-col overflow-hidden rounded-lg border border-hairline bg-surface shadow-pop"
      >
        <header className="flex items-start justify-between gap-3 border-b border-hairline px-6 py-4">
          <div>
            <p className="font-mono text-label uppercase text-ink-subtle">Routes</p>
            <h2 className="text-title text-ink">Import route book</h2>
            <p className="mt-0.5 text-body-sm text-ink-muted">
              The spreadsheet with one row per customer: Code, Name, Address, Post Code,
              Points Group Name and the route beside it, plus Door, Parking, Delivery time,
              Pallet, Cage, Van/Truck and Frequently. Re-importing a newer copy updates
              what it fills in and never deletes anything.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded-sm p-1.5 text-ink-subtle transition-colors hover:bg-surface-muted hover:text-ink"
          >
            <Icon name="close" className="text-[20px]" />
          </button>
        </header>

        <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
          <label className="flex cursor-pointer items-center gap-3 rounded-lg border border-dashed border-hairline-strong px-4 py-5 transition-colors hover:bg-surface-muted">
            <Icon name="upload_file" className="text-[24px] text-ink-subtle" />
            <span className="text-body-sm text-ink">
              {reading ? "Reading…" : fileName ?? "Choose the .xlsx or .csv file"}
            </span>
            <input
              type="file"
              accept=".xlsx,.csv"
              className="sr-only"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void read(f);
                e.target.value = "";
              }}
            />
          </label>

          {parsed && !result ? (
            <section className="space-y-3">
              <div className="flex flex-wrap gap-2">
                <Badge tone="brand">{parsed.rows.length} customers</Badge>
                <Badge tone="neutral">{parsed.routes.length} routes</Badge>
                {newRoutes.length > 0 ? <Badge tone="ok">{newRoutes.length} new routes</Badge> : null}
                {known > 0 ? <Badge tone="warn">{known} already on file — updated</Badge> : null}
              </div>
              {parsed.warnings.map((w) => (
                <p key={w} className="flex items-start gap-2 text-caption text-warn">
                  <Icon name="warning" className="mt-px text-[16px]" />
                  {w}
                </p>
              ))}
              <div className="max-h-72 overflow-y-auto rounded-sm border border-hairline">
                <table className="w-full text-body-sm">
                  <thead>
                    <tr className="bg-surface-muted text-left font-mono text-label uppercase text-ink-subtle">
                      <th className="px-3 py-2">Route</th>
                      <th className="px-3 py-2">Vehicle</th>
                      <th className="px-3 py-2 text-right">Customers</th>
                    </tr>
                  </thead>
                  <tbody>
                    {parsed.routes.map((r) => (
                      <tr key={r.name} className="border-t border-hairline">
                        <td className="px-3 py-1.5 text-ink">
                          {r.name}
                          {!existingRoutes.has(r.name.toLowerCase()) ? (
                            <span className="ml-2 font-mono text-label uppercase text-ok">new</span>
                          ) : null}
                          {r.area && r.area.toLowerCase() !== r.name.toLowerCase() ? (
                            <span className="block text-caption text-ink-subtle">{r.area}</span>
                          ) : null}
                        </td>
                        <td className="px-3 py-1.5 text-caption text-ink-muted">
                          {routeVehicleLabel(r.vehicle_type)}
                        </td>
                        <td className="px-3 py-1.5 text-right font-mono text-data-sm tabular">
                          {parsed.rows.filter((x) => x.route === r.name).length}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}

          {result ? (
            <p className="flex items-start gap-2 rounded-sm border border-ok-border bg-ok-soft px-3 py-2.5 text-body-sm text-ink">
              <Icon name="check_circle" className="mt-px text-[18px] text-ok" />
              Imported: {result.routesCreated} new route{result.routesCreated === 1 ? "" : "s"},{" "}
              {result.customersCreated} new customer{result.customersCreated === 1 ? "" : "s"},{" "}
              {result.customersUpdated} updated.
            </p>
          ) : null}

          {error ? (
            <p className="rounded-sm border border-danger-border bg-danger-soft px-3 py-2 text-body-sm text-danger">
              {error}
            </p>
          ) : null}
        </div>

        <footer className="flex justify-end gap-2 border-t border-hairline px-6 py-3">
          <Button variant="ghost" onClick={onClose}>
            {result ? "Close" : "Cancel"}
          </Button>
          {!result ? (
            <Button
              variant="primary"
              icon={pending ? "progress_activity" : "upload"}
              disabled={!parsed || pending}
              onClick={runImport}
            >
              {pending ? "Importing…" : parsed ? `Import ${parsed.rows.length} customers` : "Import"}
            </Button>
          ) : null}
        </footer>
      </div>
    </>
  );
}
