import { useMemo, useState } from "react";
import {
  DndContext,
  DragEndEvent,
  DragOverEvent,
  DragOverlay,
  DragStartEvent,
  PointerSensor,
  KeyboardSensor,
  closestCorners,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Label, Lane, Module, Project, SwimlaneMove, Task, TaskStatus } from "../backend/types";
import { commandShortcut } from "../commands";
import { Menu, MenuItem } from "../components/Menu";
import { TaskChips } from "../components/TaskChips";
import { NewTaskField, TitleField } from "../components/TitleField";
import { Display, Group, groupKeyOf, groupsOf, swimlaneMove } from "../display";
import { useModel } from "../model";

/**
 * Task ids per cell, in board order: a cell is one lane in one swimlane, keyed `swimlane|lane`
 * (the swimlane part is empty without swimlanes). The board's own copy while a drag is under way.
 */
type Columns = Record<string, string[]>;

const cellKey = (group: string, laneId: string) => `${group}|${laneId}`;
const parseCell = (key: string) => {
  const at = key.lastIndexOf("|");
  return { group: key.slice(0, at), laneId: key.slice(at + 1) };
};

function columnsOf(groups: Group[], lanes: Lane[], tasks: Task[], groupOf: (task: Task) => string): Columns {
  const columns: Columns = {};
  for (const group of groups) for (const lane of lanes) columns[cellKey(group.key, lane.id)] = [];
  for (const task of [...tasks].sort((a, b) => a.sort_order - b.sort_order)) columns[cellKey(groupOf(task), task.lane_id)]?.push(task.id);
  return columns;
}

function cellOf(columns: Columns, id: string): string | undefined {
  return id in columns ? id : Object.keys(columns).find((cell) => columns[cell].includes(id));
}

interface BoardProps {
  project: Project;
  lanes: Lane[];
  tasks: Task[];
  labels: Label[];
  modules: Module[];
  display: Display;
  /** Items an unfinished item blocks: their cards show a Blocked chip. */
  blocked: string[];
  /** Opens the item's right-click menu. */
  onMenu(task: Task, x: number, y: number): void;
  /** True while filters hide some items: an empty lane then says nothing matches. */
  filtered: boolean;
  selectedId?: string;
  onSelect(task: Task): void;
  /**
   * `shown` is the drop cell's items as the board shows them after the drop; `swimlane` is set when
   * the item changed swimlane.
   */
  onMove(taskId: string, laneId: string, shown: string[], swimlane: SwimlaneMove | null): void;
}

export function Board({ project, lanes, tasks, labels, modules, display, blocked, onMenu, filtered, selectedId, onSelect, onMove }: BoardProps) {
  const chips = (task: Task) => <TaskChips task={task} labels={labels} modules={modules} display={display} blocked={blocked.includes(task.id)} />;
  const byId = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const by = display.swimlanes;
  const groups = useMemo(() => groupsOf(by, modules, labels), [by, modules, labels]);
  const groupOf = (task: Task) => groupKeyOf(task, by, labels);
  const may = useModel((state) => state.may("edit", project.id));
  const newOnTop = useModel((state) => state.settings.newTaskPosition === "top");
  /** The card whose title is being edited, and the lane whose new-item field is open. */
  const [renaming, setRenaming] = useState<string | null>(null);
  const [addingIn, setAddingIn] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const [dragging, setDragging] = useState<{ id: string; columns: Columns } | null>(null);
  const columns = dragging?.columns ?? columnsOf(groups, lanes, tasks, groupOf);
  const sensors = useSensors(
    // A few pixels of travel before a drag starts, so a click still selects.
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const start = ({ active }: DragStartEvent) => setDragging({ id: String(active.id), columns: columnsOf(groups, lanes, tasks, groupOf) });

  // Moving across cells reflows both live, so the drop lands where the gap is.
  const over = ({ active, over }: DragOverEvent) => {
    if (!dragging || !over) return;
    const from = cellOf(dragging.columns, String(active.id));
    const to = cellOf(dragging.columns, String(over.id));
    if (!from || !to || from === to) return;
    const target = dragging.columns[to];
    const at = target.indexOf(String(over.id));
    const next = { ...dragging.columns };
    next[from] = next[from].filter((id) => id !== active.id);
    next[to] = [...target.slice(0, at < 0 ? target.length : at), String(active.id), ...target.slice(at < 0 ? target.length : at)];
    setDragging({ ...dragging, columns: next });
  };

  const end = ({ active, over }: DragEndEvent) => {
    if (!dragging) return;
    const id = String(active.id);
    let columns = dragging.columns;
    const cell = cellOf(columns, id);
    if (cell && over && over.id !== id) {
      const list = columns[cell];
      const at = list.indexOf(String(over.id));
      if (at >= 0) {
        const without = list.filter((other) => other !== id);
        columns = { ...columns, [cell]: [...without.slice(0, at), id, ...without.slice(at)] };
      }
    }
    setDragging(null);
    const task = byId.get(id);
    if (!cell || !task) return;
    const { group, laneId } = parseCell(cell);
    const before = columnsOf(groups, lanes, tasks, groupOf);
    // The lane or swimlane was deleted elsewhere during the drag.
    if (!before[cell]) return;
    const from = groupOf(task);
    const moved = task.lane_id !== laneId || from !== group || before[cell].indexOf(id) !== columns[cell].indexOf(id);
    const target = groups.find((each) => each.key === group);
    if (moved && target) onMove(id, laneId, columns[cell], swimlaneMove(by, from, target));
  };

  const active = dragging ? byId.get(dragging.id) : undefined;
  const header = (lane: Lane, count: number) => <LaneHeader lane={lane} count={count} onAdd={by === "none" ? () => setAddingIn(lane.id) : undefined} may={may} />;
  const cell = (group: string, lane: Lane) => {
    const ids = columns[cellKey(group, lane.id)] ?? [];
    // A swimlane's cells have no field: its new items go through the sheet, from the lane's "+".
    const adding = by === "none" && addingIn === lane.id;
    const field = adding ? <NewTaskField key="new" lane={lane} onClose={() => setAddingIn((open) => (open === lane.id ? null : open))} /> : null;
    const footer = may && by === "none" && !adding && (
      <button className="new-task-button" onClick={() => setAddingIn(lane.id)}>
        + New work item
      </button>
    );
    return (
      <Cell key={cellKey(group, lane.id)} id={cellKey(group, lane.id)} ids={ids} empty={filtered ? "No matching work items" : may ? "Drop work items here" : "No work items"} label={lane.name} before={newOnTop && field} after={(!newOnTop && field) || footer} adding={adding}>
        {ids.map((id) => {
          const task = byId.get(id);
          return task ? (
            <Card
              key={id}
              task={task}
              projectKey={project.key}
              selected={id === selectedId}
              renaming={may && id === renaming}
              may={may}
              onRename={(on) => setRenaming(on ? id : null)}
              onSelect={onSelect}
              onMenu={onMenu}
              chips={chips(task)}
            />
          ) : null;
        })}
      </Cell>
    );
  };
  const laneCount = (lane: Lane) => groups.reduce((sum, group) => sum + (columns[cellKey(group.key, lane.id)]?.length ?? 0), 0);

  return (
    <DndContext sensors={sensors} collisionDetection={closestCorners} onDragStart={start} onDragOver={over} onDragEnd={end} onDragCancel={() => setDragging(null)}>
      {by === "none" ? (
        <div className={`board density-${display.density}`}>
          {lanes.map((lane) => (
            <section key={lane.id} className="lane" aria-label={lane.name}>
              {header(lane, laneCount(lane))}
              {cell("", lane)}
            </section>
          ))}
        </div>
      ) : (
        <div className={`board swimlanes density-${display.density}`} style={{ ["--lanes" as string]: lanes.length }}>
          <div className="swim-headers">
            {lanes.map((lane) => (
              <div key={lane.id} className="lane lane-head-only" aria-label={lane.name}>
                {header(lane, laneCount(lane))}
              </div>
            ))}
          </div>
          {groups.map((group) => {
            const shut = collapsed.includes(group.key);
            const count = lanes.reduce((sum, lane) => sum + (columns[cellKey(group.key, lane.id)]?.length ?? 0), 0);
            return (
              <section key={group.key} className="swimlane" aria-label={`Swimlane ${group.title}`}>
                <button className="swimlane-header" aria-expanded={!shut} onClick={() => setCollapsed(shut ? collapsed.filter((key) => key !== group.key) : [...collapsed, group.key])}>
                  <span className="swimlane-chevron">{shut ? "▸" : "▾"}</span>
                  {group.color && <span className={`swatch color-${group.color}`} />}
                  {group.title}
                  <span className="lane-count">{count}</span>
                </button>
                {!shut && <div className="swim-row">{lanes.map((lane) => cell(group.key, lane))}</div>}
              </section>
            );
          })}
        </div>
      )}
      <DragOverlay dropAnimation={{ duration: 170, easing: "cubic-bezier(0.2, 0, 0, 1)" }}>
        {active ? <CardBody task={active} projectKey={project.key} chips={chips(active)} lifted /> : null}
      </DragOverlay>
    </DndContext>
  );
}

function LaneHeader({ lane, count, onAdd, may }: { lane: Lane; count: number; onAdd?(): void; may: boolean }) {
  const present = useModel((state) => state.present);
  return (
    <header
      className="lane-header"
      onContextMenu={(event) => {
        event.preventDefault();
        if (may) present({ kind: "laneMenu", laneId: lane.id, x: event.clientX, y: event.clientY });
      }}
    >
      <span className={`state state-${lane.status}`} />
      <span className="lane-name">{lane.name}</span>
      <span className="lane-count">{count}</span>
      {may && <NewInLane lane={lane} onAdd={onAdd} />}
      {may && <LaneMenu lane={lane} />}
    </header>
  );
}

interface CellProps {
  id: string;
  ids: string[];
  /** What it says without a card. */
  empty: string;
  label: string;
  /** The new-item field or its button, above or below the cards. */
  before: React.ReactNode;
  after: React.ReactNode;
  adding: boolean;
  children: React.ReactNode;
}

/** One lane in one swimlane: where cards sort and land. */
function Cell({ id, ids, empty, label, before, after, adding, children }: CellProps) {
  const { setNodeRef } = useDroppable({ id });
  return (
    <SortableContext id={id} items={ids} strategy={verticalListSortingStrategy}>
      <div ref={setNodeRef} className="lane-items" data-lane={label}>
        {before}
        {children}
        {ids.length === 0 && !adding && <div className="lane-empty">{empty}</div>}
        {after}
      </div>
    </SortableContext>
  );
}

interface CardProps {
  task: Task;
  projectKey: string;
  selected: boolean;
  renaming: boolean;
  /** It can be dragged and renamed. */
  may: boolean;
  onRename(on: boolean): void;
  onSelect(task: Task): void;
  onMenu(task: Task, x: number, y: number): void;
  chips: React.ReactNode;
}

/** A click selects the card; a click on the title of the selected card edits it in place. */
function Card({ task, projectKey, selected, renaming, may, onRename, onSelect, onMenu, chips }: CardProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: task.id, disabled: { draggable: !may } });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition, opacity: isDragging ? 0 : 1 }}
      {...attributes}
      // A card that can't be dragged still opens.
      aria-disabled={undefined}
      {...listeners}
      // Enter and Space start a keyboard drag; with ⌘/Ctrl held they are the window's shortcuts.
      onKeyDown={(event) => {
        // From the card itself only: in its title field they type.
        if (event.metaKey || event.ctrlKey || event.target !== event.currentTarget) return;
        if (may) listeners?.onKeyDown?.(event);
        else if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect(task);
        }
      }}
      onClick={(event) => {
        if (may && selected && (event.target as HTMLElement).closest(".card-title")) onRename(true);
        else onSelect(task);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu(task, event.clientX, event.clientY);
      }}
    >
      <CardBody task={task} projectKey={projectKey} selected={selected} chips={chips} titleField={renaming && <TitleField task={task} onClose={() => onRename(false)} />} />
    </div>
  );
}

function CardBody({ task, projectKey, selected, lifted, chips, titleField }: { task: Task; projectKey: string; selected?: boolean; lifted?: boolean; chips: React.ReactNode; titleField?: React.ReactNode }) {
  return (
    <article className={`card${selected ? " selected" : ""}${lifted ? " lifted" : ""}`}>
      <div className="card-id">
        {projectKey}-{task.number}
      </div>
      {titleField || <div className="card-title">{task.title}</div>}
      <div className="card-meta">{chips}</div>
    </article>
  );
}

/** Opens the lane's new-item field, or the sheet where the board has none (swimlanes). */
function NewInLane({ lane, onAdd }: { lane: Lane; onAdd?(): void }) {
  const createTask = useModel((state) => state.createTask);
  return (
    <button className="button icon small lane-add" aria-label={`New work item in ${lane.name}`} title={`New work item in ${lane.name}`} onClick={onAdd ?? (() => createTask(lane.id))}>
      +
    </button>
  );
}

const COUNTS_AS: { status: TaskStatus; label: string }[] = [
  { status: "todo", label: "To Do" },
  { status: "doing", label: "In Progress" },
  { status: "done", label: "Done" },
];

/** Rename, retype ("Counts as"), move and delete a lane. The Backlog keeps its type and place. */
export function laneMenuItems(lane: Lane): (MenuItem | null)[] {
  const { lanes, renameLane, setLaneStatus, deleteLane, newLane, moveLane } = useModel.getState();
  const rename = { label: "Rename…", run: () => renameLane(lane) };
  const add = { label: "New lane…", shortcut: commandShortcut("new-lane"), run: newLane };
  if (lane.status === "backlog") return [rename, null, add];
  const board = lanes.filter((other) => other.status !== "backlog");
  return [
    rename,
    null,
    ...COUNTS_AS.map(({ status, label }) => ({ label: `Counts as ${label}`, checked: lane.status === status, run: () => setLaneStatus(lane, status) })),
    null,
    { label: "Move left", disabled: board[0]?.id === lane.id, run: () => moveLane(lane, -1) },
    { label: "Move right", disabled: board[board.length - 1]?.id === lane.id, run: () => moveLane(lane, 1) },
    null,
    add,
    { label: "Delete lane…", destructive: true, run: () => deleteLane(lane) },
  ];
}

function LaneMenu({ lane }: { lane: Lane }) {
  useModel((state) => state.lanes);
  return <Menu label="⋯" title={`${lane.name} lane actions`} items={laneMenuItems(lane)} />;
}
