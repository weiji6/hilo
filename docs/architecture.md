# Hilo architecture

## Framework boundary

Hilo is an LLM framework for Agentic Search derived from DeerFlow. It currently
runs a LangGraph agent service and a separate FastAPI gateway behind a Next.js
workspace, distributed as a full-stack source project. It does not provide an
independent, stable pip SDK.

The inherited runtime supplies agent execution, model integration, Skills, MCP,
sandbox abstractions, and memory infrastructure. Hilo's knowledge layer supplies
catalog routing, structured source location, body-page evidence, numbered citations,
and research orchestration around that evidence.

## Domain adaptations

`src/config/domain_config.py` validates a YAML domain profile when AppConfig loads.
A relative `domain.profile` path is resolved from the application YAML directory.
The profile is published to retrieval only after application model validation.
A default profile contains no fiscal-history assumptions. Resetting AppConfig
also resets the domain profile.

`query_expansion.py` shares alias and rewrite behavior between vector-retrieval
query variants and tool retry guidance. Original queries are preserved; expansion
is bounded and does not change the caller's authorized document identifiers.
Longer aliases win at overlapping positions. Rewrite replacements are literal,
not regular-expression backreferences.

The lead prompt and child-agent prompt both receive the administrator's domain
instructions. Universal source and citation constraints remain in core prompts.
Profiles are process-wide; changing profiles requires reloading configuration or
restarting backend processes. Request-level domain selection is future work.

## Source retrieval

1. `book_search` finds candidate documents in visible user, thread, or global scopes.
2. `knowledge_locate` resolves an exact document identifier and returns navigation,
   an explicit page range, or body-page search results for topic queries.
3. `source_evidence.py` excludes blank/navigation pages from body evidence and
   allocates complete pages across requested facets.
4. Citation records retain source identity and page/paragraph location.
5. The answer uses numbered registry entries. Missing evidence is surfaced.

`knowledge_search` is retained for prior-task results, not raw-document retrieval.
The quick-start configuration disables prior-task memory so first-time retrieval
does not depend on a populated memory collection.

UTF-8 Markdown/TXT uploads use the local text parser in all three knowledge scopes;
they do not require MinerU. Raw text files in the global docs root can also be
indexed and located without ingestion sidecars. Index rebuilds honor existing
ingestion records and exclude duplicate raw sources and records without an
indexable target. Structured payload JSON is not an ingestion record.
Thread and user locators read their scoped structured files rather than probing
the global SQLite corpus with a potentially colliding document identifier.

## Execution paths

Ordinary knowledge questions use direct bounded retrieval and non-thinking model
calls, preserving the configured generation allowance. Explicit deep-research
requests may route sources once, dispatch scoped research lanes, and synthesize
structured child results. The bounds limit orchestration work rather than truncate
answers. Child agents receive the same domain instructions.

The workspace starts new chats in ordinary QA. In deep research, explicitly
activated todo batches require at least two distinct evidence directions. Hilo
deduplicates by task description and assigned source IDs and dispatches at most
four lanes per turn, two at a time in the workspace. The lead can read pages
directly for a remaining gap. A grounded answer must resolve every inline citation
against available evidence. When bounded retrieval returns typed pages, only
citations for body pages returned in the current turn qualify.

Optional prior-task recall uses two worker slots and waits at most 450 ms on a
first turn and 3 s on later calls by default. Only a result received in time can
update the live citation registry. `task_memory.enabled` controls recall and
writes, while `task_memory.retrieval_enabled` controls recall alone. The legacy
`TASK_MEMORY_ENABLED=false` setting still disables both. Local Compose disables
prior-task memory.

## Workspace browsing and answer export

The workspace uses logical knowledge folders to browse original catalog metadata
and summaries. The global listing API accepts `include_descendants=true`; the
default still lists only direct children. Global PDF outlines read bookmarks or
printed contents. The reader links to a physical page only when a bookmark or a
unique PDF page label supplies a mapping.

The Word route checks thread ownership and renders the selected completed answer
and citation registry from the same saved thread snapshot. Markdown headings,
lists and tables become native Word elements. The exporter uses citation registry
links and keeps external links in the document without fetching their targets.

Follow-up suggestions default to `deferred`. Once streaming finishes, the workspace
uses the authenticated Next.js proxy to request suggestions from the internal
gateway endpoint. It returns local suggestions for ordinary questions. For
follow-ups requiring a model, it limits concurrent generation and uses a
separate non-thinking request with a deadline. `inline` keeps suggestions in the answer and
`disabled` turns them off.

## Retrieval observability

`src/community/knowledge_base/telemetry.py` emits structured `HILO_RETRIEVAL`
events through the `hilo.retrieval` logger at INFO level. This is enabled by default
and uses the existing service log handlers, with no external tracing backend,
credentials, additional dependencies, or response/schema changes. Restart/rebuild
the backend services after updating code to start collecting events.

Each completed synchronous span records `trace_id`, `span_id`, `parent_span_id`,
`root_span_id`, operation, start timestamp/offset, `elapsed_ms`, `self_ms`, outcome,
and applicable numeric work counters. `elapsed_ms` includes children; `self_ms`
subtracts direct child durations. Nested durations must not be added to root
latency. Roots represent individual tool/retrieval calls, not whole chat requests;
LLM generation, orchestration gaps, HTTP queuing, and streaming are outside these
timings. This complements the optional LangSmith tracing configuration.

Tool calls inherit a supplied runtime/context trace ID or run ID (including
runtime configuration metadata); otherwise they receive a fresh trace ID.
Available thread/subtask IDs allow correlation with existing service logs. Each
tool call keeps a distinct root span even when several calls share one trace.
ContextVar scopes isolate simultaneous calls; there is no unbounded process-local
metrics registry. Events contain no query text, document identifiers, paths,
source text, user IDs, credentials, vectors, or exception messages. Existing
application logs have their own content policies; this restriction applies to
the new timing events.

Instrumented phases include:

- `book_search`: catalog loading, SQLite-to-file fallback, visibility filtering,
  catalog ranking, candidate counts, and rejected folder arguments.
  `catalog.global_cache` records per-call hits of the existing shared global
  catalog cache; private user/thread entries remain outside that cache.
- `knowledge_locate`: exact-ID resolution, document loading from SQLite/file,
  navigation or explicit-page extraction, body-page classification, topic ranking,
  and citation registration. Body search records total/body pages, topic count,
  missing-topic count, and returned-page count. `document.sqlite_cache_miss`
  appears only when the existing in-process payload cache must perform a load.
- Keyword retrieval: document resolution, global/scoped FTS, lazy index checks
  and rebuild counts, result ranking/deduplication, and returned hits.
- Vector and historical-task retrieval: initialization, embedding calls,
  similarity search, score-threshold fallback, retry attempts, retry waits, and
  citation preparation. Similarity-search elapsed time includes embedding;
  its self time includes provider/vector-store work other than child embedding
  spans and is not a pure Qdrant server latency measurement.
  `embedding.documents` under initialization exposes dimension-validation calls
  made by the vector-store constructor, separately from query embeddings.

`HILO_RETRIEVAL_TRACE_ENABLED=false` disables timing events.
`HILO_RETRIEVAL_SLOW_MS` sets the slow-span threshold (default `1000` ms);
slow roots emit WARNING while other completed spans emit INFO. The corresponding
`DEER_FLOW_RETRIEVAL_TRACE_ENABLED` and `DEER_FLOW_RETRIEVAL_SLOW_MS` aliases remain
supported, with Hilo settings taking precedence. Invalid slow thresholds fall
back to the default. Keep INFO logging enabled to collect complete distributions;
WARNING-only logs would bias the report toward slow calls.

Collect both backend services and analyze the log locally:

```bash
# Run at the repository root. The selected time window defines the sample.
docker compose -p hilo -f docker/compose.hilo.yaml logs --no-color --since 30m \
  gateway langgraph > /tmp/hilo-retrieval.log
cd backend
uv run python -m src.community.knowledge_base.telemetry_report /tmp/hilo-retrieval.log
uv run python -m src.community.knowledge_base.telemetry_report /tmp/hilo-retrieval.log --json
uv run python -m src.community.knowledge_base.telemetry_report /tmp/hilo-retrieval.log \
  --trace-id TRACE_ID
# Follow separate tool traces in one chat when no shared run/trace ID is supplied.
uv run python -m src.community.knowledge_base.telemetry_report /tmp/hilo-retrieval.log \
  --thread-id THREAD_ID
```

The report also accepts stdin or multiple log files. It groups stages by root
operation and reports count, average, nearest-rank P50/P95, maximum latency,
cumulative self time, error/empty percentages, rejected/disabled counts, and slow
counts. Error percentages count `error` outcomes, including caught failures at
instrumented boundaries. Retry-attempt errors can coexist with a successful root.
Empty percentages use only successful calls with measured result counts;
rejected, disabled, and errored calls are excluded from that denominator. A `-`
means there are no eligible result measurements. JSON includes the denominator
as `measured_results`. Root and stage rows are kept separate to avoid counting
child spans as additional tool invocations. `cache%` and `fall%` measure cache hits
and fallback rates among spans that record the corresponding flag, with `-` for
unmeasured phases. JSON also includes average returned results and total lazy
index rebuilds. Exact percentiles are computed
offline, so the report's memory use scales with the selected log sample.

Establish separate cold/warm samples with representative document sizes and
concurrency. Prioritize high cumulative self time and P95: repeated catalog loads
may justify visibility-safe caching; repeated page classification/normalization
may justify a bounded document-version cache or indexed candidate generation;
lazy-index stalls may justify prewarming. Verify result/citation equivalence when
changing retrieval, and use bounded parallelism only after measuring contention.
The server-mode retriever reuses up to 32 validated vector stores per configuration.
`vector.initialize` reports cache hits. Restart the retriever service after changing
a collection schema in place.
These spans locate latency but do not establish recall or answer quality.

## Runtime and deployment

`HILO_CONFIG_PATH`, `HILO_HOME`, and `HILO_EXTENSIONS_CONFIG_PATH` take precedence
when present. Existing `DEER_FLOW_*` aliases remain supported. Internal virtual
paths and persisted legacy data paths are retained for compatibility.

`docker/compose.hilo.yaml` provides a local development stack. Only nginx is
published, on localhost. Qdrant, auth database, runtime data, and LangGraph
checkpoints use named volumes. Public production API authorization is not provided
by this template; review SECURITY.md before exposing services.

Better Auth stores workspace accounts and sessions in the MySQL-compatible
authentication database. The Next.js `/api/secure-langgraph` proxy checks thread
ownership and binds run context to the logged-in user and URL thread; it removes
client-supplied identity fields from `config.configurable`. The
`/api/secure-knowledge` proxy binds personal-knowledge paths to that user's ID.
These checks apply to the workspace proxies; direct backend routes retain the
local-deployment boundary described above.

Both backend services bind the same `extensions_config.json` and share a writable
`custom-skills` volume alongside the read-only public Skills mount. MCP tool loading checks
the shared configuration for changes. Docker's `backend/requirements.txt` is
exported from the frozen `uv.lock`; CI rejects dependency manifest drift.
Docker builds use official package registries by default, with configurable
Python/npm mirrors. The separate smoke Compose overlay uses deterministic HTTP
model fixtures and its own project volumes for complete stack acceptance.
Agent exports load the lead-agent factory lazily so a fresh process can import
the subagent executor without a circular import through the middleware chain.
The factory itself is a concrete module export because LangGraph discovers it
through the module dictionary. The gateway and LangGraph wait for Qdrant readiness.
MariaDB must be healthy before the one-shot auth migration runs, and the frontend
waits for it to finish. The proxy waits for the gateway, LangGraph API, and
frontend session endpoint, then probes the session endpoint through nginx.
`make docker-start` waits for these checks before returning.

Both Python services load `backend/.env`. OpenAI-compatible chat and embeddings
can use independent endpoints, models, and credentials. Embeddings reuse
`OPENAI_API_KEY` when `EMBEDDING_API_KEY` is unset. DeepSeek OCR can reuse the
same credential or use `DEEPSEEK_OCR_API_KEY`; when enabled, it parses PDF,
Word, and PowerPoint documents for thread, personal, and global knowledge uploads.
Hilo stores the returned text as physical pages and removes DeepSeek's layout
markers before indexing. Existing MinerU HTTP and gRPC integrations remain
fallback providers.
The offline OCR command uses its own MinerU gRPC configuration.

## Supporting tools and source distribution

Upstream license and attribution remain in LICENSE and NOTICE. README.md is
Chinese; README.en.md contains English documentation.

Default tools include knowledge retrieval, file/Skills reading, shell, web fetch,
and image search. LocalSandbox selects zsh when available, then bash, then /bin/sh,
so slim Linux images work without installing zsh. This executes in the backend
host/container; it is not an isolation boundary. Research subagents still receive
only scoped retrieval, checkpoint, and result-submission tools. Optional AIO and
Kubernetes sandbox providers require their own deployment and shared paths.

`scripts/ingest_structured_docs_to_db.py` implements the structured corpus → SQLite
paragraph/FTS workflow. `--docs-dir` determines the default adjacent paragraphs.db;
a missing database is rebuilt even if source files retain old .resolved markers.
`prewarm_knowledge_indexes.py`, `reindex_global_knowledge.py`, paragraph-ID
normalization, and `backend/scripts/local_ocr.py` provide optional maintenance/OCR
entrypoints. That standalone OCR command requires an external MinerU gRPC service;
gateway uploads use the configured provider described above. Vector indexing remains
a separate operation from SQLite ingestion. HILO_CONFIG_PATH takes precedence over
the legacy alias in the ingestion and OCR helpers.

The exporter explicitly includes supported scripts and the generic provisioner,
while excluding local configuration, runtime data, editor recovery files, and
private deployment/synchronization scripts. A regression exports the real tree
and checks runtime-source parity and supported entrypoints. See
[CONTRIBUTING.md](../CONTRIBUTING.md) for reproducible tests and validation limits.
