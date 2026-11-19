"""Content-free timing spans for synchronous knowledge retrieval.

Events go to the normal service log; no tracing service or credentials are needed.
ContextVar keeps simultaneous tool calls isolated, including worker threads.
"""

from __future__ import annotations

import json
import logging
import math
import os
import re
from collections.abc import Callable
from contextvars import ContextVar
from functools import wraps
from time import perf_counter, time
from typing import Any, ParamSpec, TypeVar
from uuid import UUID, uuid4

logger = logging.getLogger("hilo.retrieval")
LOG_MARKER = "HILO_RETRIEVAL "
_CURRENT: ContextVar[RetrievalSpan | None] = ContextVar("retrieval_span", default=None)
_P = ParamSpec("_P")
_R = TypeVar("_R")
_COUNTERS = {
    "result_count",
    "candidate_count",
    "document_count",
    "page_count",
    "body_page_count",
    "query_count",
    "missing_query_count",
    "attempt",
    "indexed_count",
    "citation_count",
    "global_count",
    "user_count",
    "thread_count",
    "fallback",
    "cache_hit",
}
_OUTCOMES = {"ok", "empty", "rejected", "disabled", "error"}


def _setting(name: str, default: str) -> str:
    return os.environ.get(f"HILO_{name}", os.environ.get(f"DEER_FLOW_{name}", default))


def _identifier(value: Any) -> str | None:
    # Correlation identifiers only, never arbitrary runtime objects or content.
    if isinstance(value, UUID):
        return str(value)
    return value if isinstance(value, str) and re.fullmatch(r"[\w:.-]{1,128}", value, re.ASCII) else None


class RetrievalSpan:
    def __init__(self, operation: str, *, runtime: Any = None):
        self.operation = operation
        self.parent = _CURRENT.get()
        self.enabled = self.parent.enabled if self.parent else _setting("RETRIEVAL_TRACE_ENABLED", "true").lower() not in {"false", "0", "off"}
        self.span_id = uuid4().hex
        self.attributes: dict[str, int | float | bool] = {}
        self.outcome = "ok"
        self.error_type: str | None = None
        self.child_ms = 0.0
        self.correlation: dict[str, str] = {}
        if self.parent:
            self.trace_id = self.parent.trace_id
            self.root = self.parent.root
        else:
            context = getattr(runtime, "context", None)
            context = context if isinstance(context, dict) else {}
            config = getattr(runtime, "config", None)
            config = config if isinstance(config, dict) else {}
            metadata = config.get("metadata") or {}
            metadata = metadata if isinstance(metadata, dict) else {}
            configurable = config.get("configurable") or {}
            configurable = configurable if isinstance(configurable, dict) else {}
            self.trace_id = (
                _identifier(context.get("trace_id"))
                or _identifier(metadata.get("trace_id"))
                or _identifier(context.get("run_id"))
                or _identifier(metadata.get("run_id"))
                or _identifier(config.get("run_id"))
                or _identifier(configurable.get("run_id"))
                or uuid4().hex
            )
            self.root = self
            for key in ("thread_id", "subtask_id"):
                if value := _identifier(context.get(key)) or _identifier(metadata.get(key)) or _identifier(configurable.get(key)):
                    self.correlation[key] = value

    def set(self, **attributes: int | float | bool) -> None:
        for key, value in attributes.items():
            if key in _COUNTERS and isinstance(value, (int, float)) and math.isfinite(value):
                self.attributes[key] = value

    def finish(self, outcome: str, *, error: BaseException | None = None) -> None:
        if outcome in _OUTCOMES:
            self.outcome = outcome
        if error is not None:
            self.error_type = type(error).__name__

    def __enter__(self) -> RetrievalSpan:
        self.started = perf_counter()
        self.timestamp = time()
        self.token = _CURRENT.set(self)
        return self

    def __exit__(self, exc_type: Any, exc: BaseException | None, tb: Any) -> None:
        elapsed_ms = (perf_counter() - self.started) * 1000
        _CURRENT.reset(self.token)
        if self.parent:
            self.parent.child_ms += elapsed_ms
        if exc is not None:
            self.finish("error", error=exc)
        if not self.enabled:
            return
        try:
            slow_ms = float(_setting("RETRIEVAL_SLOW_MS", "1000"))
            if not math.isfinite(slow_ms) or slow_ms < 0:
                slow_ms = 1000
        except ValueError:
            slow_ms = 1000
        record = {
            "event": "retrieval_span",
            "version": 1,
            "timestamp": round(self.timestamp, 6),
            "trace_id": self.trace_id,
            "span_id": self.span_id,
            "parent_span_id": self.parent.span_id if self.parent else None,
            "root_span_id": self.root.span_id,
            "root_operation": self.root.operation,
            "operation": self.operation,
            "outcome": self.outcome,
            "elapsed_ms": round(elapsed_ms, 3),
            "self_ms": round(max(0, elapsed_ms - self.child_ms), 3),
            "start_offset_ms": round((self.started - self.root.started) * 1000, 3),
            "slow": elapsed_ms >= slow_ms,
            **self.root.correlation,
            **self.attributes,
        }
        if self.error_type:
            record["error_type"] = self.error_type
        # Observability must not replace a retrieval result/exception if a sink fails.
        try:
            level = logging.WARNING if record["slow"] and self.parent is None else logging.INFO
            logger.log(level, "%s%s", LOG_MARKER, json.dumps(record, ensure_ascii=True))
        except Exception:
            pass


def retrieval_span(operation: str, *, runtime: Any = None) -> RetrievalSpan:
    return RetrievalSpan(operation, runtime=runtime)


def retrieval_attributes(**attributes: int | float | bool) -> None:
    if span := _CURRENT.get():
        span.set(**attributes)


def retrieval_outcome(outcome: str, *, error: BaseException | None = None) -> None:
    if span := _CURRENT.get():
        span.finish(outcome, error=error)


def retrieval_results(count: int) -> None:
    if span := _CURRENT.get():
        span.set(result_count=count)
        if count == 0 and span.outcome == "ok":
            span.finish("empty")


def observe(operation: str, *, count_result: bool = False, tool: bool = False) -> Callable[[Callable[_P, _R]], Callable[_P, _R]]:
    """Preserve the wrapped callable's signature and LangChain tool schema."""

    def decorate(function: Callable[_P, _R]) -> Callable[_P, _R]:
        @wraps(function)
        def wrapped(*args: _P.args, **kwargs: _P.kwargs) -> _R:
            runtime = kwargs.get("runtime", args[0] if args else None) if tool else None
            with retrieval_span(operation, runtime=runtime) as span:
                result = function(*args, **kwargs)
                if count_result:
                    retrieval_results(len(result))
                    if not result and span.parent and span.outcome in {"error", "disabled"}:
                        span.parent.finish(span.outcome)
                return result

        return wrapped

    return decorate
