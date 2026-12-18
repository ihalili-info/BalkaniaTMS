import type { Metadata } from "next";

import { Page, PageHeader } from "@/components/ui";
import { getRouteBook } from "@/lib/data/routes";

import { RoutesManager } from "./routes-manager";

export const metadata: Metadata = { title: "Routes" };

export default async function RoutesPage() {
  const book = await getRouteBook();

  return (
    <Page>
      <PageHeader
        eyebrow="Dispatch"
        title="Routes"
        description="The route book: which run serves each customer, plus what the driver needs to know on arrival. Auto-plan can group orders by these runs instead of by distance."
      />
      <RoutesManager book={book} />
    </Page>
  );
}
