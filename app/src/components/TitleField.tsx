import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Begun, useModel } from "../model";
import { Lane, Task } from "../backend/types";
import { holdText, keepText, saveText, saveTextSoon, unsavedText } from "../unsaved";

/** Grows a text area to its text, up to the height its style allows. */
function useAutoHeight(text: string) {
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = "0";
    element.style.height = `${element.scrollHeight}px`;
  }, [text]);
  return field;
}

/** Titles are one line, however they were pasted. */
const oneLine = (text: string) => text.replace(/\s*[\r\n]+\s*/g, " ");

/** Enter, unless it only accepts what an input method suggests. */
const isEnter = (event: React.KeyboardEvent) => event.key === "Enter" && !event.nativeEvent.isComposing;

/**
 * A work item's title edited in place, on its card or row. Enter or leaving the field saves, Escape
 * cancels, and an empty title changes nothing. What is typed is kept until it's saved (`unsaved.ts`):
 * the field opens with it again after a save that failed, and goes on with it when the card is drawn
 * anew because somebody else moved the item to another lane.
 */
export function TitleField({ task, onClose }: { task: Task; onClose(): void }) {
  const [kept] = useState(() => unsavedText(task.id, "title")?.value);
  const [text, setText] = useState(kept ?? task.title);
  const field = useAutoHeight(text);
  const done = useRef(false);

  useEffect(() => {
    holdText(task.id, "title");
    field.current?.focus();
    if (kept !== undefined) field.current?.setSelectionRange(kept.length, kept.length);
    else field.current?.select();
    return () => {
      if (!done.current) saveTextSoon(task.id, "title");
    };
    // Once, when the field opens and closes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const type = (typed: string) => {
    setText(typed);
    keepText(task, "title", typed, false);
  };
  // Closing takes the focus away, which would end the edit a second time.
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    if (save) void saveText(task.id);
    else keepText(task, "title", "");
    onClose();
  };

  return (
    <textarea
      ref={field}
      className="title-field"
      aria-label="Rename"
      rows={1}
      value={text}
      onChange={(event) => type(oneLine(event.target.value))}
      onBlur={() => finish(true)}
      // Pressing in the field places the caret; it doesn't drag the card or select the row.
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === "Escape") finish(false);
        else if (isEnter(event) && !event.ctrlKey && !event.metaKey) {
          event.preventDefault();
          finish(true);
        }
      }}
    />
  );
}

/**
 * The field in a lane that adds work items: Enter adds one and the field stays for the next. Escape
 * closes it, and so does leaving it empty; text typed in it stays.
 */
export function NewTaskField({ lane, onClose }: { lane: Lane; onClose(): void }) {
  const addTask = useModel((state) => state.addTask);
  const [text, setText] = useState("");
  const latest = useRef(text);
  latest.current = text;
  const field = useAutoHeight(text);
  const card = useRef<HTMLDivElement>(null);
  // One at a time, so items typed quickly land in the order they were typed.
  const adding = useRef<Promise<void>>(Promise.resolve());
  /** What the title that came back into the field had already made. */
  const returned = useRef<Begun>({});

  useEffect(() => {
    field.current?.focus();
    card.current?.scrollIntoView({ block: "nearest" });
  }, [field]);

  const add = () => {
    const title = text.trim();
    if (!title) return;
    setText("");
    const begun = returned.current;
    returned.current = {};
    adding.current = adding.current.then(async () => {
      const added = await addTask(lane.id, title, begun);
      // Refused: the title comes back, unless the next one is being typed.
      if (!added && !latest.current) {
        returned.current = begun;
        setText(title);
      }
      window.requestAnimationFrame(() => card.current?.scrollIntoView({ block: "nearest" }));
    });
  };

  return (
    <div ref={card} className="card new-task-card">
      <textarea
        ref={field}
        className="title-field"
        aria-label={`New work item in ${lane.name}`}
        placeholder="Title"
        rows={1}
        value={text}
        onChange={(event) => setText(oneLine(event.target.value))}
        onBlur={() => !text.trim() && onClose()}
        onKeyDown={(event) => {
          if (event.key === "Escape") onClose();
          else if (isEnter(event) && !event.ctrlKey && !event.metaKey) {
            event.preventDefault();
            add();
          }
        }}
      />
    </div>
  );
}
