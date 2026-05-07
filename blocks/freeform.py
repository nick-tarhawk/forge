from __future__ import annotations

import ast
import io
import linecache
import traceback as _traceback
import types
from contextlib import contextmanager, redirect_stdout
from html import escape
from typing import Any, Iterator

import dill

import numpy as np
import pandas as pd

from backend.block import (
    BaseBlock,
    BlockOutput,
    BlockParams,
    BlockValidationError,
    HtmlArtifact,
    block_param,
)


_MAX_SLOTS = 8
_MAX_STDOUT_BYTES = 64 * 1024
_MAX_DATAFRAME_DISPLAY_ROWS = 100
_MAX_ERROR_BYTES = 16 * 1024
_USER_CODE_FILENAME = "<FreeformCode>"

_DEFAULT_CODE = """\
# `data` is the parent's DataFrame (or the variable named `data` from the parent's namespace).
# Define output_0..output_N for downstream regular blocks.
# All variables you define here are visible to downstream freeform blocks.
# A bare expression on the last line displays its value (Jupyter-style):
#   `df` shows the DataFrame, `fig` shows a figure, `42` shows `42`.
# `print(...)` and `fig.show()` also render into the cell's output panel.
output_0 = data.copy()
"""


def _split_last_expr(tree: ast.Module) -> ast.Expression | None:
    """If the module's last node is a bare expression, separate it for eval.

    This is what gives FreeformCode its Jupyter-cell feel: the body is exec'd
    for side effects, then the trailing expression (if any) is eval'd so its
    value can be captured and rendered.
    """
    if tree.body and isinstance(tree.body[-1], ast.Expr):
        last_node = tree.body.pop()
        expr_module = ast.Expression(body=last_node.value)
        ast.copy_location(expr_module, last_node)
        return expr_module
    return None


@contextmanager
def _capture_show_calls(shown: list[Any]) -> Iterator[None]:
    """Redirect `.show()` calls into a list instead of opening browsers/windows.

    Plotly's `Figure.show()` defaults to a browser renderer; matplotlib's
    `pyplot.show()` opens a GUI window. Inside a cell we want both to add
    the figure to the cell's output instead.
    """
    patches: list[tuple[Any, str, Any]] = []

    try:
        import plotly.graph_objects as go  # type: ignore[import-not-found]
    except ImportError:
        pass
    else:
        original_go_show = go.Figure.show

        def _go_show_intercept(self: Any, *args: Any, **kwargs: Any) -> None:
            del args, kwargs
            shown.append(self)

        go.Figure.show = _go_show_intercept  # type: ignore[method-assign]
        patches.append((go.Figure, "show", original_go_show))

    try:
        import matplotlib.pyplot as plt  # type: ignore[import-not-found]
    except ImportError:
        pass
    else:
        original_plt_show = plt.show

        def _plt_show_intercept(*args: Any, **kwargs: Any) -> None:
            del args, kwargs
            fig = plt.gcf()
            if fig is not None:
                shown.append(fig)

        plt.show = _plt_show_intercept
        patches.append((plt, "show", original_plt_show))

    try:
        yield
    finally:
        for owner, name, original in patches:
            setattr(owner, name, original)


def _format_user_traceback(exc: BaseException, code_text: str) -> str:
    """Format a traceback for a user cell error, hiding the FreeformCode harness.

    Two improvements over `traceback.format_exc()` here:
    1. Frames whose filename isn't `<FreeformCode>` (i.e. our own `exec` call
       in execute()) are skipped, so the user sees a chain that starts at
       their code instead of inside Forge.
    2. We seed `linecache` with the cell's source, so `<FreeformCode>` frames
       render with the actual offending line (otherwise traceback prints
       `File "<FreeformCode>", line N, in <module>` with no source).
    """
    code_lines = [line + "\n" for line in code_text.splitlines()]
    linecache.cache[_USER_CODE_FILENAME] = (
        len(code_text), None, code_lines, _USER_CODE_FILENAME,
    )

    tb = exc.__traceback__
    while tb is not None and tb.tb_frame.f_code.co_filename != _USER_CODE_FILENAME:
        tb = tb.tb_next

    formatted = _traceback.format_exception(
        type(exc), exc, tb if tb is not None else exc.__traceback__,
    )
    return "".join(formatted)


# Types we know dill serializes without issue. Top-level values of these
# types skip the pre-flight pickle test — that's the difference between a
# well-behaved cell paying nothing and paying the cost of pickling its data
# twice (once for the test, once in the engine's persist step).
_NAMESPACE_FAST_TYPES: tuple[type, ...] = (
    type(None), bool, int, float, complex, str, bytes, bytearray,
    pd.DataFrame, pd.Series, pd.Index,
    np.ndarray, np.generic,
)


def _filter_unpicklable_namespace(
    namespace: dict[str, Any],
) -> tuple[dict[str, Any], list[tuple[str, str, str]]]:
    """Return a namespace safe to dill-pickle, plus a list of dropped entries.

    The Forge engine persists each FreeformCode cell's namespace via dill so
    downstream cells can consume it. Some values commonly land in the
    namespace that can't be serialized — DB connections, generators, file
    handles, threads, Snowflake handlers — and one bad value fails the entire
    pickle, breaking the cell.

    Strategy: skip values of known-safe types entirely, bulk-test the rest,
    and only walk per-key when the bulk test fails. Returned `dropped`
    entries are (name, type, error) triples used for the cell's warning.
    """
    risky_keys = [
        k for k, v in namespace.items() if not isinstance(v, _NAMESPACE_FAST_TYPES)
    ]
    if not risky_keys:
        return namespace, []

    risky_subset = {k: namespace[k] for k in risky_keys}
    try:
        dill.dumps(risky_subset, recurse=True)
        return namespace, []
    except Exception:
        pass

    safe: dict[str, Any] = {k: v for k, v in namespace.items() if k not in risky_keys}
    dropped: list[tuple[str, str, str]] = []
    for key in risky_keys:
        value = namespace[key]
        try:
            dill.dumps(value, recurse=True)
        except Exception as exc:
            dropped.append((key, type(value).__name__, str(exc).splitlines()[0]))
            continue
        safe[key] = value
    return safe, dropped


def _is_figure_like(value: Any) -> bool:
    if isinstance(value, (pd.DataFrame, types.ModuleType)):
        return False
    return (
        hasattr(value, "write_html")
        or hasattr(value, "savefig")
        or hasattr(value, "write_image")
    )


def _build_display_html(
    stdout_text: str,
    repr_text: str,
    dataframe_html: str,
) -> str:
    """Bundle textual + tabular cell output into one self-contained HTML page.

    Returns "" when there's nothing to display, signalling the caller to
    skip emitting an artifact entirely (avoids empty iframes). Theming
    matches the Forge dark canvas so the iframe blends with the node chrome.
    """
    if not (stdout_text or repr_text or dataframe_html):
        return ""

    parts: list[str] = []
    if stdout_text:
        parts.append(f'<pre class="stream">{escape(stdout_text)}</pre>')
    if dataframe_html:
        parts.append(f'<div class="display">{dataframe_html}</div>')
    if repr_text:
        parts.append(f'<pre class="repr">{escape(repr_text)}</pre>')
    body = "\n".join(parts)

    return (
        "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><style>"
        "body{margin:0;padding:8px 10px;"
        "font-family:ui-monospace,SFMono-Regular,Menlo,monospace;"
        "font-size:11px;color:#e7e9ee;background:#1a1c20;}"
        "pre.stream,pre.repr{margin:0 0 6px 0;white-space:pre-wrap;"
        "word-break:break-word;}"
        "pre.repr{color:#c9cdd4;}"
        ".display{overflow-x:auto;margin-bottom:6px;}"
        ".display table{border-collapse:collapse;font-size:11px;}"
        ".display th,.display td{border:1px solid #2c3038;padding:2px 6px;}"
        ".display th{background:#20232a;}"
        ".display tr:nth-child(even){background:#1d2025;}"
        f"</style></head><body>{body}</body></html>"
    )


class _SlotProxy:
    """Read-only namespace proxy. Attribute access maps to dict keys.

    Used in FreeformCode cells to expose parent-cell namespaces under stable
    names like `in_0`, `in_1`, … . Reading is direct (`in_0.x`); writing is
    intentionally blocked because the parent's state is upstream and must not
    diverge from its checkpoint.
    """

    __slots__ = ("_slot_name", "_namespace")

    def __init__(self, slot_name: str, namespace: dict[str, Any]) -> None:
        object.__setattr__(self, "_slot_name", slot_name)
        object.__setattr__(self, "_namespace", namespace)

    def __getattr__(self, key: str) -> Any:
        ns = object.__getattribute__(self, "_namespace")
        if key in ns:
            return ns[key]
        slot_name = object.__getattribute__(self, "_slot_name")
        raise AttributeError(
            f"{slot_name} has no variable {key!r} (available: {sorted(ns.keys())})"
        )

    def __setattr__(self, key: str, value: Any) -> None:
        slot_name = object.__getattribute__(self, "_slot_name")
        raise AttributeError(
            f"{slot_name} is read-only — copy a value out before mutating it."
        )

    def __dir__(self) -> list[str]:
        return sorted(object.__getattribute__(self, "_namespace").keys())

    def __contains__(self, key: str) -> bool:
        return key in object.__getattribute__(self, "_namespace")

    def __repr__(self) -> str:
        ns = object.__getattribute__(self, "_namespace")
        slot_name = object.__getattribute__(self, "_slot_name")
        keys = list(ns.keys())[:8]
        more = "" if len(ns) <= 8 else f", … +{len(ns) - 8}"
        return f"<{slot_name} keys=[{', '.join(repr(k) for k in keys)}{more}]>"


def _coerce_slot_count(value: Any, *, default: int, low: int, high: int) -> int:
    if value is None:
        return default
    try:
        n = int(value)
    except (TypeError, ValueError):
        return default
    if n < low:
        return low
    if n > high:
        return high
    return n


class FreeformCode(BaseBlock):
    name = "Freeform Code"
    version = "2.0.0"
    category = "Custom"
    description = (
        "Execute arbitrary Python in a node, like a Jupyter cell. "
        "Inputs and outputs are configurable. The cell's full namespace (every "
        "variable you define) flows to downstream Freeform Code cells."
    )
    usage_notes = [
        "Set `n_inputs` to wire 0+ parents.",
        "Set `n_outputs` to expose 1+ output handles.",
        "Inside the cell: `pd` and `np` are imported. With 1 input, the parent's namespace is spread into your scope (e.g. `data` available directly). With 2+ inputs, access each parent via `in_0`, `in_1`, … (read-only).",
        "Assign `output_0`, `output_1`, … to expose values on the corresponding output handles. Non-DataFrame values go through to namespace consumers but show as empty DataFrames to regular consumers.",
    ]
    n_inputs = 1
    output_labels = ["output_0"]
    produces_namespace = True
    consumes_namespace = True
    arity_input_param = "n_inputs"
    arity_output_param = "n_outputs"

    class Params(BlockParams):
        n_inputs: int = block_param(
            1,
            description=f"Number of input handles (0–{_MAX_SLOTS}).",
            example=2,
        )
        n_outputs: int = block_param(
            1,
            description=f"Number of output handles (1–{_MAX_SLOTS}).",
            example=2,
        )
        code: str = block_param(
            _DEFAULT_CODE,
            description="Python code defining the cell body.",
        )

    @classmethod
    def resolve_n_inputs(cls, params: dict[str, Any] | None = None) -> int:
        params = params or {}
        return _coerce_slot_count(params.get("n_inputs"), default=1, low=0, high=_MAX_SLOTS)

    @classmethod
    def resolve_output_labels(cls, params: dict[str, Any] | None = None) -> list[str]:
        params = params or {}
        n = _coerce_slot_count(params.get("n_outputs"), default=1, low=1, high=_MAX_SLOTS)
        return [f"output_{i}" for i in range(n)]

    @classmethod
    def resolve_input_labels(cls, params: dict[str, Any] | None = None) -> list[str]:
        n = cls.resolve_n_inputs(params)
        return [f"in_{i}" for i in range(n)]

    def execute(self, data: Any, params: Params) -> BlockOutput:
        n_inputs = type(self).resolve_n_inputs(params.model_dump())
        n_outputs = len(type(self).resolve_output_labels(params.model_dump()))

        # Normalize `data` into a list of parent namespaces.
        parent_namespaces: list[dict[str, Any]] = []
        if n_inputs == 1:
            if not isinstance(data, dict):
                raise BlockValidationError(
                    "FreeformCode expected a parent namespace dict for n_inputs=1; "
                    f"received {type(data).__name__}. (consumes_namespace synthesizes "
                    "{'data': <df>} for non-namespace parents.)"
                )
            parent_namespaces = [data]
        elif n_inputs >= 2:
            if not isinstance(data, list):
                raise BlockValidationError(
                    f"FreeformCode expected a list of parent namespaces for n_inputs={n_inputs}; "
                    f"received {type(data).__name__}."
                )
            parent_namespaces = list(data)

        # Build the execution environment. `harness_keys` are the names we
        # injected as scaffolding (pd, np, slot proxies) — these are stripped
        # from the outgoing namespace. Spread parent-namespace keys are NOT
        # harness keys: the cell may have read, modified, or replaced them, and
        # downstream cells should see the cell's final value.
        env: dict[str, Any] = {"pd": pd, "np": np}
        harness_keys: set[str] = {"pd", "np"}

        if n_inputs == 1:
            # Single-input ergonomics: spread the parent namespace into env so the
            # cell reads like a continuation (Jupyter-style). Slot proxy still
            # exposed as `in_0` for explicit access.
            ns0 = parent_namespaces[0]
            env["in_0"] = _SlotProxy("in_0", ns0)
            harness_keys.add("in_0")
            for key, value in ns0.items():
                env[key] = value
        else:
            for idx, ns in enumerate(parent_namespaces):
                slot_name = f"in_{idx}"
                env[slot_name] = _SlotProxy(slot_name, ns)
                harness_keys.add(slot_name)

        code_text = params.code or ""

        # Parse the cell. If the last node is a bare expression, peel it off
        # so we can eval it separately and capture its value (Jupyter-style
        # display) — `df` on a final line should render the DataFrame.
        try:
            tree = ast.parse(code_text, mode="exec")
        except SyntaxError as exc:
            raise BlockValidationError(f"FreeformCode parse failed: {exc}") from exc
        last_expr_module = _split_last_expr(tree)
        body_code = compile(tree, "<FreeformCode>", "exec")
        last_expr_code = (
            compile(last_expr_module, "<FreeformCode>", "eval")
            if last_expr_module is not None
            else None
        )

        stdout_buf = io.StringIO()
        shown_figures: list[Any] = []
        last_value: Any = None

        try:
            with redirect_stdout(stdout_buf), _capture_show_calls(shown_figures):
                exec(body_code, env)
                if last_expr_code is not None:
                    last_value = eval(last_expr_code, env)
        except Exception as exc:
            tb_text = _format_user_traceback(exc, code_text)
            stdout_text = stdout_buf.getvalue()
            parts: list[str] = []
            if stdout_text.strip():
                parts.append(stdout_text.rstrip())
                parts.append("")
            parts.append(tb_text.rstrip())
            msg = "\n".join(parts)
            if len(msg) > _MAX_ERROR_BYTES:
                msg = msg[:_MAX_ERROR_BYTES] + "\n... (error output truncated)"
            raise BlockValidationError(msg) from exc

        # Collect output frames from declared output_i variables.
        outputs: dict[str, pd.DataFrame] = {}
        for i in range(n_outputs):
            handle = f"output_{i}"
            value = env.get(handle)
            if isinstance(value, pd.DataFrame):
                outputs[handle] = value
            else:
                # Placeholder so regular downstream consumers don't break, while
                # the real value still travels in the namespace.
                outputs[handle] = pd.DataFrame()

        # Capture the full user namespace: everything in env except harness
        # scaffolding and dunder/builtin noise.
        user_namespace: dict[str, Any] = {
            key: value
            for key, value in env.items()
            if key not in harness_keys and not key.startswith("__")
        }

        # The engine pickles this namespace via dill so downstream cells can
        # read it. Some values can't be pickled (DB connections, generators,
        # threads, file handles). Drop those rather than failing the cell —
        # they couldn't have travelled downstream regardless.
        user_namespace, _dropped_namespace = _filter_unpicklable_namespace(user_namespace)

        # Pure-Jupyter display: only `.show()`-ed figures and the last bare
        # expression render. Stdout, repr, and DataFrames bundle into one
        # composite HTML panel so common cases stay a single artifact (which
        # plays well with the editor/output split layout).
        images: list[Any] = []
        seen_ids: set[int] = set()
        for fig in shown_figures:
            if id(fig) not in seen_ids:
                seen_ids.add(id(fig))
                images.append(fig)

        repr_text = ""
        dataframe_html = ""
        if last_value is not None:
            if isinstance(last_value, pd.DataFrame):
                dataframe_html = last_value.to_html(
                    max_rows=_MAX_DATAFRAME_DISPLAY_ROWS,
                    classes="dataframe",
                    border=0,
                )
            elif _is_figure_like(last_value):
                if id(last_value) not in seen_ids:
                    seen_ids.add(id(last_value))
                    images.append(last_value)
            else:
                repr_text = repr(last_value)

        stdout_text = stdout_buf.getvalue()
        if len(stdout_text) > _MAX_STDOUT_BYTES:
            stdout_text = (
                stdout_text[:_MAX_STDOUT_BYTES] + "\n... (output truncated)\n"
            )

        if _dropped_namespace:
            note_lines = [
                f"[Forge] Dropped {len(_dropped_namespace)} unpicklable variable(s) "
                "from the cell namespace (won't be available downstream):",
            ]
            for key, type_name, err in _dropped_namespace:
                note_lines.append(f"  - {key} ({type_name}): {err}")
            stdout_text = "\n".join(note_lines) + "\n\n" + stdout_text

        display_html = _build_display_html(stdout_text, repr_text, dataframe_html)
        if display_html:
            # Display panel sits first so it appears above any figures in the
            # frontend's stacked / single-image renderer.
            images.insert(0, HtmlArtifact(html=display_html))

        return BlockOutput(
            data=outputs["output_0"],
            outputs=outputs,
            images=images,
            namespace=user_namespace,
        )
