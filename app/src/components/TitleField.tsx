import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useModel } from "../model";
import { Lane, Task } from "../backend/types";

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
 * What a title field held when its card was drawn anew, because somebody else moved the item to
 * another lane: the field on the new card goes on with it.
 */
let interrupted: { id: string; opened: string; text: string; at: number } | null = null;

/**
 * A work item's title edited in place, on its card or row. Enter or leaving the field saves, Escape
 * cancels, and an empty title changes nothing.
 */
export function TitleField({ task, onClose }: { task: Task; onClose(): void }) {
  const editTask = useModel((state) => state.editTask);
  const [resumed] = useState(() => (interrupted?.id === task.id && performance.now() - interrupted.at < 1000 ? interrupted : null));
  const [text, setText] = useState(resumed?.text ?? task.title);
  /** The title the edit started from: one that wasn't touched here is left alone. */
  const [opened] = useState(resumed?.opened ?? task.title);
  const field = useAutoHeight(text);
  const done = useRef(false);
  const latest = useRef(text);
  latest.current = text;

  useEffect(() => {
    field.current?.focus();
    if (resumed) field.current?.setSelectionRange(resumed.text.length, resumed.text.length);
    else field.current?.select();
    return () => {
      if (!done.current) interrupted = { id: task.id, opened, text: latest.current, at: performance.now() };
    };
    // Once, when the field opens and closes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Closing takes the focus away, which would end the edit a second time.
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    const title = text.trim();
    if (save && title && title !== opened) editTask(task.id, { title });
    onClose();
  };

  return (
    <textarea
      ref={field}
      className="title-field"
      aria-label="Rename"
      rows={1}
      value={text}
      onChange={(event) => setText(oneLine(event.target.value))}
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
  const field = useAutoHeight(text);
  const card = useRef<HTMLDivElement>(null);
  // One at a time, so items typed quickly land in the order they were typed.
  const adding = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    field.current?.focus();
    card.current?.scrollIntoView({ block: "nearest" });
  }, [field]);

  const add = () => {
    const title = text.trim();
    if (!title) return;
    setText("");
    adding.current = adding.current.then(async () => {
      const added = await addTask(lane.id, title);
      // Refused: the title comes back, unless the next one is being typed.
      if (!added) setText((current) => current || title);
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
