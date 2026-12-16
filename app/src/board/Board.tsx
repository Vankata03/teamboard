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
import { Label, Lane, Module, Project, Task, TaskStatus } from "../backend/types";
import { Menu } from "../components/Menu";
import { TaskChips } from "../components/TaskChips";
import { Display } from "../display";
import { useModel } from "../model";

/** Task ids per lane, in board order. The board's own copy while a drag is under way. */
type Columns = Record<string, string[]>;

function columnsOf(lanes: Lane[], tasks: Task[]): Columns {
  const columns: Columns = Object.fromEntries(lanes.map((lane) => [lane.id, []]));
  for (const task of [...tasks].sort((a, b) => a.sort_order - b.sort_order)) columns[task.lane_id]?.push(task.id);
  return columns;
}

function laneOf(columns: Columns, id: string): string | undefined {
  return id in columns ? id : Object.keys(columns).find((lane) => columns[lane].includes(id));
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
  /** `shown` is the lane's items as the board shows them after the drop. */
  onMove(taskId: string, laneId: string, shown: string[]): void;
}

export function Board({ project, lanes, tasks, labels, modules, display, blocked, onMenu, filtered, selectedId, onSelect, onMove }: BoardProps) {
  const chips = (task: Task) => <TaskChips task={task} labels={labels} modules={modules} display={display} blocked={blocked.includes(task.id)} />;
  const byId = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const [dragging, setDragging] = useState<{ id: string; columns: Columns } | null>(null);
  const columns = dragging?.columns ?? columnsOf(lanes, tasks);
  const sensors = useSensors(
    // A few pixels of travel before a drag starts, so a click still selects.
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const start = ({ active }: DragStartEvent) => setDragging({ id: String(active.id), columns: columnsOf(lanes, tasks) });

  // Moving across lanes reflows both lanes live, so the drop lands where the gap is.
  const over = ({ active, over }: DragOverEvent) => {
    if (!dragging || !over) return;
    const from = laneOf(dragging.columns, String(active.id));
    const to = laneOf(dragging.columns, String(over.id));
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
    const lane = laneOf(columns, id);
    if (lane && over && over.id !== id) {
      const list = columns[lane];
      const at = list.indexOf(String(over.id));
      if (at >= 0) {
        const without = list.filter((other) => other !== id);
        columns = { ...columns, [lane]: [...without.slice(0, at), id, ...without.slice(at)] };
      }
    }
    setDragging(null);
    if (!lane) return;
    const task = byId.get(id);
    const index = columns[lane].indexOf(id);
    const before = columnsOf(lanes, tasks);
    if (task && (task.lane_id !== lane || before[lane].indexOf(id) !== index)) onMove(id, lane, columns[lane]);
  };

  const active = dragging ? byId.get(dragging.id) : undefined;
  const boardLanes = lanes.filter((lane) => lane.status !== "backlog");
  return (
    <DndContext sensors={sensors} collisionDetection={closestCorners} onDragStart={start} onDragOver={over} onDragEnd={end} onDragCancel={() => setDragging(null)}>
      <div className={`board density-${display.density}`}>
        {lanes.map((lane) => (
          <Column key={lane.id} lane={lane} ids={columns[lane.id] ?? []} first={lane.id === boardLanes[0]?.id} last={lane.id === boardLanes[boardLanes.length - 1]?.id} filtered={filtered}>
            {(columns[lane.id] ?? []).map((id) => {
              const task = byId.get(id);
              return task ? <Card key={id} task={task} projectKey={project.key} selected={id === selectedId} onSelect={onSelect} onMenu={onMenu} chips={chips(task)} /> : null;
            })}
          </Column>
        ))}
      </div>
      <DragOverlay dropAnimation={{ duration: 170, easing: "cubic-bezier(0.2, 0, 0, 1)" }}>
        {active ? <CardBody task={active} projectKey={project.key} chips={chips(active)} lifted /> : null}
      </DragOverlay>
    </DndContext>
  );
}

function Column({ lane, ids, first, last, filtered, children }: { lane: Lane; ids: string[]; first: boolean; last: boolean; filtered: boolean; children: React.ReactNode }) {
  const { setNodeRef } = useDroppable({ id: lane.id });
  return (
    <section className="lane" aria-label={lane.name}>
      <header className="lane-header">
        <span className={`state state-${lane.status}`} />
        <span className="lane-name">{lane.name}</span>
        <span className="lane-count">{ids.length}</span>
        <NewInLane lane={lane} />
        <LaneMenu lane={lane} first={first} last={last} />
      </header>
      <SortableContext id={lane.id} items={ids} strategy={verticalListSortingStrategy}>
        <div ref={setNodeRef} className="lane-items">
          {children}
          {ids.length === 0 && <div className="lane-empty">{filtered ? "No matching work items" : "Drop work items here"}</div>}
        </div>
      </SortableContext>
    </section>
  );
}

interface CardProps {
  task: Task;
  projectKey: string;
  selected: boolean;
  onSelect(task: Task): void;
  onMenu(task: Task, x: number, y: number): void;
  chips: React.ReactNode;
}

function Card({ task, projectKey, selected, onSelect, onMenu, chips }: CardProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: task.id });
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition, opacity: isDragging ? 0 : 1 }}
      {...attributes}
      {...listeners}
      onClick={() => onSelect(task)}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu(task, event.clientX, event.clientY);
      }}
    >
      <CardBody task={task} projectKey={projectKey} selected={selected} chips={chips} />
    </div>
  );
}

function CardBody({ task, projectKey, selected, lifted, chips }: { task: Task; projectKey: string; selected?: boolean; lifted?: boolean; chips: React.ReactNode }) {
  return (
    <article className={`card${selected ? " selected" : ""}${lifted ? " lifted" : ""}`}>
      <div className="card-id">
        {projectKey}-{task.number}
      </div>
      <div className="card-title">{task.title}</div>
      <div className="card-meta">{chips}</div>
    </article>
  );
}

function NewInLane({ lane }: { lane: Lane }) {
  const createTask = useModel((state) => state.createTask);
  return (
    <button className="button icon small lane-add" aria-label={`New work item in ${lane.name}`} title={`New work item in ${lane.name}`} onClick={() => createTask(lane.id)}>
      +
    </button>
  );
}

const COUNTS_AS: { status: TaskStatus; label: string }[] = [
  { status: "todo", label: "To Do" },
  { status: "doing", label: "In Progress" },
  { status: "done", label: "Done" },
];

/** Rename, retype ("Counts as"), move and delete a lane. The Backlog lane is fixed. */
function LaneMenu({ lane, first, last }: { lane: Lane; first: boolean; last: boolean }) {
  const { renameLane, setLaneStatus, deleteLane, newLane, moveLane } = useModel();
  if (lane.status === "backlog") return null;
  return (
    <Menu
      label="⋯"
      title={`${lane.name} lane actions`}
      items={[
        { label: "Rename…", run: () => renameLane(lane) },
        null,
        ...COUNTS_AS.map(({ status, label }) => ({ label: `Counts as ${label}`, checked: lane.status === status, run: () => setLaneStatus(lane, status) })),
        null,
        { label: "Move left", disabled: first, run: () => moveLane(lane, -1) },
        { label: "Move right", disabled: last, run: () => moveLane(lane, 1) },
        null,
        { label: "New lane…", run: newLane },
        { label: "Delete lane…", destructive: true, run: () => deleteLane(lane) },
      ]}
    />
  );
}
