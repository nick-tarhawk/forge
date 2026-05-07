import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import type { BlockSpec } from "@/types/pipeline";
import { categoryIcon, categoryTextClass } from "@/utils/categoryStyles";

export type BlockPickerMode = "fromOutput" | "fromInput";

interface BlockPickerPopoverProps {
  blocks: BlockSpec[];
  /**
   * "fromOutput" — the user dragged from an existing node's output handle, so
   * the picked block must be able to receive an input (n_inputs >= 1).
   * "fromInput" — the user dragged from an existing node's input handle, so
   * the picked block must be able to produce an output.
   */
  mode: BlockPickerMode;
  screenX: number;
  screenY: number;
  onSelect: (spec: BlockSpec) => void;
  onClose: () => void;
}

const PICKER_WIDTH = 280;
const PICKER_MAX_HEIGHT = 380;
const VIEWPORT_MARGIN = 8;

export function BlockPickerPopover({
  blocks,
  mode,
  screenX,
  screenY,
  onSelect,
  onClose,
}: BlockPickerPopoverProps) {
  const [search, setSearch] = useState("");
  const [highlight, setHighlight] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // Filter to blocks that can be wired in this direction. For "fromOutput"
  // we need at least one input slot; for "fromInput" we need at least one
  // output slot. Source-only blocks (LoadCSV) are correctly excluded from
  // "fromOutput" because their n_inputs is 0.
  const candidates = useMemo(() => {
    const q = search.trim().toLowerCase();
    return blocks
      .filter((b) =>
        mode === "fromOutput"
          ? (b.n_inputs ?? 0) >= 1
          : (b.output_labels?.length ?? 0) >= 1,
      )
      .filter((b) => {
        if (!q) return true;
        const hay = `${b.name} ${b.category} ${b.description ?? ""}`.toLowerCase();
        return hay.includes(q);
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [blocks, mode, search]);

  // Keep highlight in range when filter shrinks the list.
  useEffect(() => {
    if (highlight >= candidates.length) {
      setHighlight(Math.max(0, candidates.length - 1));
    }
  }, [candidates.length, highlight]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Esc closes the picker; arrows + Enter navigate. We intentionally bind
  // window-level keydown so Esc still works even when focus is in the search
  // input (which would otherwise swallow it).
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Scroll the highlighted row into view as the user arrows through.
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(
      `[data-block-row="${highlight}"]`,
    );
    el?.scrollIntoView({ block: "nearest" });
  }, [highlight]);

  // Clamp the popup to the viewport so it never overflows off-screen.
  const left = Math.min(
    Math.max(screenX, VIEWPORT_MARGIN),
    Math.max(VIEWPORT_MARGIN, window.innerWidth - PICKER_WIDTH - VIEWPORT_MARGIN),
  );
  const top = Math.min(
    Math.max(screenY, VIEWPORT_MARGIN),
    Math.max(VIEWPORT_MARGIN, window.innerHeight - PICKER_MAX_HEIGHT - VIEWPORT_MARGIN),
  );

  const handleInputKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHighlight((h) => Math.min(h + 1, Math.max(0, candidates.length - 1)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlight((h) => Math.max(h - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const pick = candidates[highlight];
      if (pick) onSelect(pick);
    }
  };

  return createPortal(
    <>
      {/* Click-outside backdrop. Captures pointer events so a click on the
          canvas (or anywhere else) dismisses the picker without also being
          interpreted as a pane click. */}
      <div
        className="fixed inset-0 z-[9998]"
        onMouseDown={(e) => {
          e.stopPropagation();
          onClose();
        }}
      />
      <div
        className="fixed z-[9999] bg-forge-surface border border-forge-border rounded-md shadow-xl shadow-black/60 animate-fade-in flex flex-col"
        style={{
          left,
          top,
          width: PICKER_WIDTH,
          maxHeight: PICKER_MAX_HEIGHT,
        }}
        // Stop the backdrop from receiving the click when the user interacts
        // with the popup itself.
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="px-2 py-2 border-b border-forge-border">
          <div className="text-[10px] uppercase tracking-wide text-forge-muted mb-1">
            {mode === "fromOutput" ? "Add downstream block" : "Add upstream block"}
          </div>
          <input
            ref={inputRef}
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setHighlight(0);
            }}
            onKeyDown={handleInputKey}
            placeholder="Search blocks…"
            className="w-full px-2 py-1.5 text-xs bg-forge-bg border border-forge-border rounded text-forge-text placeholder:text-forge-muted focus:outline-none focus:border-forge-accent"
          />
        </div>
        <div ref={listRef} className="flex-1 overflow-y-auto py-1">
          {candidates.length === 0 ? (
            <div className="px-3 py-4 text-xs text-forge-muted text-center">
              No matching blocks.
            </div>
          ) : (
            candidates.map((b, idx) => {
              const icon = categoryIcon(b.category);
              const colorClass = categoryTextClass(b.category);
              const isActive = idx === highlight;
              return (
                <button
                  key={b.key}
                  type="button"
                  data-block-row={idx}
                  onMouseEnter={() => setHighlight(idx)}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelect(b);
                  }}
                  className={`
                    w-full text-left px-2 py-1.5 flex items-start gap-2
                    text-xs leading-snug
                    ${isActive ? "bg-forge-accent/15" : "hover:bg-forge-bg/60"}
                  `}
                >
                  <span
                    aria-hidden="true"
                    className={`mt-0.5 flex-shrink-0 ${colorClass}`}
                  >
                    {icon}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-forge-text font-medium truncate">
                      {b.name}
                    </span>
                    {b.description ? (
                      <span className="block text-forge-muted text-[10px] truncate">
                        {b.description}
                      </span>
                    ) : null}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </>,
    document.body,
  );
}
