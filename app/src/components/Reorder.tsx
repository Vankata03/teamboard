import { closestCenter, DndContext, DragEndEvent, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import { horizontalListSortingStrategy, SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";

/**
 * A list whose items are dragged into order with the pointer. The items keep Enter and Space for
 * themselves, so each list also has another way for the keyboard (Move up and Move down).
 */
export function Reorder({ ids, across, onMove, onDragging, children }: { ids: string[]; across?: boolean; onMove(id: string, over: string): void; onDragging?(dragging: boolean): void; children: React.ReactNode }) {
  // A few pixels of travel before a drag starts, so a click still opens.
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const end = ({ active, over }: DragEndEvent) => {
    onDragging?.(false);
    if (over && over.id !== active.id) onMove(String(active.id), String(over.id));
  };
  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragStart={() => onDragging?.(true)} onDragCancel={() => onDragging?.(false)} onDragEnd={end}>
      <SortableContext items={ids} strategy={across ? horizontalListSortingStrategy : verticalListSortingStrategy}>
        {children}
      </SortableContext>
    </DndContext>
  );
}

/** What an item of a `Reorder` puts on its element, and whether it's being dragged or dragged over. */
export function useReorderItem(id: string, { across = false, disabled = false } = {}) {
  const { setNodeRef, listeners, transform, transition, isDragging, isOver } = useSortable({ id, disabled });
  const along = transform && { ...transform, scaleX: 1, scaleY: 1, ...(across ? { y: 0 } : { x: 0 }) };
  return {
    ref: setNodeRef,
    handle: listeners ?? {},
    style: { transform: CSS.Transform.toString(along), transition, ...(isDragging ? { zIndex: 1, position: "relative" as const } : {}) },
    dragging: isDragging,
    over: isOver,
  };
}
