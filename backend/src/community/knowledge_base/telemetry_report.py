"""Summarize retrieval events from service logs using only the standard library."""

from __future__ import annotations

import argparse
import json
import math
import sys
from collections import defaultdict
from collections.abc import Iterable
from contextlib import ExitStack
from typing import Any

from src.community.knowledge_base.telemetry import LOG_MARKER


def read_events(lines: Iterable[str]) -> Iterable[dict[str, Any]]:
    for line in lines:
        _, marker, payload = line.partition(LOG_MARKER)
        if not marker:
            continue
        try:
            event = json.loads(payload)
            if event.get("event") != "retrieval_span" or event.get("version") != 1:
                continue
            elapsed = event.get("elapsed_ms")
            if not isinstance(elapsed, (int, float)) or not math.isfinite(elapsed) or elapsed < 0:
                continue
            if not all(isinstance(event.get(key), str) for key in ("trace_id", "span_id", "root_span_id", "root_operation", "operation", "outcome")):
                continue
            if "parent_span_id" not in event or not isinstance(event.get("slow"), bool):
                continue
            if not all(isinstance(event.get(key), (int, float)) and math.isfinite(event[key]) and event[key] >= 0 for key in ("self_ms", "timestamp", "start_offset_ms")):
                continue
            if "result_count" in event and (not isinstance(event["result_count"], int) or event["result_count"] < 0):
                continue
            yield event
        except (ValueError, AttributeError):
            continue


def _percentile(values: list[float], fraction: float) -> float:
    # Nearest-rank percentile: P95 of a small sample keeps its slowest request.
    return sorted(values)[max(0, math.ceil(len(values) * fraction) - 1)]


def summarize(events: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    groups: dict[tuple[str, str, bool], list[dict[str, Any]]] = defaultdict(list)
    for event in events:
        groups[(event["root_operation"], event["operation"], event["parent_span_id"] is None)].append(event)
    rows = []
    for (root, operation, is_root), group in sorted(groups.items()):
        durations = [event["elapsed_ms"] for event in group]
        measured = [event for event in group if event.get("outcome") in {"ok", "empty"} and "result_count" in event]
        cache = [event["cache_hit"] for event in group if "cache_hit" in event]
        fallback = [event["fallback"] for event in group if "fallback" in event]
        rows.append(
            {
                "root_operation": root,
                "operation": operation,
                "is_root": is_root,
                "count": len(group),
                "avg_ms": round(sum(durations) / len(group), 3),
                "p50_ms": _percentile(durations, 0.50),
                "p95_ms": _percentile(durations, 0.95),
                "max_ms": max(durations),
                "total_ms": round(sum(durations), 3),
                "self_total_ms": round(sum(event["self_ms"] for event in group), 3),
                "error_pct": round(100 * sum(event["outcome"] == "error" for event in group) / len(group), 2),
                "empty_pct": round(100 * sum(event["result_count"] == 0 for event in measured) / len(measured), 2) if measured else None,
                "measured_results": len(measured),
                "avg_results": round(sum(event["result_count"] for event in measured) / len(measured), 3) if measured else None,
                "cache_hit_pct": round(100 * sum(cache) / len(cache), 2) if cache else None,
                "fallback_pct": round(100 * sum(fallback) / len(fallback), 2) if fallback else None,
                "indexed_count": sum(event.get("indexed_count", 0) for event in group),
                "rejected": sum(event["outcome"] == "rejected" for event in group),
                "disabled": sum(event["outcome"] == "disabled" for event in group),
                "slow": sum(event["slow"] for event in group),
            }
        )
    return rows


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("logs", nargs="*", help="Log files; reads stdin when omitted")
    parser.add_argument("--trace-id", help="Print one trace's spans in start order")
    parser.add_argument("--thread-id", help="Print spans from one chat, including separate tool traces")
    parser.add_argument("--json", action="store_true", help="Output machine-readable JSON")
    args = parser.parse_args()
    with ExitStack() as stack:
        streams = [stack.enter_context(open(path, encoding="utf-8")) for path in args.logs] if args.logs else [sys.stdin]
        events = [event for stream in streams for event in read_events(stream)]
    if args.trace_id or args.thread_id:
        events = [event for event in events if (not args.trace_id or event["trace_id"] == args.trace_id) and (not args.thread_id or event.get("thread_id") == args.thread_id)]
        events.sort(key=lambda event: (event["timestamp"], event["start_offset_ms"]))
        if args.json:
            print(json.dumps(events, indent=2))
        else:
            for event in events:
                print(
                    f"{event['root_span_id'][:8]} +{event['start_offset_ms']:9.3f}ms "
                    f"{event['elapsed_ms']:9.3f}ms self={event['self_ms']:9.3f}ms "
                    f"{event['outcome']:8s} {event['operation']} "
                    f"results={event.get('result_count', '-')} "
                    f"span={event['span_id']} parent={event['parent_span_id'] or '-'}"
                )
        return
    rows = summarize(events)
    if args.json:
        print(json.dumps(rows, indent=2))
        return
    print("All times in ms. ROOT rows count calls; stages are nested and must not be added to ROOT latency.")
    print(f"{'root / operation':68} {'n':>6} {'avg':>9} {'p50':>9} {'p95':>9} {'max':>9} {'self_sum':>11} {'err%':>6} {'empty%':>7} {'cache%':>7} {'fall%':>7} {'reject':>6} {'off':>5} {'slow':>5}")
    for row in rows:
        label = f"{row['root_operation']} / {'ROOT' if row['is_root'] else row['operation']}"
        empty = "-" if row["empty_pct"] is None else f"{row['empty_pct']:.1f}"
        cache = "-" if row["cache_hit_pct"] is None else f"{row['cache_hit_pct']:.1f}"
        fallback = "-" if row["fallback_pct"] is None else f"{row['fallback_pct']:.1f}"
        print(
            f"{label:68} {row['count']:6d} {row['avg_ms']:9.2f} {row['p50_ms']:9.2f} "
            f"{row['p95_ms']:9.2f} {row['max_ms']:9.2f} {row['self_total_ms']:11.2f} "
            f"{row['error_pct']:6.1f} {empty:>7} {cache:>7} {fallback:>7} {row['rejected']:6d} {row['disabled']:5d} {row['slow']:5d}"
        )
    if not rows:
        print("No retrieval spans found. Check that INFO logs and retrieval tracing are enabled.")


if __name__ == "__main__":
    main()
