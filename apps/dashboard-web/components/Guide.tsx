"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  COMMAND_DOCS,
  type CommandDoc,
  ERROR_DOCS,
  type Fact,
  LIMITS,
  NOT_YET,
  PERFORMANCE,
  ROADMAP,
  SERVER_OPTIONS,
} from "../lib/guide";

/** The chapters, in reading order: id for the link, title for the nav. */
const CHAPTERS = [
  ["overview", "Overview"],
  ["start", "Quick start"],
  ["commands", "Commands"],
  ["writing", "Writing commands"],
  ["errors", "Errors"],
  ["inside", "How it works"],
  ["durability", "Durability"],
  ["performance", "Performance"],
  ["limits", "Limits"],
  ["not-yet", "Not (yet) in kvdb"],
  ["config", "Configuration"],
  ["roadmap", "Roadmap"],
] as const;

/**
 * "The kvdb book": a side panel on the left with everything a user needs to know about this
 * database: what it offers, every command with examples to try, how it works, how fast it is
 * and what it doesn't do. The content is in lib/guide.ts.
 */
export function Guide(props: { onClose: () => void; onTry: (line: string) => void }) {
  const [filter, setFilter] = useState("");
  const body = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);

  // Focus starts on the close button when the panel opens, so keyboard users land inside it.
  // Only on open: the page re-renders every second with live data, and focus must stay put.
  useEffect(() => {
    close.current?.focus();
  }, []);

  // Esc closes the panel.
  const { onClose } = props;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Scroll the panel only. scrollIntoView would also scroll the page behind it.
  const jump = (id: string) => {
    const chapter = body.current?.querySelector<HTMLElement>(`#guide-${id}`);
    if (chapter) body.current?.scrollTo({ top: chapter.offsetTop - 16, behavior: "smooth" });
  };

  const words = filter.trim().toLowerCase();
  const commands = COMMAND_DOCS.filter(
    (c) =>
      words === "" ||
      [c.name, c.syntax, c.summary, ...c.examples].some((t) => t.toLowerCase().includes(words)),
  );

  return (
    <aside
      id="kvdb-guide"
      aria-label="kvdb guide"
      className="fixed inset-y-0 left-0 z-40 flex w-full max-w-md flex-col lg:w-[28rem] lg:max-w-none border-r border-line bg-surface shadow-xl lg:shadow-none"
    >
      <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-4">
        <div>
          <h2 className="text-base font-semibold">The kvdb book</h2>
          <p className="text-xs text-ink-2">What it does, every command, how it works</p>
        </div>
        <button
          ref={close}
          type="button"
          onClick={props.onClose}
          aria-label="Close the guide"
          className="rounded-md px-2 py-1 text-lg leading-none text-ink-2 hover:bg-grid hover:text-ink"
        >
          ×
        </button>
      </div>

      <nav aria-label="Chapters" className="flex flex-wrap gap-1.5 border-b border-line px-5 py-3">
        {CHAPTERS.map(([id, title]) => (
          <button
            key={id}
            type="button"
            onClick={() => jump(id)}
            className="rounded-full border border-line px-2.5 py-0.5 text-xs text-ink-2 hover:bg-grid hover:text-ink"
          >
            {title}
          </button>
        ))}
      </nav>

      <div ref={body} className="relative flex-1 overflow-y-auto px-5 py-4 text-sm leading-relaxed">
        <Chapter id="overview" title="What kvdb is">
          <P>
            kvdb is a <b>key-value database</b> written from scratch in TypeScript. You store a{" "}
            <b>value</b> under a <b>key</b> and get it back by that exact key, like a dictionary
            that lives on disk and survives restarts and crashes.
          </P>
          <P>
            It doesn&apos;t use SQL or MongoDB&apos;s query language. You send short <b>commands</b>{" "}
            in the style of Redis (<Code>SET</Code>, <Code>GET</Code>, <Code>DEL</Code>...) over
            TCP, using the Redis wire protocol (RESP).
          </P>
          <Facts
            facts={[
              { label: "Model", value: "Keys and values, both raw bytes" },
              {
                label: "Storage",
                value: "Append-only log on disk + index in memory (Bitcask design)",
              },
              { label: "Durability", value: "OK means fsynced to disk; crash recovery on start" },
              { label: "Access", value: "TCP port 7379: kvdb-cli, this dashboard, or any client" },
            ]}
          />
        </Chapter>

        <Chapter id="start" title="Quick start">
          <P>
            The easiest way to start is the <b>Console</b> on this page: type a command and press
            Enter. Every example in this guide has a <b>Try</b> button that puts it in the console
            for you; it runs only when you press Enter.
          </P>
          <Steps
            steps={[
              ["SET greeting hello", "store a value"],
              ["GET greeting", "read it back"],
              ["EXISTS greeting", "check it's there (1)"],
              ["DEL greeting", "delete it"],
              ["GET greeting", "now (nil)"],
            ]}
            onTry={props.onTry}
          />
          <P>From a terminal, the same commands work with the CLI:</P>
          <Pre>
            {`# interactive: type commands, Tab completes
node packages/cli/dist/main.js

# one command, then exit
node packages/cli/dist/main.js SET greeting hi

# the exact bytes, e.g. into a file
node packages/cli/dist/main.js --raw GET photo > p.jpg`}
          </Pre>
        </Chapter>

        <Chapter id="commands" title="Commands">
          <input
            type="search"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Filter commands…"
            aria-label="Filter commands"
            className="mb-3 w-full rounded-md border border-line bg-surface px-3 py-1.5 text-sm placeholder:text-ink-2"
          />
          {commands.length === 0 && <P>No command matches “{filter}”.</P>}
          {commands.map((doc) => (
            <CommandCard key={doc.name} doc={doc} onTry={props.onTry} />
          ))}
        </Chapter>

        <Chapter id="writing" title="Writing commands">
          <P>
            A command is words separated by spaces. The first word is the command; case doesn&apos;t
            matter.
          </P>
          <Facts
            facts={[
              {
                label: '"double quotes"',
                value:
                  'Group words: SET name "Abhay Tiwari". Escapes work inside: \\n \\r \\t \\" \\\\ and \\xHH for any byte.',
              },
              {
                label: "'single quotes'",
                value: "Group words, everything literal: handy for JSON, SET doc '{\"a\":1}'.",
              },
              {
                label: "Key names",
                value:
                  "Any bytes. A common habit is parts joined by colons: user:42:email, order:2026:1001.",
              },
              {
                label: "Several lines",
                value: "Shift+Enter adds a line; Enter runs each line in order.",
              },
              { label: "History", value: "↑ and ↓ bring back earlier commands." },
            ]}
          />
          <Examples
            lines={[
              'SET quote "She said \\"hi\\""',
              'SET doc \'{"name":"kvdb","stars":5}\'',
              'SET tab "a\\tb"',
            ]}
            onTry={props.onTry}
          />
        </Chapter>

        <Chapter id="errors" title="Errors">
          <P>Errors are shown with ✕. The first word is a code that programs can check.</P>
          <dl className="space-y-2">
            {ERROR_DOCS.map((e) => (
              <div key={e.code}>
                <dt className="font-mono text-xs font-semibold">{e.code}</dt>
                <dd className="text-ink-2">
                  {e.meaning}
                  {e.example !== undefined && (
                    <>
                      {" "}
                      <TryButton
                        line={e.example}
                        onTry={props.onTry}
                        label={`See it: ${e.example}`}
                      />
                    </>
                  )}
                </dd>
              </div>
            ))}
          </dl>
        </Chapter>

        <Chapter id="inside" title="How it works">
          <Diagram />
          <P>
            <b>Writes append.</b> A SET never changes data in place: it adds a <b>record</b> to the
            end of the current log file (a <b>segment</b>). Each record is an 11-byte header (a
            CRC32 checksum, the type, the key and value lengths), then the key, then the value. A
            DEL appends a <b>tombstone</b> record. Appending is the fastest thing a disk does, and a
            crash can only damage the very end of the file.
          </P>
          <P>
            <b>The index is in memory.</b> The <b>keydir</b> maps every key to where its newest
            value is on disk: segment, position, size. A GET is one lookup in memory plus one read
            from disk, however big the database is.
          </P>
          <P>
            <b>Segments and compaction.</b> When a segment reaches 64 MiB a new one starts. Old
            values and deleted keys stay in the old files as dead bytes until <Code>COMPACT</Code>{" "}
            copies only the live records into a new file, swaps it in atomically, and deletes the
            old ones. The Segments panel shows live and dead bytes per file.
          </P>
          <P>
            <b>Group commit.</b> Writes arriving at the same time share one write and one fsync, so
            64 writers are about 60× faster than one at a time, and nobody is told OK before their
            data is on disk.
          </P>
          <P>
            <b>The server.</b> Clients talk RESP over TCP. Each connection runs its commands in
            order, can send many without waiting (pipelining), and is slowed down rather than
            buffered without limit if it stops reading replies (backpressure).
          </P>
        </Chapter>

        <Chapter id="durability" title="Durability: what survives what">
          <Facts
            facts={[
              {
                label: "OK received",
                value:
                  "The record was written and fsynced: it survives a crash or power cut (default --sync always).",
              },
              {
                label: "Crash mid-write",
                value:
                  "On start, recovery reads every segment, checks each record's checksum, and cuts off a half-written last record (a torn tail).",
              },
              {
                label: "Damage in the middle",
                value: "Refused with CORRUPTED instead of silently losing or inventing data.",
              },
              {
                label: "Clean stop (Ctrl+C, docker stop)",
                value: "Finishes the commands already received, replies, flushes, then exits.",
              },
              {
                label: "--sync none",
                value:
                  "Faster; survives a crash of kvdb itself, but writes from the last moments can be lost if the machine loses power.",
              },
            ]}
          />
        </Chapter>

        <Chapter id="performance" title="Performance">
          <P>
            Measured with <Code>pnpm bench</Code> on a laptop with durable writes (fsync before OK).
            The tiles and charts on this page show your own numbers live.
          </P>
          <Facts facts={PERFORMANCE} />
          <P>
            Rule of thumb: reads cost one disk read; durable writes cost one fsync per batch, so
            throughput grows with the number of concurrent writers.
          </P>
        </Chapter>

        <Chapter id="limits" title="Limits">
          <Facts facts={LIMITS} />
        </Chapter>

        <Chapter id="not-yet" title="Not (yet) in kvdb">
          <Facts facts={NOT_YET} />
        </Chapter>

        <Chapter id="config" title="Configuration">
          <P>
            Every server option is a flag or an environment variable; the flag wins.{" "}
            <Code>--help</Code> lists them all.
          </P>
          <table className="w-full text-xs">
            <thead className="text-ink-2">
              <tr>
                <th className="py-1 text-left font-normal">Flag / variable</th>
                <th className="py-1 text-left font-normal">Default</th>
              </tr>
            </thead>
            <tbody>
              {SERVER_OPTIONS.map((o) => (
                <tr key={o.flag} className="border-t border-line align-top">
                  <td className="py-1.5 pr-2">
                    <div className="font-mono">{o.flag}</div>
                    <div className="font-mono text-ink-2">{o.env}</div>
                    <div className="text-ink-2">{o.meaning}</div>
                  </td>
                  <td className="py-1.5 font-mono">{o.fallback}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <P>With Docker, one command starts the database and this dashboard:</P>
          <Pre>docker compose up --build</Pre>
        </Chapter>

        <Chapter id="roadmap" title="Roadmap">
          <Facts facts={ROADMAP} />
        </Chapter>
      </div>
    </aside>
  );
}

function Chapter(props: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={`guide-${props.id}`} className="mb-8 scroll-mt-4">
      <h3 className="mb-2 text-sm font-semibold">{props.title}</h3>
      {props.children}
    </section>
  );
}

function P(props: { children: ReactNode }) {
  return <p className="mb-3">{props.children}</p>;
}

function Code(props: { children: ReactNode }) {
  return <code className="rounded bg-grid px-1 py-0.5 font-mono text-xs">{props.children}</code>;
}

function Pre(props: { children: ReactNode }) {
  return (
    <pre className="mb-3 overflow-x-auto rounded-md border border-line p-3 font-mono text-xs">
      {props.children}
    </pre>
  );
}

function Facts(props: { facts: Fact[] }) {
  return (
    <dl className="mb-3 space-y-2">
      {props.facts.map((f) => (
        <div key={f.label}>
          <dt className="text-xs font-semibold">{f.label}</dt>
          <dd className="text-ink-2">{f.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function TryButton(props: { line: string; onTry: (line: string) => void; label?: string }) {
  return (
    <button
      type="button"
      onClick={() => props.onTry(props.line)}
      title="Put this in the console (press Enter there to run it)"
      className="rounded border border-line px-1.5 py-0.5 text-xs text-ink hover:bg-grid"
    >
      {props.label ?? "Try"}
    </button>
  );
}

function Examples(props: { lines: string[]; onTry: (line: string) => void }) {
  return (
    <ul className="mb-3 space-y-1.5">
      {props.lines.map((line) => (
        <li key={line} className="flex items-center justify-between gap-2">
          <code className="truncate font-mono text-xs">{line}</code>
          <TryButton line={line} onTry={props.onTry} />
        </li>
      ))}
    </ul>
  );
}

function Steps(props: { steps: [string, string][]; onTry: (line: string) => void }) {
  return (
    <ol className="mb-3 space-y-1.5">
      {props.steps.map(([line, what], i) => (
        <li key={i} className="flex items-center justify-between gap-2">
          <span className="min-w-0 truncate">
            <span className="text-ink-2">{i + 1}.</span>{" "}
            <code className="font-mono text-xs">{line}</code>{" "}
            <span className="text-xs text-ink-2">{what}</span>
          </span>
          <TryButton line={line} onTry={props.onTry} />
        </li>
      ))}
    </ol>
  );
}

function CommandCard(props: { doc: CommandDoc; onTry: (line: string) => void }) {
  const { doc } = props;
  return (
    <article className="mb-4 rounded-md border border-line p-3">
      <div className="mb-1 flex items-baseline justify-between gap-2">
        <h4 className="font-mono text-sm font-semibold">{doc.name}</h4>
        {doc.writes === true && <span className="text-xs text-ink-2">changes data</span>}
      </div>
      <div className="mb-2 font-mono text-xs text-ink-2">{doc.syntax}</div>
      <p className="mb-2">{doc.summary}</p>
      <p className="mb-2 text-xs">
        <span className="font-semibold">Reply: </span>
        <span className="text-ink-2">{doc.reply}</span>
      </p>
      {doc.examples.length > 0 && <Examples lines={doc.examples} onTry={props.onTry} />}
      {doc.notes !== undefined && (
        <ul className="list-disc space-y-1 pl-4 text-xs text-ink-2">
          {doc.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
    </article>
  );
}

/** The layers a command goes through, top to bottom. */
function Diagram() {
  const layers: [string, string][] = [
    ["Clients", "kvdb-cli · this dashboard · your program"],
    ["TCP server :7379", "RESP protocol, one queue per connection"],
    ["Engine", "keydir in memory: key → segment, position, size"],
    ["Disk", "segment files: append-only records, CRC32 each"],
  ];
  return (
    <ol aria-label="Architecture" className="mb-4 flex flex-col items-stretch">
      {layers.map(([title, detail], i) => (
        <li key={title} className="flex flex-col items-center">
          {i > 0 && (
            <span aria-hidden className="text-ink-2">
              ↓
            </span>
          )}
          <div className="w-full rounded-md border border-line px-3 py-2 text-center">
            <div className="text-xs font-semibold">{title}</div>
            <div className="text-xs text-ink-2">{detail}</div>
          </div>
        </li>
      ))}
    </ol>
  );
}
