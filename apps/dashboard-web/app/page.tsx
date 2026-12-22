"use client";

import { Console } from "../components/Console";
import { Charts } from "../components/Charts";
import { Header } from "../components/Header";
import { Segments } from "../components/Segments";
import { Tiles } from "../components/Tiles";
import { useLive } from "../lib/live";

/**
 * The whole dashboard is this one page. It is exported as static HTML; everything live comes in
 * over the WebSocket after it loads (useLive), so the page itself never changes.
 */
export default function Page() {
  const live = useLive();
  const latest = live.points.at(-1);
  return (
    <main className="mx-auto flex max-w-7xl flex-col gap-6 p-6">
      <Header link={live.link} status={live.status} latest={latest} />
      <Tiles latest={latest} />
      <Charts points={live.points} />
      <div className="grid gap-6 lg:grid-cols-2">
        <Segments latest={latest} />
        <Console />
      </div>
    </main>
  );
}
