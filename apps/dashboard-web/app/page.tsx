"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Console } from "../components/Console";
import { Charts } from "../components/Charts";
import { Guide } from "../components/Guide";
import { Header } from "../components/Header";
import { Segments } from "../components/Segments";
import { Tiles } from "../components/Tiles";
import { useLive } from "../lib/live";

const GUIDE_KEY = "kvdb.guideOpen";

export default function Page() {
  const live = useLive();
  const latest = live.points.at(-1);

  // The guide panel: open or closed, remembered across visits. Read after the first render,
  // because the static HTML is built without a browser and must match it.
  const [guideOpen, setGuideOpen] = useState(false);
  useEffect(() => {
    setGuideOpen(localStorage.getItem(GUIDE_KEY) === "1");
  }, []);
  const showGuide = useCallback((open: boolean) => {
    setGuideOpen(open);
    localStorage.setItem(GUIDE_KEY, open ? "1" : "0");
  }, []);
  const closeGuide = useCallback(() => showGuide(false), [showGuide]);

  // The console gives us its "put this text in the editor" function once Monaco has loaded.
  const insert = useRef<((text: string) => void) | null>(null);
  const onConsoleReady = useCallback((fn: (text: string) => void) => {
    insert.current = fn;
  }, []);
  const tryLine = useCallback(
    (line: string) => {
      insert.current?.(line);
      // On a small screen the guide covers the console: close it so the user sees the command.
      if (!window.matchMedia("(min-width: 1024px)").matches) showGuide(false);
      document.getElementById("console")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    },
    [showGuide],
  );

  return (
    <>
      {guideOpen && (
        <>
          {/* Small screens: the guide covers the page, and a click outside it closes it. */}
          <div
            aria-hidden
            onClick={closeGuide}
            className="fixed inset-0 z-30 bg-black/40 lg:hidden"
          />
          <Guide onClose={closeGuide} onTry={tryLine} />
        </>
      )}
      {/* Large screens: the guide sits beside the page, which moves right to make room. */}
      <div className={guideOpen ? "lg:pl-[28rem]" : undefined}>
        <main className="mx-auto flex max-w-7xl flex-col gap-6 p-6">
          <Header
            link={live.link}
            status={live.status}
            latest={latest}
            guideOpen={guideOpen}
            onGuide={() => showGuide(!guideOpen)}
          />
          <Tiles latest={latest} />
          <Charts points={live.points} />
          <div className="grid gap-6 lg:grid-cols-2">
            <Segments latest={latest} />
            <div id="console">
              <Console onReady={onConsoleReady} />
            </div>
          </div>
        </main>
      </div>
    </>
  );
}
