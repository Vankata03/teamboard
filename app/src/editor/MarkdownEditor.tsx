import { useEffect, useRef } from "react";
import { EditorSelection, EditorState, RangeSetBuilder } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType, keymap, placeholder } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { tags } from "@lezer/highlight";
import { isWebLink } from "../backend/backend";
import { useModel } from "../model";
import { IS_MAC } from "../platform";

/**
 * Notes editor in the style of Obsidian's Live Preview, as the Mac app has it: the line with the
 * caret shows its Markdown, every other line (all of them once focus leaves) shows formatted, with
 * the marks hidden, list marks drawn as bullets, and `- [ ]` as a checkbox that toggles. ⌘-click
 * (Ctrl-click elsewhere) on a link opens it in the browser.
 */
interface Props {
  value: string;
  placeholder?: string;
  onChange(value: string): void;
  onBlur?(): void;
}

export function MarkdownEditor({ value, placeholder: hint, onChange, onBlur }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const handlers = useRef({ onChange, onBlur });
  handlers.current = { onChange, onBlur };

  useEffect(() => {
    view.current = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: value,
        extensions: [
          history(),
          keymap.of([...defaultKeymap, ...historyKeymap, ...formatKeymap]),
          markdown({ base: markdownLanguage }),
          syntaxHighlighting(markdownStyle),
          livePreview,
          EditorView.lineWrapping,
          placeholder(hint ?? ""),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) handlers.current.onChange(update.state.doc.toString());
            if (update.focusChanged && !update.view.hasFocus) handlers.current.onBlur?.();
          }),
        ],
      }),
    });
    return () => view.current?.destroy();
    // The editor is made once; outside changes to `value` come in through the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const editor = view.current;
    if (editor && editor.state.doc.toString() !== value && !editor.hasFocus) {
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value } });
    }
  }, [value]);

  return <div ref={host} className="markdown-editor" />;
}

/** ⌘B and ⌘I (Ctrl on Windows and Linux) wrap the selection. */
const wrap = (mark: string) => (view: EditorView) => {
  view.dispatch(
    view.state.changeByRange((range) => ({
      changes: [
        { from: range.from, insert: mark },
        { from: range.to, insert: mark },
      ],
      range: EditorSelection.range(range.from + mark.length, range.to + mark.length),
    })),
  );
  return true;
};
const formatKeymap = [
  { key: "Mod-b", run: wrap("**") },
  { key: "Mod-i", run: wrap("*") },
];

const markdownStyle = HighlightStyle.define([
  { tag: tags.heading1, fontSize: "1.5em", fontWeight: "700" },
  { tag: tags.heading2, fontSize: "1.3em", fontWeight: "700" },
  { tag: tags.heading3, fontSize: "1.15em", fontWeight: "650" },
  { tag: [tags.heading4, tags.heading5, tags.heading6], fontWeight: "650" },
  { tag: tags.strong, fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: [tags.link, tags.url], color: "var(--accent)", textDecoration: "underline" },
  { tag: tags.monospace, fontFamily: "var(--mono)", background: "var(--code-bg)", borderRadius: "4px" },
  { tag: tags.quote, color: "var(--text-2)" },
  { tag: [tags.processingInstruction, tags.meta], color: "var(--text-3)" },
]);

class BulletWidget extends WidgetType {
  toDOM() {
    const span = document.createElement("span");
    span.className = "md-bullet";
    span.textContent = "•";
    return span;
  }
}

class CheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }
  eq(other: CheckboxWidget) {
    return other.checked === this.checked;
  }
  toDOM() {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = this.checked;
    box.className = "md-checkbox";
    return box;
  }
  ignoreEvent() {
    return false;
  }
}

/** Marks hidden away from the caret's line. */
const HIDDEN = new Set(["HeaderMark", "EmphasisMark", "CodeMark", "StrikethroughMark", "QuoteMark", "LinkMark", "URL"]);

function decorate(view: EditorView): DecorationSet {
  const { state } = view;
  const focused = view.hasFocus;
  const caretLines = new Set(state.selection.ranges.map((range) => state.doc.lineAt(range.head).number));
  const onCaretLine = (from: number, to: number) =>
    focused && [...caretLines].some((line) => line >= state.doc.lineAt(from).number && line <= state.doc.lineAt(to).number);
  const builder = new RangeSetBuilder<Decoration>();
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter: (node) => {
        if (onCaretLine(node.from, node.to)) return;
        if (node.name === "ListMark") {
          const text = state.sliceDoc(node.from, node.to);
          const isTask = node.node.parent?.getChild("Task") != null;
          if (isTask) builder.add(node.from, Math.min(node.to + 1, state.doc.length), Decoration.replace({}));
          else if (text === "-" || text === "*" || text === "+") builder.add(node.from, node.to, Decoration.replace({ widget: new BulletWidget() }));
        } else if (node.name === "TaskMarker") {
          const checked = /x/i.test(state.sliceDoc(node.from, node.to));
          builder.add(node.from, node.to, Decoration.replace({ widget: new CheckboxWidget(checked) }));
        } else if (HIDDEN.has(node.name)) {
          // A heading's mark takes its trailing space with it.
          const end = node.name === "HeaderMark" && state.sliceDoc(node.to, node.to + 1) === " " ? node.to + 1 : node.to;
          if (node.name === "URL" && node.node.parent?.name !== "Link") return;
          builder.add(node.from, end, Decoration.replace({}));
        }
      },
    });
  }
  return builder.finish();
}

/** The web link under the pointer: a `[text](url)` link, an `<url>` autolink, or a bare URL. */
function linkAt(view: EditorView, event: MouseEvent): string | null {
  const at = view.posAtCoords({ x: event.clientX, y: event.clientY });
  if (at === null) return null;
  for (let node: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null = syntaxTree(view.state).resolveInner(at, 1); node; node = node.parent) {
    if (node.name === "URL" || node.name === "Link" || node.name === "Autolink") {
      const url = node.name === "URL" ? node : node.getChild("URL");
      const text = url ? view.state.sliceDoc(url.from, url.to) : "";
      return isWebLink(text) ? text : null;
    }
  }
  // A bare URL that GFM's autolinking left as text.
  const line = view.state.doc.lineAt(at);
  for (const match of line.text.matchAll(/(?:https?:\/\/|mailto:)[^\s<>()]+/gi)) {
    const from = line.from + match.index;
    if (at >= from && at <= from + match[0].length) return match[0];
  }
  return null;
}

const livePreview = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = decorate(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.viewportChanged || update.focusChanged) {
        this.decorations = decorate(update.view);
      }
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
    eventHandlers: {
      // Clicking a drawn checkbox toggles `[ ]` and `[x]` in the text; ⌘/Ctrl-click opens a link.
      mousedown(event, view) {
        if (IS_MAC ? event.metaKey : event.ctrlKey) {
          const url = linkAt(view, event);
          if (url) {
            useModel.getState().openExternal(url);
            event.preventDefault();
            return true;
          }
        }
        const target = event.target as HTMLElement;
        if (!target.classList.contains("md-checkbox")) return false;
        const at = view.posAtDOM(target);
        const mark = view.state.sliceDoc(at, at + 3);
        view.dispatch({ changes: { from: at, to: at + 3, insert: /x/i.test(mark) ? "[ ]" : "[x]" } });
        event.preventDefault();
        return true;
      },
    },
  },
);
