"use client";

import Editor, { type Monaco, type OnMount, loader } from "@monaco-editor/react";
import type { ConsoleResult } from "@kvdb/dashboard-api";
import type * as MonacoApi from "monaco-editor";
import { useEffect, useRef, useState } from "react";
import { runCommand } from "../lib/api";
import { COMMANDS, History, commandLines } from "../lib/commands";
import { Card } from "./Card";

// Load the editor from this site (public/monaco, copied by scripts/copy-monaco.mjs), never from
// a CDN: no third-party script on a page that can run database commands (ADR-0011).
loader.config({ paths: { vs: "/monaco/vs" } });

interface Entry {
  id: number;
  input: string;
  result: ConsoleResult | "running";
}

/** A minimal language for the editor: the command word highlighted, quoted strings coloured. */
function registerLanguage(monaco: Monaco): void {
  if (monaco.languages.getLanguages().some((l: { id: string }) => l.id === "kvdb")) return;
  monaco.languages.register({ id: "kvdb" });
  monaco.languages.setMonarchTokensProvider("kvdb", {
    ignoreCase: true,
    keywords: [...COMMANDS],
    tokenizer: {
      root: [
        [/^\s*[a-z]+/, { cases: { "@keywords": "keyword", "@default": "identifier" } }],
        [/"([^"\\]|\\.)*"/, "string"],
        [/'[^']*'/, "string"],
      ],
    },
  });
  monaco.languages.registerCompletionItemProvider("kvdb", {
    provideCompletionItems: (model: MonacoApi.editor.ITextModel, position: MonacoApi.Position) => {
      const word = model.getWordUntilPosition(position);
      const before = model.getLineContent(position.lineNumber).slice(0, word.startColumn - 1);
      if (before.trim() !== "") return { suggestions: [] }; // commands only as the first word
      const range = {
        startLineNumber: position.lineNumber,
        endLineNumber: position.lineNumber,
        startColumn: word.startColumn,
        endColumn: word.endColumn,
      };
      return {
        suggestions: COMMANDS.map((name) => ({
          label: name,
          kind: monaco.languages.CompletionItemKind.Keyword,
          insertText: name,
          range,
        })),
      };
    },
  });
}

/**
 * Editor themes: Monaco's own, with the background set to the card's surface colour
 * (globals.css), so the editor sits in the page instead of on a grey box.
 */
function defineThemes(monaco: Monaco): void {
  monaco.editor.defineTheme("kvdb-light", {
    base: "vs",
    inherit: true,
    rules: [],
    colors: { "editor.background": "#ffffff" },
  });
  monaco.editor.defineTheme("kvdb-dark", {
    base: "vs-dark",
    inherit: true,
    rules: [],
    colors: { "editor.background": "#191919" },
  });
}

/** Follows the system's light or dark setting, as the rest of the page does. */
function useEditorTheme(): string {
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    setDark(query.matches);
    const onChange = (event: MediaQueryListEvent) => setDark(event.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  return dark ? "kvdb-dark" : "kvdb-light";
}

/**
 * The command console. Enter runs (Shift+Enter adds a line; each line is one command, run in
 * order), Up and Down walk the history. Replies are shown as kvdb-cli shows them: labelled, with
 * unprintable bytes escaped. React puts them in the page as text, never as HTML.
 */
export function Console(props: { onReady?: (insert: (text: string) => void) => void }) {
  const theme = useEditorTheme();
  const [entries, setEntries] = useState<Entry[]>([]);
  const history = useRef(new History());
  const nextId = useRef(0);
  const log = useRef<HTMLDivElement>(null);

  useEffect(() => {
    log.current?.scrollTo({ top: log.current.scrollHeight });
  }, [entries]);

  async function run(text: string): Promise<void> {
    for (const line of commandLines(text)) {
      history.current.add(line);
      const id = nextId.current++;
      setEntries((all) => [...all, { id, input: line, result: "running" }]);
      const result = await runCommand(line);
      setEntries((all) => all.map((e) => (e.id === id ? { ...e, result } : e)));
      // The API or the server is unreachable: the next lines would fail the same way.
      if (!result.ok && result.status === 502) break;
    }
  }

  const onMount: OnMount = (editor, monaco) => {
    registerLanguage(monaco);
    const model = editor.getModel();
    if (model) monaco.editor.setModelLanguage(model, "kvdb");
    editor.focus();

    const setText = (text: string) => {
      editor.setValue(text);
      const last = editor.getModel()?.getLineCount() ?? 1;
      editor.setPosition({
        lineNumber: last,
        column: editor.getModel()?.getLineMaxColumn(last) ?? 1,
      });
    };
    // Hand the page a way to put text in the editor (the guide's "Try" buttons). It doesn't
    // run: the user reads the command, then presses Enter.
    props.onReady?.((text) => {
      setText(text);
      editor.focus();
    });

    // Every key binding waits while the completion list is open: there Enter and the arrows
    // belong to the list.
    const precondition = "!suggestWidgetVisible";
    editor.addAction({
      id: "kvdb.run",
      label: "Run",
      keybindings: [monaco.KeyCode.Enter],
      precondition,
      run: () => {
        const text = editor.getValue();
        if (commandLines(text).length === 0) return;
        editor.setValue("");
        void run(text);
      },
    });
    editor.addAction({
      id: "kvdb.historyBack",
      label: "Previous command",
      keybindings: [monaco.KeyCode.UpArrow],
      precondition,
      run: () => {
        if ((editor.getPosition()?.lineNumber ?? 1) > 1) {
          editor.trigger("keyboard", "cursorUp", null);
          return;
        }
        const previous = history.current.back(editor.getValue());
        if (previous !== undefined) setText(previous);
      },
    });
    editor.addAction({
      id: "kvdb.historyForward",
      label: "Next command",
      keybindings: [monaco.KeyCode.DownArrow],
      precondition,
      run: () => {
        const line = editor.getPosition()?.lineNumber ?? 1;
        if (line < (editor.getModel()?.getLineCount() ?? 1)) {
          editor.trigger("keyboard", "cursorDown", null);
          return;
        }
        const next = history.current.forward();
        if (next !== undefined) setText(next);
      },
    });
  };

  return (
    <Card
      title="Console"
      aside={
        <button type="button" onClick={() => setEntries([])} className="hover:text-ink">
          Clear
        </button>
      }
    >
      <div
        ref={log}
        className="mb-3 h-64 overflow-auto rounded-md border border-line p-3 font-mono text-xs"
        aria-live="polite"
      >
        {entries.length === 0 && (
          <p className="text-ink-2">
            Type a command, for example SET greeting &quot;hello world&quot;, and press Enter.
          </p>
        )}
        {entries.map((entry) => (
          <div key={entry.id} className="mb-2">
            <div className="text-ink-2">&gt; {entry.input}</div>
            <Reply result={entry.result} />
          </div>
        ))}
      </div>
      <div className="overflow-hidden rounded-md border border-line">
        <Editor
          height="72px"
          defaultLanguage="plaintext"
          theme={theme}
          beforeMount={defineThemes}
          onMount={onMount}
          loading={<div className="p-2 text-xs text-ink-2">Loading editor…</div>}
          options={{
            minimap: { enabled: false },
            lineNumbers: "off",
            glyphMargin: false,
            folding: false,
            lineDecorationsWidth: 8,
            scrollBeyondLastLine: false,
            renderLineHighlight: "none",
            overviewRulerLanes: 0,
            wordWrap: "on",
            fontSize: 13,
            automaticLayout: true,
            ariaLabel: "Command input",
          }}
        />
      </div>
      <p className="mt-2 text-xs text-ink-2">Enter runs · Shift+Enter new line · ↑ ↓ history</p>
    </Card>
  );
}

function Reply(props: { result: Entry["result"] }) {
  const { result } = props;
  if (result === "running") return <div className="text-ink-2">…</div>;
  if (!result.ok) {
    const note =
      result.sent === "maybe" ? " (it may have reached the server: check before retrying)" : "";
    return (
      <div>
        <span aria-hidden className="text-critical">
          ✕{" "}
        </span>
        {result.error}
        <span className="text-ink-2">{note}</span>
      </div>
    );
  }
  if (result.reply.kind === "error") {
    return (
      <div>
        <span aria-hidden className="text-critical">
          ✕{" "}
        </span>
        {result.reply.display}
      </div>
    );
  }
  return <pre className="whitespace-pre-wrap break-all">{result.reply.display}</pre>;
}
