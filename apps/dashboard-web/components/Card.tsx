import type { ReactNode } from "react";

/** The panel every section sits in: surface colour, hairline border, a title and an aside. */
export function Card(props: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-lg border border-line bg-surface p-4">
      <div className="mb-3 flex items-baseline justify-between gap-4">
        <h2 className="text-sm font-semibold">{props.title}</h2>
        {props.aside !== undefined && <div className="text-xs text-ink-2">{props.aside}</div>}
      </div>
      {props.children}
    </section>
  );
}
