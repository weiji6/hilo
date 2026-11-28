"""Retrieval timing, concurrency, safe payloads, and log report regressions."""

import json
import logging
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from types import SimpleNamespace
from uuid import UUID

import pytest

from src.community.knowledge_base import telemetry, telemetry_report, tools
from src.community.knowledge_base.source_evidence import search_body_pages
from src.community.knowledge_base.vector_telemetry import TimedEmbeddings


@pytest.fixture(autouse=True)
def enable_telemetry(monkeypatch, caplog):
    monkeypatch.setenv("HILO_RETRIEVAL_TRACE_ENABLED", "true")
    monkeypatch.setenv("HILO_RETRIEVAL_SLOW_MS", "1000")
    caplog.set_level(logging.INFO, logger="hilo.retrieval")


def events(caplog):
    return list(telemetry_report.read_events(record.getMessage() for record in caplog.records))


def test_nested_spans_measure_inclusive_and_self_time(monkeypatch, caplog):
    ticks = iter([0, 0.1, 0.35, 0.5])
    monkeypatch.setattr(telemetry, "perf_counter", lambda: next(ticks))
    with telemetry.retrieval_span("root", runtime=SimpleNamespace(context={"trace_id": "trace-1", "thread_id": "thread-1"})):
        with telemetry.retrieval_span("child"):
            telemetry.retrieval_attributes(result_count=2, query="secret query", path="/private/document")
    child, root = events(caplog)
    assert root["elapsed_ms"] == 500 and root["self_ms"] == 250
    assert child["elapsed_ms"] == 250 and child["start_offset_ms"] == 100
    assert child["parent_span_id"] == root["span_id"] == child["root_span_id"]
    assert child["trace_id"] == root["trace_id"] == "trace-1"
    assert root["thread_id"] == "thread-1" and child["result_count"] == 2
    assert "secret query" not in caplog.text and "/private/document" not in caplog.text


def test_exception_preserved_and_context_reset(caplog):
    error = RuntimeError("secret query and provider credential")
    with pytest.raises(RuntimeError) as caught, telemetry.retrieval_span("failing"):
        raise error
    assert caught.value is error
    with telemetry.retrieval_span("next"):
        pass
    failed, following = events(caplog)
    assert failed["outcome"] == "error" and failed["error_type"] == "RuntimeError"
    assert "provider credential" not in caplog.text
    assert following["parent_span_id"] is None and following["trace_id"] != failed["trace_id"]


def test_parallel_tool_calls_do_not_share_parents(caplog):
    barrier = Barrier(2)

    @telemetry.observe("tool", tool=True)
    def call(runtime):
        barrier.wait(timeout=5)
        with telemetry.retrieval_span("child"):
            return runtime.context["trace_id"]

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert set(pool.map(call, [SimpleNamespace(context={"trace_id": name}) for name in ("a", "b")])) == {"a", "b"}
    recorded = events(caplog)
    roots = {event["trace_id"]: event for event in recorded if event["parent_span_id"] is None}
    assert set(roots) == {"a", "b"}
    for child in (event for event in recorded if event["operation"] == "child"):
        assert child["parent_span_id"] == roots[child["trace_id"]]["span_id"]


def test_legacy_toggle_and_hilo_precedence(monkeypatch, caplog):
    monkeypatch.delenv("HILO_RETRIEVAL_TRACE_ENABLED")
    monkeypatch.setenv("DEER_FLOW_RETRIEVAL_TRACE_ENABLED", "false")
    with telemetry.retrieval_span("off"):
        pass
    assert events(caplog) == []
    monkeypatch.setenv("HILO_RETRIEVAL_TRACE_ENABLED", "true")
    with telemetry.retrieval_span("on"):
        pass
    assert len(events(caplog)) == 1


@pytest.mark.parametrize("threshold", ["not-a-number", "nan", "-1", "inf"])
def test_bad_threshold_falls_back(monkeypatch, caplog, threshold):
    monkeypatch.setenv("HILO_RETRIEVAL_SLOW_MS", threshold)
    with telemetry.retrieval_span("root"):
        pass
    assert events(caplog)[0]["slow"] is False


def test_slow_root_is_warning(monkeypatch, caplog):
    monkeypatch.setenv("HILO_RETRIEVAL_SLOW_MS", "0")
    with telemetry.retrieval_span("slow"):
        pass
    assert events(caplog)[0]["slow"] is True
    assert caplog.records[-1].levelno == logging.WARNING


def test_logging_sink_failure_does_not_break_retrieval(monkeypatch):
    def broken_sink(*args, **kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(telemetry.logger, "log", broken_sink)

    @telemetry.observe("tool")
    def retrieve():
        return ["evidence"]

    assert retrieve() == ["evidence"]
    with pytest.raises(ValueError, match="original"), telemetry.retrieval_span("tool"):
        raise ValueError("original")


def test_runtime_metadata_run_id_and_configurable_thread(caplog):
    runtime = SimpleNamespace(context={}, config={"metadata": {"run_id": "run-1"}, "configurable": {"thread_id": "thread-1"}})
    with telemetry.retrieval_span("root", runtime=runtime):
        pass
    assert events(caplog)[0]["trace_id"] == "run-1"
    assert events(caplog)[0]["thread_id"] == "thread-1"
    run_id = UUID("d18b039b-c2fb-4afc-b7b2-d22a2546b885")
    with telemetry.retrieval_span("root", runtime=SimpleNamespace(config={"run_id": run_id})):
        pass
    assert events(caplog)[-1]["trace_id"] == str(run_id)


def test_body_search_counters_and_empty_results(caplog):
    payload = {"pages": [{"pdf_page_no": 1, "text": "目录\n第一章……1"}, {"pdf_page_no": 2, "text": "Worker retry attempts are bounded. " * 8}]}
    found, missing = search_body_pages(payload, ["retry", "unmatched"])
    assert len(found) == 1 and missing == ["unmatched"]
    recorded = events(caplog)
    root = recorded[-1]
    assert root["operation"] == "document.search_body"
    assert root["page_count"] == 2 and root["body_page_count"] == 1
    assert root["query_count"] == 2 and root["missing_query_count"] == 1 and root["result_count"] == 1
    assert {event["operation"] for event in recorded} == {"document.classify_pages", "document.rank_pages", "document.search_body"}
    search_body_pages(payload, ["unmatched"])
    assert events(caplog)[-1]["outcome"] == "empty"


def test_tool_schema_and_caught_locate_error(monkeypatch, caplog):
    assert "runtime" not in tools.knowledge_locate_tool.args
    assert tools.knowledge_locate_tool.args_schema.model_fields["doc_id"].is_required()
    monkeypatch.setattr("src.utils.subtask_logging.log_subtask_event", lambda *a, **kw: None)
    monkeypatch.setattr(tools, "_visible_catalog_entries", lambda **kw: [])
    monkeypatch.setattr(tools, "_resolve_requested_doc_ids", lambda ids, **kw: (ids, [], {}))

    def fail(*args, **kwargs):
        raise OSError("private document path")

    monkeypatch.setattr(tools, "locate_document", fail)
    output = tools.knowledge_locate_tool.func(SimpleNamespace(context={}, state={}), doc_id="doc")
    assert output.startswith("Error locating document:")
    root = events(caplog)[-1]
    assert root["operation"] == "knowledge_locate" and root["outcome"] == "error" and root["error_type"] == "OSError"
    assert "private document path" not in caplog.text


def test_task_memory_disabled_is_not_reported_as_empty(monkeypatch, caplog):
    monkeypatch.setenv("TASK_MEMORY_ENABLED", "false")
    tools.knowledge_search_tool.func(runtime=SimpleNamespace(context={}, state={}), query="retry")
    root = events(caplog)[-1]
    assert root["operation"] == "knowledge_search" and root["outcome"] == "disabled"
    row = next(row for row in telemetry_report.summarize(events(caplog)) if row["is_root"])
    assert row["disabled"] == 1 and row["empty_pct"] is None


def test_embedding_wrapper_preserves_provider_vectors_and_errors(caplog):
    class Provider:
        def embed_query(self, text):
            if text == "fail":
                raise RuntimeError("provider secret")
            return [1.0, 2.0]

        def embed_documents(self, texts):
            return [[3.0] for _ in texts]

    embeddings = TimedEmbeddings(Provider())
    with telemetry.retrieval_span("vector.search"):
        assert embeddings.embed_query("sensitive question") == [1.0, 2.0]
        assert embeddings.embed_documents(["sensitive document"]) == [[3.0]]
        with pytest.raises(RuntimeError):
            embeddings.embed_query("fail")
    assert "sensitive" not in caplog.text and "provider secret" not in caplog.text
    assert events(caplog)[2]["error_type"] == "RuntimeError"


def test_report_percentiles_and_root_stage_separation(caplog):
    with telemetry.retrieval_span("root"):
        with telemetry.retrieval_span("child"):
            pass
    child, root = events(caplog)
    roots = [{**root, "elapsed_ms": value, "result_count": 0 if value == 10 else 1, "outcome": "empty" if value == 10 else "ok"} for value in (10, 20, 30, 40, 100)]
    rows = telemetry_report.summarize([child, *roots, {**root, "outcome": "error"}, {**root, "outcome": "rejected"}])
    root_row = next(row for row in rows if row["is_root"])
    assert root_row["count"] == 7 and root_row["empty_pct"] == 20
    assert root_row["error_pct"] == 14.29 and root_row["rejected"] == 1
    success_row = telemetry_report.summarize(roots)[0]
    assert success_row["p50_ms"] == 30 and success_row["p95_ms"] == 100
    assert len(rows) == 2


def test_report_skips_truncated_and_invalid_records(caplog):
    with telemetry.retrieval_span("root"):
        pass
    valid = caplog.records[-1].getMessage()
    invalid = ["ordinary log", "HILO_RETRIEVAL {", "HILO_RETRIEVAL []", 'HILO_RETRIEVAL {"event":"retrieval_span","version":1,"elapsed_ms":2}']
    assert len(list(telemetry_report.read_events([*invalid, "gateway | " + valid]))) == 1


def test_report_cli_file_and_trace_filter(tmp_path, monkeypatch, caplog, capsys):
    with telemetry.retrieval_span("root", runtime=SimpleNamespace(context={"trace_id": "trace-1", "thread_id": "thread-1"})):
        pass
    path = tmp_path / "retrieval.log"
    path.write_text(caplog.records[-1].getMessage() + "\n", encoding="utf-8")
    monkeypatch.setattr("sys.argv", ["report", str(path), "--json"])
    telemetry_report.main()
    assert json.loads(capsys.readouterr().out)[0]["count"] == 1
    monkeypatch.setattr("sys.argv", ["report", str(path), "--trace-id", "trace-1", "--json"])
    telemetry_report.main()
    assert json.loads(capsys.readouterr().out)[0]["trace_id"] == "trace-1"
    monkeypatch.setattr("sys.argv", ["report", str(path), "--thread-id", "thread-1", "--json"])
    telemetry_report.main()
    assert json.loads(capsys.readouterr().out)[0]["thread_id"] == "thread-1"
    monkeypatch.setattr("sys.argv", ["report", str(path)])
    telemetry_report.main()
    assert "root / ROOT" in capsys.readouterr().out
    monkeypatch.setattr("sys.argv", ["report", str(path), "--trace-id", "trace-1"])
    telemetry_report.main()
    assert "parent=-" in capsys.readouterr().out


def test_catalog_cache_reports_cold_then_warm(tmp_path, monkeypatch, caplog):
    from src.community.knowledge_base import book_catalog_index as index
    from src.community.knowledge_base.catalog import BookCatalogEntry

    monkeypatch.setattr(index, "_db_path", lambda: tmp_path / "catalog.db")
    entry = BookCatalogEntry(doc_id="synthetic", title="Worker", filename="worker.txt", scope="global", source_path="worker.txt", source_url="/worker.txt", original_url=None, preview="retry", search_text="retry", search_tokens=["retry"])
    index.save_catalog_to_db(None, None, 0, [entry])
    index.load_global_entries_from_db()
    index.load_global_entries_from_db()
    cold, warm = [event for event in events(caplog) if event["operation"] == "catalog.global_cache"]
    assert cold["cache_hit"] is False and warm["cache_hit"] is True
    row = telemetry_report.summarize([cold, warm])[0]
    assert row["cache_hit_pct"] == 50


def test_embedded_qdrant_search_traces_provider_validation_and_query(monkeypatch, caplog):
    from langchain_core.embeddings import Embeddings
    from qdrant_client import QdrantClient, models

    from src.community.knowledge_base import retriever as module

    class Provider(Embeddings):
        def embed_documents(self, texts):
            return [[1.0, 0.0] for _ in texts]

        def embed_query(self, text):
            return [1.0, 0.0]

    config = SimpleNamespace(qdrant=SimpleNamespace(mode="local", collection_name="test"), retrieval=SimpleNamespace(top_k=1, score_threshold=0))
    monkeypatch.setattr(module, "get_knowledge_base_config", lambda: config)
    client = QdrantClient(":memory:")
    try:
        client.create_collection("test", vectors_config=models.VectorParams(size=2, distance=models.Distance.COSINE))
        client.upsert("test", points=[models.PointStruct(id=1, vector=[1.0, 0.0], payload={"page_content": "Worker retry attempts are bounded. " * 8, "metadata": {"doc_id": "synthetic", "source": "worker.txt"}})])
        retriever = module.KnowledgeBaseRetriever()
        retriever.client, retriever.embeddings = client, Provider()
        assert len(retriever.search_qdrant("retry", doc_ids=["synthetic"])) == 1
    finally:
        client.close()
    recorded = events(caplog)
    by_name = {event["operation"]: event for event in recorded}
    assert by_name["embedding.documents"]["parent_span_id"] == by_name["vector.initialize"]["span_id"]
    assert by_name["embedding.query"]["parent_span_id"] == by_name["vector.similarity_search"]["span_id"]
    assert recorded[-1]["root_operation"] == "retriever.qdrant" and recorded[-1]["result_count"] == 1
