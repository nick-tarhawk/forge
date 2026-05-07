import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  Handle,
  NodeResizer,
  Position,
  useReactFlow,
  type Node,
  type NodeProps,
  type ResizeParams,
} from "@xyflow/react";
import { checkpointImageUrl, getCheckpointProvenance } from "@/api/client";
import type { ForgeNodeData } from "@/hooks/usePipeline";
import {
  categoryBadgeClass,
  categoryIcon,
  useCategoryStyleVersion,
} from "@/utils/categoryStyles";
import { useNodeOperations } from "./NodeOperationsContext";
import { InlineParamWidget } from "./InlineParamWidget";

// Monaco is only needed when the user actually has a code-typed block on the
// canvas. Lazy-load to keep the initial bundle slim.
const MonacoCodeEditor = lazy(() => import("./MonacoCodeEditor"));

function blockHasCodeParam(data: ForgeNodeData): boolean {
  const schema = data.paramSchema;
  if (!Array.isArray(schema)) return false;
  return schema.some(
    (p) => p.key === "code" || /code/i.test(p.description ?? ""),
  );
}

type ForgeNode = Node<ForgeNodeData, "forgeBlock">;

// Status → border colour
const STATUS_BORDER: Record<string, string> = {
  idle: "border-forge-border",
  stale: "border-forge-stale",
  running: "border-forge-running",
  complete: "border-forge-complete",
  error: "border-forge-error",
};

// Status → header colour
const STATUS_HEADER: Record<string, string> = {
  idle: "bg-forge-border/40",
  stale: "bg-forge-stale/20",
  running: "bg-forge-running/20",
  complete: "bg-forge-complete/20",
  error: "bg-forge-error/20",
};

const STATUS_LABEL: Record<string, string> = {
  idle: "Not run",
  stale: "Stale",
  running: "Running",
  complete: "Complete",
  error: "Error",
};

const STATUS_DOT: Record<string, string> = {
  idle: "bg-forge-muted",
  stale: "bg-forge-stale",
  running: "bg-forge-running animate-pulse",
  complete: "bg-forge-complete",
  error: "bg-forge-error",
};

export const BlockNode = memo(function BlockNode({
  id,
  data,
  selected,
  width,
}: NodeProps<ForgeNode>) {
  useCategoryStyleVersion();
  const { blockName, category, n_inputs, inputLabels, outputLabels, nodeState } = data;
  const { getNode, setNodes } = useReactFlow();
  const nodeOps = useNodeOperations();
  const status = nodeState?.status ?? "idle";
  const border = STATUS_BORDER[status] ?? STATUS_BORDER.idle;
  const header = STATUS_HEADER[status] ?? STATUS_HEADER.idle;
  const badge = categoryBadgeClass(category);
  const icon = categoryIcon(category);

  // Ensure the block is tall enough to contain all input handles.
  // Handles for n_inputs > 1 are positioned at (30 + i*24)px from the top;
  // the last one sits at (30 + (n_inputs-1)*24)px, so add 20px bottom clearance.
  const nOutputs = Math.max(outputLabels?.length ?? 1, 1);
  const maxHandles = Math.max(n_inputs, nOutputs);
  const minHeight =
    maxHandles > 1 ? 30 + (maxHandles - 1) * 24 + 20 : undefined;
  const isViz = category === "Visualization";
  const isCode = blockHasCodeParam(data);

  const handleCodeChange = useCallback(
    (next: string) => {
      if (!nodeOps) return;
      const currentParams = (data.params ?? {}) as Record<string, unknown>;
      if (currentParams.code === next) return;
      nodeOps.updateNodeParams(id, { ...currentParams, code: next });
    },
    [id, data.params, nodeOps],
  );

  // Params with `widget_kind` set in their schema render inline on the node
  // body (slider, dropdown, date picker, etc.). Editing them goes through
  // the same param-update flow as the inspector, so staleness propagates.
  const widgetParams = (data.paramSchema ?? []).filter(
    (p) => p.widget_kind != null,
  );

  const handleWidgetChange = useCallback(
    (key: string, next: unknown) => {
      if (!nodeOps) return;
      const currentParams = (data.params ?? {}) as Record<string, unknown>;
      if (currentParams[key] === next) return;
      nodeOps.updateNodeParams(id, { ...currentParams, [key]: next });
    },
    [id, data.params, nodeOps],
  );

  // React Flow listens for arrows/space/Ctrl+V/etc. via native document
  // listeners that fire during the bubble phase. We must stop the native
  // bubble at the editor wrapper so canvas-level shortcuts (paste a node,
  // delete selection, …) never fire while the cursor is in Monaco.
  //
  // Use a callback ref so the listener tracks element identity: the editor
  // wrapper unmounts/remounts when the split layout toggles, and a useRef +
  // useEffect([isCode]) misses that and leaves the listener on the dead div.
  const editorListenerCleanupRef = useRef<(() => void) | null>(null);
  const editorWrapperRef = useCallback((el: HTMLDivElement | null) => {
    if (editorListenerCleanupRef.current) {
      editorListenerCleanupRef.current();
      editorListenerCleanupRef.current = null;
    }
    if (!el) return;
    const stop = (e: KeyboardEvent) => {
      e.stopPropagation();
    };
    el.addEventListener("keydown", stop);
    el.addEventListener("keyup", stop);
    el.addEventListener("keypress", stop);
    editorListenerCleanupRef.current = () => {
      el.removeEventListener("keydown", stop);
      el.removeEventListener("keyup", stop);
      el.removeEventListener("keypress", stop);
    };
  }, []);
  const checkpointId = nodeState?.checkpointId;
  const progressCurrent = nodeState?.progressCurrent;
  const progressTotal = nodeState?.progressTotal;
  const progressPercent =
    typeof nodeState?.progressPercent === "number"
      ? Math.max(0, Math.min(1, nodeState.progressPercent))
      : undefined;
  const progressLabel = nodeState?.progressLabel;
  const showProgress =
    status === "running" &&
    (typeof progressCurrent === "number" ||
      typeof progressTotal === "number" ||
      typeof progressPercent === "number" ||
      typeof progressLabel === "string");

  // Fetch image list from provenance when checkpoint arrives for viz blocks
  const [images, setImages] = useState<string[]>([]);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const [primaryImageAspect, setPrimaryImageAspect] = useState<number | null>(null);
  const prevCheckpointRef = useRef<string | undefined>(undefined);
  const autoSizedCheckpointRef = useRef<string | null>(null);
  const codeAutoSizedCheckpointRef = useRef<string | null>(null);
  const idleNormalizedRef = useRef(false);

  // Code blocks with rendered artifacts host two flex-1 panes (editor + image),
  // so they need roughly double the headroom of an editor-only cell.
  const hasArtifacts = images.length > 0;
  const minResizableHeight = isCode
    ? Math.max(minHeight ?? 0, hasArtifacts ? 360 : 220)
    : isViz
      ? Math.max(minHeight ?? 0, 86)
      : Math.max(minHeight ?? 0, 170);

  useEffect(() => {
    if (
      !(isViz || isCode) ||
      !checkpointId ||
      checkpointId === prevCheckpointRef.current
    ) {
      return;
    }
    prevCheckpointRef.current = checkpointId;
    // Clear stale images immediately
    setImages([]);
    setPrimaryImageAspect(null);
    autoSizedCheckpointRef.current = null;
    codeAutoSizedCheckpointRef.current = null;
    idleNormalizedRef.current = false;
    let cancelled = false;
    void getCheckpointProvenance(checkpointId)
      .then((prov) => {
        if (!cancelled && prov.images?.length) {
          setImages(prov.images);
        }
      })
      .catch(() => {
        /* provenance unavailable — show nothing */
      });
    return () => {
      cancelled = true;
    };
  }, [isViz, isCode, checkpointId]);

  // Clear thumbnails when node goes stale or idle so old images don't linger
  useEffect(() => {
    if (status === "stale" || status === "idle") {
      setImages([]);
      setPrimaryImageAspect(null);
      prevCheckpointRef.current = undefined;
      autoSizedCheckpointRef.current = null;
      codeAutoSizedCheckpointRef.current = null;
      idleNormalizedRef.current = false;
    }
  }, [status]);

  // Build input handles for multi-input blocks
  const inputHandles =
    n_inputs === 0
      ? []
      : n_inputs === 1
        ? [{ id: "input_0", label: inputLabels?.[0] ?? "Input 1" }]
        : Array.from({ length: n_inputs }, (_, i) => ({
            id: `input_${i}`,
            label: inputLabels?.[i] ?? `Input ${i + 1}`,
          }));
  const outputHandles =
    nOutputs === 1
      ? [{ id: "output_0", label: outputLabels?.[0] ?? "Output 1" }]
      : Array.from({ length: nOutputs }, (_, i) => ({
          id: `output_${i}`,
          label: outputLabels?.[i] ?? `Output ${i + 1}`,
        }));

  const handleResize = useCallback(
    (_: unknown, params: ResizeParams) => {
      setNodes((ns) =>
        ns.map((n) =>
          n.id === id
            ? {
                ...n,
                position: { x: params.x, y: params.y },
                style: {
                  ...n.style,
                  width: params.width,
                  height: params.height,
                },
              }
            : n,
        ),
      );
    },
    [id, setNodes],
  );

  const hasError = status === "error" && Boolean(nodeState?.errorMessage);

  useEffect(() => {
    if (!isViz) return;
    if (checkpointId || images.length > 0 || status === "running") return;
    if (idleNormalizedRef.current) return;
    const existing = getNode(id);
    const hasSizedStyle =
      typeof existing?.style?.width === "number" ||
      typeof existing?.style?.height === "number";
    if (hasSizedStyle) {
      idleNormalizedRef.current = true;
      return;
    }

    const compactWidth = 170;
    const compactHeight = Math.max(minHeight ?? 0, 86);
    idleNormalizedRef.current = true;
    setNodes((ns) =>
      ns.map((n) =>
        n.id === id
          ? {
              ...n,
              style: {
                ...n.style,
                width: compactWidth,
                height: compactHeight,
              },
            }
          : n,
      ),
    );
  }, [checkpointId, getNode, id, images.length, isViz, minHeight, setNodes, status]);

  useEffect(() => {
    if (!isViz || !checkpointId || !primaryImageAspect) return;
    if (autoSizedCheckpointRef.current === checkpointId) return;

    const baseNodeWidth =
      typeof getNode(id)?.style?.width === "number"
        ? Number(getNode(id)?.style?.width)
        : typeof width === "number"
          ? width
          : 220;

    const safeNodeWidth = Math.max(140, Math.round(baseNodeWidth));
    const innerImageWidth = Math.max(180, safeNodeWidth - 20);
    const imageHeight = innerImageWidth / primaryImageAspect;
    const isMultilineError = hasError && Boolean(nodeState?.errorMessage?.includes("\n"));
    const errorChrome = hasError ? (isMultilineError ? 200 : 24) : 0;
    const chromeHeight = 76 + (showProgress ? 34 : 0) + errorChrome;
    const nextHeight = Math.max(minResizableHeight, Math.round(chromeHeight + imageHeight));

    autoSizedCheckpointRef.current = checkpointId;
    setNodes((ns) =>
      ns.map((n) =>
        n.id === id
          ? {
              ...n,
              style: {
                ...n.style,
                width: safeNodeWidth,
                height: nextHeight,
              },
            }
          : n,
      ),
    );
  }, [
    checkpointId,
    getNode,
    hasError,
    id,
    isViz,
    minResizableHeight,
    nodeState?.errorMessage,
    primaryImageAspect,
    setNodes,
    showProgress,
    width,
  ]);

  // When a code block first produces an artifact, the user likely sized the
  // node for editor-only. HTML iframes don't expose intrinsic dimensions, so
  // grow to a sensible target rather than fitting an aspect ratio.
  useEffect(() => {
    if (!isCode || !checkpointId || images.length === 0) return;
    if (codeAutoSizedCheckpointRef.current === checkpointId) return;
    codeAutoSizedCheckpointRef.current = checkpointId;

    const existing = getNode(id);
    const currentHeight =
      typeof existing?.style?.height === "number"
        ? Number(existing.style.height)
        : 0;
    const targetHeight = Math.max(minResizableHeight, 480);
    if (currentHeight >= targetHeight) return;

    setNodes((ns) =>
      ns.map((n) =>
        n.id === id
          ? {
              ...n,
              style: {
                ...n.style,
                height: targetHeight,
              },
            }
          : n,
      ),
    );
  }, [
    checkpointId,
    getNode,
    id,
    images.length,
    isCode,
    minResizableHeight,
    setNodes,
  ]);

  const singleImageMode = images.length === 1;

  // Draggable split between editor and rendered artifact (only when both
  // are present and there's a single iframe/image). Ratio is the editor's
  // share of the body — clamped so neither pane can be squished to zero.
  const [splitRatio, setSplitRatio] = useState(0.5);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const isDraggingSplitRef = useRef(false);
  const useSplitLayout = isCode && hasArtifacts;

  const handleSplitPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      isDraggingSplitRef.current = true;
    },
    [],
  );

  const handleSplitPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!isDraggingSplitRef.current) return;
      const container = splitContainerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      if (rect.height <= 0) return;
      const offsetY = e.clientY - rect.top;
      const ratio = Math.max(0.1, Math.min(0.9, offsetY / rect.height));
      setSplitRatio(ratio);
    },
    [],
  );

  const handleSplitPointerUp = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      isDraggingSplitRef.current = false;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    },
    [],
  );

  // Second draggable split, *inside* the output pane: when a cell emits both
  // a text-display panel and a figure, this lets the user rebalance the two.
  // Only active when there are exactly 2 artifacts; for 3+ we fall back to
  // equal flex distribution since multiple inner sliders would be noisy.
  const [outputRatio, setOutputRatio] = useState(0.5);
  const outputContainerRef = useRef<HTMLDivElement | null>(null);
  const isDraggingOutputRef = useRef(false);
  const dualArtifact = !singleImageMode && images.length === 2;

  const handleOutputPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.setPointerCapture(e.pointerId);
      isDraggingOutputRef.current = true;
    },
    [],
  );

  const handleOutputPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!isDraggingOutputRef.current) return;
      const container = outputContainerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      if (rect.height <= 0) return;
      const offsetY = e.clientY - rect.top;
      const ratio = Math.max(0.1, Math.min(0.9, offsetY / rect.height));
      setOutputRatio(ratio);
    },
    [],
  );

  const handleOutputPointerUp = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      isDraggingOutputRef.current = false;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    },
    [],
  );

  // Render one checkpoint artifact (interactive HTML iframe or image button).
  // Sizing is parametric so the same code drives single, equal-flex, and
  // explicit-flex-basis layouts in the output pane.
  const renderCheckpointArtifact = (
    filename: string,
    wrapClasses: string,
    wrapStyle?: React.CSSProperties,
  ) => {
    const url = checkpointId ? checkpointImageUrl(checkpointId, filename) : null;
    if (!url) return null;
    const interactive = filename.toLowerCase().endsWith(".html");
    if (interactive) {
      return (
        <div
          key={filename}
          className={`
            nodrag nopan nowheel
            relative block w-full rounded overflow-hidden
            border border-forge-border hover:border-forge-accent
            transition-[border-color,box-shadow] duration-150
            hover:shadow-md hover:shadow-forge-accent/10
            ${wrapClasses}
          `}
          style={wrapStyle}
        >
          <iframe
            src={url}
            title={filename}
            className="block w-full h-full bg-white"
            style={{ border: 0 }}
          />
          <ExpandOverlayButton
            onClick={() => setLightboxSrc(url)}
            title="Expand"
          />
        </div>
      );
    }
    return (
      <button
        key={filename}
        className={`
          nodrag nopan
          block w-full rounded overflow-hidden
          border border-forge-border hover:border-forge-accent
          transition-[border-color,box-shadow] duration-150 cursor-zoom-in
          hover:shadow-md hover:shadow-forge-accent/10
          ${wrapClasses}
        `}
        style={wrapStyle}
        onClick={(e) => {
          e.stopPropagation();
          setLightboxSrc(url);
        }}
        title="Click to expand"
      >
        <img
          src={url}
          alt={filename}
          loading="lazy"
          className="block w-full h-full object-contain"
          onLoad={(e) => {
            const img = e.currentTarget;
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              setPrimaryImageAspect(img.naturalWidth / img.naturalHeight);
            }
          }}
          draggable={false}
        />
      </button>
    );
  };

  return (
    <>
      <div
        className={`
          relative rounded-lg border-2 ${border}
          ${selected ? "ring-2 ring-forge-accent ring-offset-1 ring-offset-forge-bg shadow-xl shadow-black/50" : "shadow-lg shadow-black/40 hover:shadow-xl hover:shadow-black/50"}
          bg-forge-surface cursor-default
          flex flex-col
          transition-[border-color,box-shadow] duration-200
          ${isViz || isCode ? "min-w-[140px] w-full h-full" : "min-w-[170px] max-w-[220px]"}
        `}
        style={minHeight !== undefined ? { minHeight } : undefined}
      >
        {(isViz || isCode) && (
          <NodeResizer
            isVisible={selected}
            minWidth={isCode ? 320 : 140}
            minHeight={minResizableHeight}
            keepAspectRatio={isViz && primaryImageAspect !== null}
            onResize={handleResize}
            color="#6366f1"
            handleStyle={{
              width: 9,
              height: 9,
              borderRadius: 2,
              background: "#4f46e5",
              border: "1.5px solid #818cf8",
            }}
            lineStyle={{
              borderColor: "#6366f1",
              borderWidth: 1,
              borderStyle: "dashed",
            }}
          />
        )}

        {/* Input handles — position the Handle directly so its DOM center
            (where React Flow attaches edges) matches the visual dot. */}
        {inputHandles.map((h, i) => {
          const top = n_inputs > 1 ? `${30 + i * 24}px` : "50%";
          return (
            <div key={h.id}>
              <Handle
                id={h.id}
                type="target"
                position={Position.Left}
                style={{
                  top,
                  background: "#6366f1",
                  border: "2px solid #818cf8",
                  width: 10,
                  height: 10,
                }}
                title={h.label}
              />
              <span
                className="absolute w-[82px] text-[9px] text-right text-forge-muted leading-tight pointer-events-none"
                style={{ top, left: -90, transform: "translateY(-50%)" }}
              >
                {h.label}
              </span>
            </div>
          );
        })}

        {/* Header */}
        <div className={`${header} rounded-t-md px-3 py-2`}>
          <div className="flex items-center gap-2">
            <span
              className={`inline-block w-2 h-2 rounded-full flex-shrink-0 ${STATUS_DOT[status]}`}
            />
            <span className="text-forge-text font-semibold text-sm leading-tight break-words min-w-0">
              {blockName}
            </span>
          </div>
        </div>

        {/* Inline parameter widgets (slider/dropdown/text/date/...). Rendered
            for any param whose schema declares a widget_kind. */}
        {widgetParams.length > 0 && (
          <div className="px-2 py-1.5 space-y-1.5 border-b border-forge-border/40">
            {widgetParams.map((spec) => (
              <div key={spec.key} className="space-y-0.5">
                {spec.widget_kind !== "toggle" && (
                  <label className="block text-[10px] text-forge-muted leading-tight">
                    {spec.key}
                  </label>
                )}
                <InlineParamWidget
                  paramSpec={spec}
                  value={(data.params as Record<string, unknown> | undefined)?.[
                    spec.key
                  ]}
                  onChange={(next) => handleWidgetChange(spec.key, next)}
                  disabled={status === "running"}
                />
              </div>
            ))}
          </div>
        )}

        {/* Split layout: editor + draggable boundary + rendered artifact.
            Active only for code blocks with a single inline artifact. */}
        {useSplitLayout && (
          <div
            ref={splitContainerRef}
            className="flex-1 min-h-0 flex flex-col"
          >
            <div
              ref={editorWrapperRef}
              className="nodrag nopan nowheel px-2 pt-2 pb-1 min-h-0"
              style={{ flexBasis: `${splitRatio * 100}%`, flexShrink: 0 }}
            >
              <Suspense
                fallback={
                  <div className="h-full w-full rounded border border-forge-border bg-forge-bg flex items-center justify-center text-[11px] text-forge-muted">
                    loading editor…
                  </div>
                }
              >
                <MonacoCodeEditor
                  value={typeof data.params?.code === "string" ? (data.params.code as string) : ""}
                  onChange={handleCodeChange}
                  height="100%"
                  fontSize={8}
                  ariaLabel="cell code"
                  focusKey={id}
                />
              </Suspense>
            </div>
            <div
              role="separator"
              aria-orientation="horizontal"
              aria-label="Resize editor and output"
              title="Drag to resize"
              className="
                nodrag nopan nowheel
                flex-shrink-0 h-1.5 cursor-ns-resize
                bg-forge-border hover:bg-forge-accent
                transition-colors duration-150
              "
              onPointerDown={handleSplitPointerDown}
              onPointerMove={handleSplitPointerMove}
              onPointerUp={handleSplitPointerUp}
              onPointerCancel={handleSplitPointerUp}
            />
            <div
              ref={outputContainerRef}
              className={`px-2 pb-2 pt-1 min-h-0 ${
                singleImageMode
                  ? ""
                  : dualArtifact
                    ? "flex flex-col"
                    : "flex flex-col gap-1.5 overflow-hidden"
              }`}
              style={{ flexBasis: `${(1 - splitRatio) * 100}%`, flexShrink: 0 }}
            >
              {dualArtifact ? (
                <>
                  {renderCheckpointArtifact(
                    images[0],
                    "min-h-0",
                    {
                      flexGrow: outputRatio,
                      flexShrink: 1,
                      flexBasis: 0,
                    },
                  )}
                  <div
                    role="separator"
                    aria-orientation="horizontal"
                    aria-label="Resize output panes"
                    title="Drag to resize"
                    className="
                      nodrag nopan nowheel
                      flex-shrink-0 h-1.5 my-1 cursor-ns-resize
                      bg-forge-border hover:bg-forge-accent
                      transition-colors duration-150
                    "
                    onPointerDown={handleOutputPointerDown}
                    onPointerMove={handleOutputPointerMove}
                    onPointerUp={handleOutputPointerUp}
                    onPointerCancel={handleOutputPointerUp}
                  />
                  {renderCheckpointArtifact(
                    images[1],
                    "min-h-0",
                    {
                      flexGrow: 1 - outputRatio,
                      flexShrink: 1,
                      flexBasis: 0,
                    },
                  )}
                </>
              ) : (
                images.map((filename) =>
                  renderCheckpointArtifact(
                    filename,
                    singleImageMode ? "h-full" : "flex-1 min-h-0",
                  ),
                )
              )}
            </div>
          </div>
        )}

        {/* Inline code editor for FreeformCode-style blocks */}
        {isCode && !useSplitLayout && (
          <div
            ref={editorWrapperRef}
            className="nodrag nopan nowheel px-2 pt-2 pb-1 flex-1 min-h-0"
          >
            <Suspense
              fallback={
                <div className="h-full w-full rounded border border-forge-border bg-forge-bg flex items-center justify-center text-[11px] text-forge-muted">
                  loading editor…
                </div>
              }
            >
              <MonacoCodeEditor
                value={typeof data.params?.code === "string" ? (data.params.code as string) : ""}
                onChange={handleCodeChange}
                height="100%"
                fontSize={8}
                ariaLabel="cell code"
                focusKey={id}
              />
            </Suspense>
          </div>
        )}

        {/* Inline image thumbnails for visualization blocks */}
        {(isViz || isCode) && images.length > 0 && singleImageMode && !useSplitLayout && (
          <div className="px-2 pb-2 flex-1 min-h-0">
            {images.map((filename) => {
              const url = checkpointId
                ? checkpointImageUrl(checkpointId, filename)
                : null;
              if (!url) return null;
              const interactive = filename.toLowerCase().endsWith(".html");
              if (interactive) {
                // Live iframe — plotly handles hover/pan/zoom directly.
                // The expand-to-lightbox affordance lives on a small corner
                // button so it doesn't compete with the chart for clicks.
                return (
                  <div
                    key={filename}
                    className="
                      nodrag nopan nowheel
                      relative block w-full h-full rounded overflow-hidden
                      border border-forge-border hover:border-forge-accent
                      transition-[border-color,box-shadow] duration-150
                      hover:shadow-md hover:shadow-forge-accent/10
                    "
                  >
                    <iframe
                      src={url}
                      title={filename}
                      className="block w-full h-full bg-white"
                      style={{ border: 0 }}
                    />
                    <ExpandOverlayButton
                      onClick={() => setLightboxSrc(url)}
                      title="Expand"
                    />
                  </div>
                );
              }
              return (
                <button
                  key={filename}
                  className="
                    nodrag nopan
                    block w-full h-full rounded overflow-hidden
                    border border-forge-border hover:border-forge-accent
                    transition-[border-color,box-shadow] duration-150 cursor-zoom-in
                    hover:shadow-md hover:shadow-forge-accent/10
                  "
                  onClick={(e) => {
                    e.stopPropagation();
                    setLightboxSrc(url);
                  }}
                  title="Click to expand"
                >
                  <img
                    src={url}
                    alt={filename}
                    loading="lazy"
                    className="block w-full h-full object-contain"
                    onLoad={(e) => {
                      const img = e.currentTarget;
                      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                        setPrimaryImageAspect(
                          img.naturalWidth / img.naturalHeight,
                        );
                      }
                    }}
                    draggable={false}
                  />
                </button>
              );
            })}
          </div>
        )}

        {(isViz || isCode) && images.length > 1 && !useSplitLayout && (
          <div className="px-2 pb-2 space-y-1.5">
            {images.map((filename) => {
              const url = checkpointId
                ? checkpointImageUrl(checkpointId, filename)
                : null;
              if (!url) return null;
              const interactive = filename.toLowerCase().endsWith(".html");
              if (interactive) {
                return (
                  <div
                    key={filename}
                    className="
                      nodrag nopan nowheel
                      relative block w-full rounded overflow-hidden
                      border border-forge-border hover:border-forge-accent
                      transition-[border-color,box-shadow] duration-150
                      hover:shadow-md hover:shadow-forge-accent/10
                    "
                  >
                    <iframe
                      src={url}
                      title={filename}
                      className="block w-full bg-white"
                      style={{ height: 160, border: 0 }}
                    />
                    <ExpandOverlayButton
                      onClick={() => setLightboxSrc(url)}
                      title="Expand"
                    />
                  </div>
                );
              }
              return (
                <button
                  key={filename}
                  className="
                    nodrag nopan
                    block w-full rounded overflow-hidden
                    border border-forge-border hover:border-forge-accent
                    transition-[border-color,box-shadow] duration-150 cursor-zoom-in
                    hover:shadow-md hover:shadow-forge-accent/10
                  "
                  onClick={(e) => {
                    e.stopPropagation();
                    setLightboxSrc(url);
                  }}
                  title="Click to expand"
                >
                  <img
                    src={url}
                    alt={filename}
                    loading="lazy"
                    className="block w-full object-contain"
                    draggable={false}
                  />
                </button>
              );
            })}
          </div>
        )}

        {/* Footer */}
        <div className="px-3 py-1.5 flex items-center justify-between gap-2">
          <span
            className={`inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded ${badge}`}
          >
            <span aria-hidden="true">{icon}</span>
            {category}
          </span>
          <span className="text-[10px] text-forge-muted">
            {STATUS_LABEL[status]}
          </span>
        </div>

        {showProgress && (
          <div className="px-3 pb-2">
            <div className="mb-1 flex items-center justify-between gap-2 text-[9px] text-forge-muted">
              <span className="truncate">
                {progressLabel && progressLabel.trim().length > 0
                  ? progressLabel
                  : "Working"}
              </span>
              <span className="font-mono">
                {typeof progressTotal === "number"
                  ? `${progressCurrent ?? 0}/${progressTotal}`
                  : `${progressCurrent ?? 0}`}
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded bg-forge-border/70">
              <div
                className={`h-full bg-forge-running ${progressPercent === undefined ? "animate-pulse" : "transition-[width] duration-300 ease-out"}`}
                style={{
                  width:
                    progressPercent === undefined
                      ? "35%"
                      : `${Math.max(2, Math.round(progressPercent * 100))}%`,
                }}
              />
            </div>
          </div>
        )}

        {/* Error display: multi-line errors (e.g. tracebacks from FreeformCode)
            render in a scrollable monospace panel; single-line errors keep the
            compact truncated tooltip. */}
        {status === "error" && nodeState?.errorMessage && (
          nodeState.errorMessage.includes("\n") ? (
            <div className="nodrag nopan nowheel px-2 pb-2 min-h-0">
              <pre
                className="
                  text-[10px] text-forge-error font-mono leading-snug
                  bg-forge-bg/60 border border-forge-error/40 rounded
                  px-2 py-1.5 overflow-auto whitespace-pre
                  max-h-48
                "
              >
                {nodeState.errorMessage}
              </pre>
            </div>
          ) : (
            <div className="px-3 pb-2">
              <p
                className="text-[10px] text-forge-error truncate"
                title={nodeState.errorMessage}
              >
                {nodeState.errorMessage}
              </p>
            </div>
          )
        )}

        {/* Output handles — position the Handle directly so its DOM center
            (where React Flow attaches edges) matches the visual dot. */}
        {outputHandles.map((h, i) => {
          const top = nOutputs > 1 ? `${30 + i * 24}px` : "50%";
          return (
            <div key={h.id}>
              <Handle
                id={h.id}
                type="source"
                position={Position.Right}
                style={{
                  top,
                  background: "#6366f1",
                  border: "2px solid #818cf8",
                  width: 10,
                  height: 10,
                }}
                title={h.label}
              />
              <span
                className="absolute w-[82px] text-[9px] text-left text-forge-muted leading-tight pointer-events-none"
                style={{ top, right: -90, transform: "translateY(-50%)" }}
              >
                {h.label}
              </span>
            </div>
          );
        })}
      </div>

      {/* Lightbox — portalled to document.body so it escapes the RF transform */}
      {lightboxSrc &&
        createPortal(
          <NodeLightbox
            src={lightboxSrc}
            onClose={() => setLightboxSrc(null)}
          />,
          document.body,
        )}
    </>
  );
});

// ── Inline expand affordance ──────────────────────────────────────────────────

function ExpandOverlayButton({
  onClick,
  title,
}: {
  onClick: () => void;
  title: string;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      className="
        nodrag nopan nowheel
        absolute top-1 right-1 z-10
        w-6 h-6 flex items-center justify-center
        rounded bg-forge-bg/80 hover:bg-forge-bg text-forge-muted hover:text-forge-text
        border border-forge-border hover:border-forge-accent
        text-xs leading-none
        transition-[background-color,color,border-color] duration-150
      "
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      ⛶
    </button>
  );
}

// ── Lightbox ──────────────────────────────────────────────────────────────────

function NodeLightbox({
  src,
  onClose,
}: {
  src: string;
  onClose: () => void;
}) {
  // Close on Escape
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [onClose]);

  const interactive = src.toLowerCase().endsWith(".html");

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm animate-fade-in"
      onClick={onClose}
    >
      <div
        className="relative bg-forge-surface border border-forge-border rounded-lg shadow-2xl overflow-hidden max-w-[92vw] max-h-[92vh] animate-fade-in-scale"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          className="absolute top-2 right-2 z-10 w-7 h-7 flex items-center justify-center rounded-full bg-forge-bg/80 text-forge-muted hover:text-forge-text transition-colors text-sm"
          onClick={onClose}
          aria-label="Close"
        >
          ✕
        </button>
        {interactive ? (
          <iframe
            src={src}
            title="Interactive visualization"
            className="bg-white"
            style={{ width: "85vw", height: "85vh", border: 0 }}
          />
        ) : (
          <img
            src={src}
            alt="Visualization output"
            className="max-w-[92vw] max-h-[92vh] object-contain"
            draggable={false}
          />
        )}
      </div>
    </div>
  );
}
