import { useEffect, useMemo, useState } from "react";
import type { BlockParamSpec, WidgetKind } from "@/types/pipeline";

interface InlineParamWidgetProps {
  paramSpec: BlockParamSpec;
  value: unknown;
  onChange: (next: unknown) => void;
  /** Disabled while the node is running so dragging a slider can't queue
   *  hundreds of staleness flips against an in-flight execution. */
  disabled?: boolean;
}

const BASE_INPUT_CLASS =
  "nodrag nopan nowheel block w-full px-1.5 py-0.5 text-[11px] " +
  "bg-forge-bg border border-forge-border rounded text-forge-text " +
  "placeholder:text-forge-muted focus:outline-none focus:border-forge-accent " +
  "disabled:opacity-50 disabled:cursor-not-allowed";

function num(value: unknown, fallback = 0): number {
  if (typeof value === "number" && !Number.isNaN(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallback;
}

function str(value: unknown, fallback = ""): string {
  if (value === null || value === undefined) return fallback;
  return String(value);
}

function bool(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value.toLowerCase() === "true";
  return Boolean(value);
}

function widgetOption<T>(
  options: Record<string, unknown> | null | undefined,
  key: string,
  fallback: T,
): T {
  if (!options) return fallback;
  const raw = options[key];
  if (raw === undefined || raw === null) return fallback;
  return raw as T;
}

interface DateRange {
  start: string;
  end: string;
}

function parseDateRange(raw: unknown): DateRange {
  if (typeof raw !== "string" || !raw.trim()) {
    return { start: "", end: "" };
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      return {
        start: typeof parsed.start === "string" ? parsed.start : "",
        end: typeof parsed.end === "string" ? parsed.end : "",
      };
    }
  } catch {
    /* fall through to default */
  }
  return { start: "", end: "" };
}

export function InlineParamWidget({
  paramSpec,
  value,
  onChange,
  disabled = false,
}: InlineParamWidgetProps) {
  const kind = paramSpec.widget_kind as WidgetKind | undefined | null;
  if (!kind) return null;

  switch (kind) {
    case "slider":
      return (
        <SliderWidget
          paramSpec={paramSpec}
          value={value}
          onChange={onChange}
          disabled={disabled}
        />
      );
    case "number":
      return (
        <NumberWidget value={value} onChange={onChange} disabled={disabled} />
      );
    case "dropdown":
      return (
        <DropdownWidget
          paramSpec={paramSpec}
          value={value}
          onChange={onChange}
          disabled={disabled}
        />
      );
    case "text":
      return (
        <TextWidget value={value} onChange={onChange} disabled={disabled} />
      );
    case "date":
      return (
        <DateWidget value={value} onChange={onChange} disabled={disabled} />
      );
    case "daterange":
      return (
        <DateRangeWidget
          value={value}
          onChange={onChange}
          disabled={disabled}
        />
      );
    case "toggle":
      return (
        <ToggleWidget
          paramSpec={paramSpec}
          value={value}
          onChange={onChange}
          disabled={disabled}
        />
      );
    default:
      return null;
  }
}

// ── Individual widgets ──────────────────────────────────────────────────────

function SliderWidget({
  paramSpec,
  value,
  onChange,
  disabled,
}: InlineParamWidgetProps) {
  const min = num(widgetOption(paramSpec.widget_options, "min", 0), 0);
  const max = num(widgetOption(paramSpec.widget_options, "max", 100), 100);
  const step = num(widgetOption(paramSpec.widget_options, "step", 1), 1);
  const current = num(value, num(paramSpec.default, min));

  // Local state for smooth dragging; commit on release so each frame doesn't
  // push a staleness flip through the whole pipeline.
  const [draft, setDraft] = useState<number>(current);
  useEffect(() => {
    setDraft(current);
  }, [current]);

  return (
    <div className="flex items-center gap-2">
      <input
        type="range"
        className="nodrag nopan nowheel flex-1 accent-forge-accent disabled:opacity-50"
        min={min}
        max={max}
        step={step}
        value={draft}
        disabled={disabled}
        onChange={(e) => setDraft(Number(e.target.value))}
        onMouseUp={(e) => onChange(Number((e.target as HTMLInputElement).value))}
        onTouchEnd={(e) =>
          onChange(Number((e.target as HTMLInputElement).value))
        }
        onKeyUp={(e) =>
          onChange(Number((e.target as HTMLInputElement).value))
        }
      />
      <span className="text-[10px] text-forge-muted tabular-nums w-12 text-right">
        {Number.isFinite(draft) ? draft : "—"}
      </span>
    </div>
  );
}

function NumberWidget({
  value,
  onChange,
  disabled,
}: Omit<InlineParamWidgetProps, "paramSpec">) {
  return (
    <input
      type="number"
      className={BASE_INPUT_CLASS}
      value={str(value, "")}
      disabled={disabled}
      onChange={(e) => {
        const v = e.target.value;
        onChange(v === "" ? "" : Number(v));
      }}
    />
  );
}

function DropdownWidget({
  paramSpec,
  value,
  onChange,
  disabled,
}: InlineParamWidgetProps) {
  const rawOptions = widgetOption<unknown[]>(
    paramSpec.widget_options,
    "options",
    [],
  );
  const options = useMemo(() => {
    if (!Array.isArray(rawOptions)) return [];
    return rawOptions.map((opt) => {
      if (opt && typeof opt === "object" && "value" in opt) {
        const o = opt as { value: unknown; label?: unknown };
        return {
          value: String(o.value),
          label: o.label === undefined ? String(o.value) : String(o.label),
        };
      }
      return { value: String(opt), label: String(opt) };
    });
  }, [rawOptions]);

  return (
    <select
      className={BASE_INPUT_CLASS}
      value={str(value, "")}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    >
      {options.map((opt) => (
        <option key={opt.value} value={opt.value}>
          {opt.label}
        </option>
      ))}
    </select>
  );
}

function TextWidget({
  value,
  onChange,
  disabled,
}: Omit<InlineParamWidgetProps, "paramSpec">) {
  return (
    <input
      type="text"
      className={BASE_INPUT_CLASS}
      value={str(value, "")}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

function DateWidget({
  value,
  onChange,
  disabled,
}: Omit<InlineParamWidgetProps, "paramSpec">) {
  return (
    <input
      type="date"
      className={BASE_INPUT_CLASS}
      value={str(value, "")}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

function DateRangeWidget({
  value,
  onChange,
  disabled,
}: Omit<InlineParamWidgetProps, "paramSpec">) {
  const range = parseDateRange(value);
  const commit = (next: DateRange) => {
    onChange(JSON.stringify(next));
  };
  return (
    <div className="flex items-center gap-1.5">
      <input
        type="date"
        className={BASE_INPUT_CLASS}
        value={range.start}
        disabled={disabled}
        onChange={(e) => commit({ ...range, start: e.target.value })}
      />
      <span className="text-[10px] text-forge-muted">–</span>
      <input
        type="date"
        className={BASE_INPUT_CLASS}
        value={range.end}
        disabled={disabled}
        onChange={(e) => commit({ ...range, end: e.target.value })}
      />
    </div>
  );
}

function ToggleWidget({
  paramSpec,
  value,
  onChange,
  disabled,
}: InlineParamWidgetProps) {
  const checked = bool(value);
  return (
    <label className="flex items-center gap-2 cursor-pointer select-none">
      <input
        type="checkbox"
        className="nodrag nopan nowheel accent-forge-accent disabled:opacity-50"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="text-[11px] text-forge-text">
        {checked ? "On" : "Off"}
      </span>
      <span className="text-[10px] text-forge-muted ml-auto">
        {paramSpec.key}
      </span>
    </label>
  );
}
