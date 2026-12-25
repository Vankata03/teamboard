import { useEffect, useRef, type CSSProperties } from "react";
import { Annotation, Compartment, EditorSelection, EditorState, Transaction, type Range } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType, keymap, placeholder } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { tags } from "@lezer/highlight";
import { copyText } from "../clipboard";
import { isWebLink } from "../backend/backend";
import { useModel } from "../model";
import { IS_MAC } from "../platform";
import { codeLanguage } from "./codeLanguages";

/**
 * Notes editor in the style of Obsidian's Live Preview, as the Mac app has it: the line with the
 * caret shows its Markdown, every other line (all of them once focus leaves) shows formatted, with
 * the marks hidden, list marks drawn as bullets, `- [ ]` as a checkbox that toggles, and `---` as a
 * rule. A fenced code block is one rounded panel with its language as a label, a copy button, and
 * its code colored. A click on a formatted link opens it, as in the Mac app; on the caret's line,
 * where links show their Markdown, it places the caret, and ⌘-click (Ctrl-click elsewhere) or
 * Alt+Enter opens. To edit a link, click beside it or move there with the keys. The editor is as tall as its text between `minHeight` and `maxHeight`, then scrolls inside its box.
 */
interface Props {
  value: string;
  placeholder?: string;
  /** The Mac app's task panel: 150 to 360; its work item sheet: 220 to 460. */
  minHeight?: number;
  maxHeight?: number;
  readOnly?: boolean;
  onChange(value: string): void;
  onBlur?(): void;
}

/** Marks text that came in from outside, which is not an edit of the user's. */
const fromOutside = Annotation.define<boolean>();
const editing = (readOnly: boolean) => [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)];

/** The one change that turns `before` into `after`, so the caret and the scrolling stay in the rest. */
function difference(before: string, after: string) {
  const most = Math.min(before.length, after.length);
  let start = 0;
  while (start < most && before[start] === after[start]) start++;
  let end = 0;
  while (end < most - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  return { from: start, to: before.length - end, insert: after.slice(start, after.length - end) };
}

export function MarkdownEditor({ value, placeholder: hint, minHeight = 150, maxHeight = 360, readOnly = false, onChange, onBlur }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const mode = useRef(new Compartment());
  /** What the user typed since `value` last caught up: coming back as `value`, it's no news. */
  const typed = useRef<string[]>([value]);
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
          markdown({ base: markdownLanguage, codeLanguages: codeLanguage }),
          syntaxHighlighting(markdownStyle),
          syntaxHighlighting(codeStyle),
          livePreview,
          mode.current.of(editing(readOnly)),
          EditorView.lineWrapping,
          placeholder(hint ?? ""),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !update.transactions.some((each) => each.annotation(fromOutside))) {
              const text = update.state.doc.toString();
              typed.current.push(text);
              handlers.current.onChange(text);
            }
            if (update.focusChanged && !update.view.hasFocus) handlers.current.onBlur?.();
          }),
        ],
      }),
    });
    return () => view.current?.destroy();
    // The editor is made once; outside changes to `value` come in through the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The caller decides whether text from outside replaces what's here, also under the caret.
  useEffect(() => {
    const editor = view.current;
    const at = typed.current.lastIndexOf(value);
    if (at >= 0) {
      typed.current.splice(0, at);
      return;
    }
    typed.current = [value];
    if (!editor) return;
    const before = editor.state.doc.toString();
    if (before !== value) editor.dispatch({ changes: difference(before, value), annotations: [fromOutside.of(true), Transaction.addToHistory.of(false)] });
  }, [value]);
  useEffect(() => view.current?.dispatch({ effects: mode.current.reconfigure(editing(readOnly)) }), [readOnly]);

  // On a short window the cap gives way, so a sheet with the editor still fits.
  const size = { "--editor-min": `${minHeight}px`, "--editor-max": `min(${maxHeight}px, 55vh)` } as CSSProperties;
  return <div ref={host} className="markdown-editor" style={size} />;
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
  {
    key: "Alt-Enter",
    run: (view: EditorView) => {
      const url = linkAt(view, view.state.selection.main.head);
      if (url) useModel.getState().openExternal(url);
      return url !== null;
    },
  },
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
  // Inline code's background is a mark (`md-inline-code`), so code in a fence doesn't get one per span.
  { tag: tags.monospace, fontFamily: "var(--mono)", fontSize: "0.92em" },
  { tag: tags.quote, color: "var(--text-2)" },
  { tag: [tags.processingInstruction, tags.meta], color: "var(--text-3)" },
]);

/**
 * Code in a fence, colored as the Mac app's `SyntaxHighlighter` does: keywords, strings, numbers,
 * comments, type names, keys, tags, and attributes. The colors are tokens in `styles.css`, one set
 * for light and one for dark.
 */
const codeStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.bool, tags.null, tags.atom, tags.self], color: "var(--syntax-keyword)" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.character], color: "var(--syntax-string)" },
  { tag: [tags.number, tags.unit], color: "var(--syntax-number)" },
  { tag: [tags.typeName, tags.className, tags.namespace], color: "var(--syntax-type)" },
  { tag: [tags.propertyName, tags.definition(tags.propertyName), tags.labelName], color: "var(--syntax-key)" },
  { tag: [tags.tagName, tags.angleBracket], color: "var(--syntax-tag)" },
  { tag: tags.attributeName, color: "var(--syntax-attribute)" },
  { tag: tags.comment, color: "var(--text-3)", fontStyle: "italic" },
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

/** A `---`, `***`, or `___` line away from the caret: a hairline across the editor. */
class RuleWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const rule = document.createElement("span");
    rule.className = "md-rule";
    rule.setAttribute("role", "separator");
    return rule;
  }
}

/** A fence line with a language, away from the caret: the language, small, as the panel's label. */
class CodeLabelWidget extends WidgetType {
  constructor(readonly label: string) {
    super();
  }
  eq(other: CodeLabelWidget) {
    return other.label === this.label;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = "md-code-label";
    span.textContent = this.label;
    return span;
  }
}

const COPY_ICON =
  '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M10.5 3.5V3A1.5 1.5 0 0 0 9 1.5H3.5A1.5 1.5 0 0 0 2 3v5.5A1.5 1.5 0 0 0 3.5 10H4" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>';
const CHECK_ICON =
  '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/**
 * The copy button in a code block's top right corner. It copies the block's code without its fence
 * lines and shows a check for a moment. It keeps its clicks to itself, so the caret stays put.
 */
class CopyButtonWidget extends WidgetType {
  constructor(readonly code: string) {
    super();
  }
  eq(other: CopyButtonWidget) {
    return other.code === this.code;
  }
  toDOM() {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "md-code-copy";
    button.title = "Copy code";
    button.setAttribute("aria-label", "Copy code");
    button.innerHTML = COPY_ICON;
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", (event) => {
      event.preventDefault();
      void copyText(this.code).then(() => {
        button.innerHTML = CHECK_ICON;
        button.classList.add("copied");
        setTimeout(() => {
          button.innerHTML = COPY_ICON;
          button.classList.remove("copied");
        }, 1200);
      });
    });
    return button;
  }
  ignoreEvent() {
    return true;
  }
}

/** Marks hidden away from the caret's line. */
const HIDDEN = new Set(["HeaderMark", "EmphasisMark", "CodeMark", "StrikethroughMark", "QuoteMark", "LinkMark", "URL"]);
const FENCE = /^\s*(`{3,}|~{3,})/;
type SyntaxNode = ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]>;

function decorate(view: EditorView): DecorationSet {
  const { state } = view;
  const { doc } = state;
  const focused = view.hasFocus;
  const caretLines = new Set(state.selection.ranges.map((range) => doc.lineAt(range.head).number));
  const isCaretLine = (line: number) => focused && caretLines.has(line);
  const onCaretLine = (from: number, to: number) => {
    if (!focused) return false;
    const first = doc.lineAt(from).number;
    const last = doc.lineAt(to).number;
    return [...caretLines].some((line) => line >= first && line <= last);
  };
  const ranges: Range<Decoration>[] = [];

  /** One rounded panel per fence: every line gets the panel's background, the fence lines fold. */
  const fences = new Set<number>();
  const fencedCode = (node: SyntaxNode) => {
    // A block that spans two visible ranges is met twice.
    if (fences.has(node.from)) return;
    fences.add(node.from);
    const first = doc.lineAt(node.from);
    const last = doc.lineAt(node.to);
    const closed = last.number > first.number && FENCE.test(last.text);
    const info = node.getChild("CodeInfo");
    const label = info ? state.sliceDoc(info.from, info.to) : "";
    const code: string[] = [];
    for (let number = first.number + 1; number <= (closed ? last.number - 1 : last.number); number++) code.push(doc.line(number).text);
    for (let number = first.number; number <= last.number; number++) {
      const line = doc.line(number);
      const isFence = number === first.number || (closed && number === last.number);
      const classes = ["md-code"];
      if (number === first.number) classes.push("md-code-first");
      if (number === last.number) classes.push("md-code-last");
      if (isFence && isCaretLine(number)) classes.push("md-code-fence");
      else if (isFence) {
        // Away from the caret a fence takes little room: the label on top, or just the panel's edge.
        const showLabel = number === first.number && label.trim() !== "";
        classes.push(showLabel ? "md-code-labelled" : "md-code-gap");
        if (line.length > 0) {
          ranges.push(Decoration.replace(showLabel ? { widget: new CodeLabelWidget(label.trim()) } : {}).range(line.from, line.to));
        }
      }
      ranges.push(Decoration.line({ class: classes.join(" ") }).range(line.from));
    }
    ranges.push(Decoration.widget({ widget: new CopyButtonWidget(code.join("\n")), side: -1 }).range(first.from));
  };

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter: (node) => {
        if (node.name === "FencedCode") {
          fencedCode(node.node);
          return false;
        }
        if (node.name === "InlineCode" && node.to > node.from) {
          ranges.push(Decoration.mark({ class: "md-inline-code" }).range(node.from, node.to));
        }
        if (onCaretLine(node.from, node.to)) return;
        // A link's text, or an address on its own: one click opens it.
        const url = node.name === "Link" ? node.node.getChild("URL") : node.name === "URL" && node.node.parent?.name !== "Link" ? node.node : null;
        if (url && node.to > node.from) {
          const target = state.sliceDoc(url.from, url.to);
          if (isWebLink(target)) ranges.push(Decoration.mark({ class: "md-link", attributes: { title: target } }).range(node.from, node.to));
        }
        if (node.name === "HorizontalRule") {
          ranges.push(Decoration.replace({ widget: new RuleWidget() }).range(node.from, node.to));
        } else if (node.name === "ListMark") {
          const text = state.sliceDoc(node.from, node.to);
          const isTask = node.node.parent?.getChild("Task") != null;
          if (isTask) ranges.push(Decoration.replace({}).range(node.from, Math.min(node.to + 1, doc.length)));
          else if (text === "-" || text === "*" || text === "+") ranges.push(Decoration.replace({ widget: new BulletWidget() }).range(node.from, node.to));
        } else if (node.name === "TaskMarker") {
          const checked = /x/i.test(state.sliceDoc(node.from, node.to));
          ranges.push(Decoration.replace({ widget: new CheckboxWidget(checked) }).range(node.from, node.to));
        } else if (HIDDEN.has(node.name)) {
          // A heading's mark takes its trailing space with it.
          const end = node.name === "HeaderMark" && state.sliceDoc(node.to, node.to + 1) === " " ? node.to + 1 : node.to;
          if (node.name === "URL" && node.node.parent?.name !== "Link") return;
          if (end > node.from) ranges.push(Decoration.replace({}).range(node.from, end));
        }
      },
    });
  }
  return Decoration.set(ranges, true);
}

/** The web link at a place in the text: a `[text](url)` link, an `<url>` autolink, or a bare URL. */
function linkAt(view: EditorView, at: number | null): string | null {
  if (at === null) return null;
  for (let node: SyntaxNode | null = syntaxTree(view.state).resolveInner(at, 1); node; node = node.parent) {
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

/** Opens the link when the button comes up near where it went down; a press dragged away opens nothing. */
function openOnRelease(url: string, press: MouseEvent) {
  const release = (event: MouseEvent) => {
    if (Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) <= 4) useModel.getState().openExternal(url);
  };
  window.addEventListener("mouseup", release, { once: true });
}

const pointerAt = (view: EditorView, event: MouseEvent) => view.posAtCoords({ x: event.clientX, y: event.clientY });

const livePreview = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = decorate(view);
    }
    update(update: ViewUpdate) {
      // A code block's language loads on first use and arrives as a new syntax tree.
      const treeChanged = syntaxTree(update.startState) !== syntaxTree(update.state);
      if (update.docChanged || update.selectionSet || update.viewportChanged || update.focusChanged || treeChanged) {
        this.decorations = decorate(update.view);
      }
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
    eventHandlers: {
      // Clicking a drawn checkbox toggles `[ ]` and `[x]` in the text; a click on a
      // formatted link, or a ⌘/Ctrl-click on any, opens it.
      mousedown(event, view) {
        if (IS_MAC ? event.metaKey : event.ctrlKey) {
          const url = linkAt(view, pointerAt(view, event));
          if (url) {
            useModel.getState().openExternal(url);
            event.preventDefault();
            return true;
          }
        }
        const target = event.target as HTMLElement;
        // Shift extends the selection and a second press selects words, as anywhere in the text.
        if (event.button === 0 && !event.shiftKey && !event.altKey && event.detail === 1 && target.closest(".md-link")) {
          const url = linkAt(view, pointerAt(view, event));
          if (url) {
            // The caret stays where it was, or this line would turn into Markdown under the pointer.
            event.preventDefault();
            openOnRelease(url, event);
            return true;
          }
        }
        if (!target.classList.contains("md-checkbox")) return false;
        if (view.state.readOnly) return true;
        const at = view.posAtDOM(target);
        const mark = view.state.sliceDoc(at, at + 3);
        view.dispatch({ changes: { from: at, to: at + 3, insert: /x/i.test(mark) ? "[ ]" : "[x]" } });
        event.preventDefault();
        return true;
      },
    },
  },
);
