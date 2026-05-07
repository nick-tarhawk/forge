"""Inline-widget IO blocks: zero-input source blocks whose value is set
directly on the canvas via a slider, dropdown, text box, date picker, etc.

Each block declares a single param annotated with `widget_kind` so the
frontend renders the appropriate control inline on the node body. Editing
the widget reuses the standard param-update flow, so staleness propagates
to downstream nodes automatically.
"""
from __future__ import annotations

import json
from typing import Any

import pandas as pd

from backend.block import (
    BaseBlock,
    BlockOutput,
    BlockParams,
    BlockValidationError,
    block_param,
)


class Slider(BaseBlock):
    name = "Slider"
    version = "1.0.0"
    category = "IO"
    description = "Numeric slider. Drag to set a value within [min, max]; emits as a 1-row DataFrame."
    n_inputs = 0
    output_labels = ["Value"]

    class Params(BlockParams):
        value: float = block_param(
            0.0,
            description="Current slider value.",
            example=50.0,
            widget_kind="slider",
            widget_options={"min": 0, "max": 100, "step": 1},
        )

    def validate(self, data) -> None:
        if data is not None:
            raise BlockValidationError("Slider expects no input data.")

    def execute(self, data, params: Params | None = None) -> BlockOutput:
        if params is None:
            raise BlockValidationError("Slider requires params.")
        return BlockOutput(data=pd.DataFrame({"value": [float(params.value)]}))


class NumberInput(BaseBlock):
    name = "Number Input"
    version = "1.0.0"
    category = "IO"
    description = "Type a numeric value. Emits as a 1-row DataFrame."
    n_inputs = 0
    output_labels = ["Value"]

    class Params(BlockParams):
        value: float = block_param(
            0.0,
            description="Numeric value.",
            example=42.0,
            widget_kind="number",
        )

    def validate(self, data) -> None:
        if data is not None:
            raise BlockValidationError("Number Input expects no input data.")

    def execute(self, data, params: Params | None = None) -> BlockOutput:
        if params is None:
            raise BlockValidationError("Number Input requires params.")
        return BlockOutput(data=pd.DataFrame({"value": [float(params.value)]}))


class Dropdown(BaseBlock):
    name = "Dropdown"
    version = "1.0.0"
    category = "IO"
    description = "Pick one option from a fixed list. Emits the chosen string as a 1-row DataFrame."
    n_inputs = 0
    output_labels = ["Value"]

    class Params(BlockParams):
        value: str = block_param(
            "option_1",
            description="Currently selected option.",
            example="option_1",
            widget_kind="dropdown",
            widget_options={"options": ["option_1", "option_2", "option_3"]},
        )

    def validate(self, data) -> None:
        if data is not None:
            raise BlockValidationError("Dropdown expects no input data.")

    def execute(self, data, params: Params | None = None) -> BlockOutput:
        if params is None:
            raise BlockValidationError("Dropdown requires params.")
        return BlockOutput(data=pd.DataFrame({"value": [str(params.value)]}))


class TextInput(BaseBlock):
    name = "Text Input"
    version = "1.0.0"
    category = "IO"
    description = "Free-form text value. Emits the string as a 1-row DataFrame."
    n_inputs = 0
    output_labels = ["Value"]

    class Params(BlockParams):
        value: str = block_param(
            "",
            description="Text value.",
            example="hello",
            widget_kind="text",
        )

    def validate(self, data) -> None:
        if data is not None:
            raise BlockValidationError("Text Input expects no input data.")

    def execute(self, data, params: Params | None = None) -> BlockOutput:
        if params is None:
            raise BlockValidationError("Text Input requires params.")
        return BlockOutput(data=pd.DataFrame({"value": [str(params.value)]}))


class DatePicker(BaseBlock):
    name = "Date Picker"
    version = "1.0.0"
    category = "IO"
    description = "Pick a single date (YYYY-MM-DD). Emits as a 1-row DataFrame."
    n_inputs = 0
    output_labels = ["Date"]

    class Params(BlockParams):
        value: str = block_param(
            "",
            description="Selected date as YYYY-MM-DD.",
            example="2026-01-15",
            widget_kind="date",
        )

    def validate(self, data) -> None:
        if data is not None:
            raise BlockValidationError("Date Picker expects no input data.")

    def execute(self, data, params: Params | None = None) -> BlockOutput:
        if params is None:
            raise BlockValidationError("Date Picker requires params.")
        text = (params.value or "").strip()
        if text:
            try:
                pd.to_datetime(text)
            except Exception as exc:
                raise BlockValidationError(
                    f"Date Picker received an unparseable date: {text!r}"
                ) from exc
        return BlockOutput(data=pd.DataFrame({"date": [text]}))


class DateRangePicker(BaseBlock):
    name = "Date Range Picker"
    version = "1.0.0"
    category = "IO"
    description = "Pick a [start, end] date range. Emits as a 1-row DataFrame with start_date and end_date columns."
    n_inputs = 0
    output_labels = ["Range"]

    class Params(BlockParams):
        value: str = block_param(
            "",
            description="Selected range encoded as JSON: {\"start\": \"YYYY-MM-DD\", \"end\": \"YYYY-MM-DD\"}.",
            example='{"start": "2026-01-01", "end": "2026-01-31"}',
            widget_kind="daterange",
        )

    def validate(self, data) -> None:
        if data is not None:
            raise BlockValidationError("Date Range Picker expects no input data.")

    def execute(self, data, params: Params | None = None) -> BlockOutput:
        if params is None:
            raise BlockValidationError("Date Range Picker requires params.")
        raw = (params.value or "").strip()
        start = ""
        end = ""
        if raw:
            try:
                payload: Any = json.loads(raw)
            except Exception as exc:
                raise BlockValidationError(
                    f"Date Range Picker value must be JSON like "
                    '{"start":"YYYY-MM-DD","end":"YYYY-MM-DD"}; got: ' + raw
                ) from exc
            if not isinstance(payload, dict):
                raise BlockValidationError(
                    "Date Range Picker JSON must be an object with start/end keys."
                )
            start = str(payload.get("start", "") or "")
            end = str(payload.get("end", "") or "")
            for label, value in (("start", start), ("end", end)):
                if value:
                    try:
                        pd.to_datetime(value)
                    except Exception as exc:
                        raise BlockValidationError(
                            f"Date Range Picker {label} date is unparseable: {value!r}"
                        ) from exc
        return BlockOutput(
            data=pd.DataFrame({"start_date": [start], "end_date": [end]}),
        )


class Toggle(BaseBlock):
    name = "Toggle"
    version = "1.0.0"
    category = "IO"
    description = "Boolean on/off switch. Emits the value as a 1-row DataFrame."
    n_inputs = 0
    output_labels = ["Value"]

    class Params(BlockParams):
        value: bool = block_param(
            False,
            description="Toggle state.",
            example=True,
            widget_kind="toggle",
        )

    def validate(self, data) -> None:
        if data is not None:
            raise BlockValidationError("Toggle expects no input data.")

    def execute(self, data, params: Params | None = None) -> BlockOutput:
        if params is None:
            raise BlockValidationError("Toggle requires params.")
        return BlockOutput(data=pd.DataFrame({"value": [bool(params.value)]}))
