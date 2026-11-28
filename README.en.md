# Hilo

**Connect your documents. Follow the evidence.**

Hilo is an extensible **LLM framework for Agentic Search**. It combines Agentic RAG,
evidence retrieval, traceable citations, and multi-agent orchestration to select
sources, answer questions, and coordinate deeper research when explicitly requested.

[简体中文（默认）](README.md) · **English** · [Architecture](docs/architecture.md) ·
[Domain profiles](docs/domain-profiles.md) · [Contributing](CONTRIBUTING.md)

> Early-stage framework. Hilo builds on [DeerFlow](https://github.com/bytedance/deer-flow)
> and retains its upstream MIT license and attribution. It is a full-stack source
> project; a standalone stable Python SDK is not yet provided.

## What Hilo provides

- **Document-grounded answers:** catalog routing, full-document body-page search,
  page/paragraph location, and numbered source citations.
- **Two research paths:** bounded direct retrieval for ordinary questions; lead-agent
  routing and delegated evidence gathering for explicit deep-research requests.
- **Domain profiles:** YAML instructions, aliases, query facets, and rewrite rules,
  shared by retrieval, the lead agent, and research subagents.
- **Knowledge workspace:** document upload, personal knowledge spaces, annotations,
  and a streaming chat interface.
- **Extensibility:** configure model providers, add Skills, and integrate MCP tools
  using the inherited agent runtime.
- **Evidence controls:** exclude navigation pages as body evidence, preserve source
  scope, track citations, and expose gaps rather than fabricate missing information.

Hilo's reusable layer is separate from the subject matter. The technical-documentation
example includes synthetic source documents; the fiscal-history profile demonstrates
how domain rules can be expressed as configuration, without shipping books.

The workspace supports folder and descendant browsing, document summaries, and PDF
outlines with verified page links. Signed-in users can export completed answers to
Word with editable tables and source links. Follow-up questions are requested
after streaming by default and can be configured with `suggestions.mode`.

## Quick start

Requires **Docker with Compose**, Git, and Python 3.12+ for the setup helper.
Model and embedding calls require your own compatible provider credentials.

```bash
git clone https://github.com/weiji6/hilo.git
cd hilo
make config
```

Configure external services in `backend/.env`. See [backend/.env.example](backend/.env.example).

| Service | Settings |
| --- | --- |
| OpenAI-compatible chat | `OPENAI_API_KEY`, `OPENAI_MODEL`, `OPENAI_BASE_URL` |
| OpenAI-compatible embeddings | `EMBEDDING_MODEL`, `EMBEDDING_BASE_URL`, and `EMBEDDING_API_KEY` for a separate credential. An unset or empty key uses `OPENAI_API_KEY`. |
| Optional [DeepSeek OCR](https://api-docs.deepseek.com/zh-cn/guides/ocr/) | Set `DEEPSEEK_OCR_ENABLED=true`. It reuses `OPENAI_API_KEY` by default or accepts a separate `DEEPSEEK_OCR_API_KEY`. It handles PDF, Word, and PowerPoint documents in thread uploads, personal knowledge, and global knowledge. |
| Compatible MinerU OCR | Existing HTTP and gRPC settings remain supported. DeepSeek takes precedence when enabled. |

For an existing `config.yaml`, copy the `knowledge_base.embedding.api_key` and
`knowledge_base.deepseek_ocr` settings from `config.example.yaml`. Run `make docker-start`
to apply the environment changes.

```bash
make docker-start
make index-knowledge
```

Open **http://localhost:2026**, create a local account, and ask about the example
worker's retry policy. Initial image builds and dependency downloads can take time.
The stack includes the frontend, API gateway, LangGraph development runtime,
MariaDB for login, Qdrant, and nginx. It binds the web entry point to localhost.
`make docker-start` waits for the stack health checks. The auth migration runs automatically.
Use `make docker-status` to inspect the service and migration status and `make docker-logs` to follow logs.

`make config` creates local config files, generates a random authentication secret,
selects the technical-documentation profile, and copies synthetic example documents.
It preserves existing files. If you already have `config.yaml`, select the profile
there manually. The source files in `examples/` remain unchanged.

Stop the stack with `make docker-stop`. Named volumes persist runtime data,
checkpoints, the authentication database, and vectors across ordinary restarts.
This is a local development setup, not a hardened public deployment template.
See [SECURITY.md](SECURITY.md) before hosting it beyond your machine.

## Adapt Hilo to your domain

Start with a YAML profile:

```yaml
# examples/my-domain/domain.yaml
name: my-domain
instructions: |
  State the applicable version and cite the source for each factual claim.
  Distinguish current behavior from proposals and unresolved questions.
query_aliases:
  SSO: [single sign-on]
query_suffixes: [configuration, limitations]
```

Select it in your local `config.yaml`:

```yaml
domain:
  profile: examples/my-domain/domain.yaml
```

Add documents to `knowledge/docs/`, index them, and restart the backend after
changing the profile. Profile paths are relative to the application configuration.
In Docker, mount additional profile directories if they are outside `examples/`.
The default `domain: {name: general}` adds no subject-specific query expansion.

Included examples:

| Example | Demonstrates |
| --- | --- |
| [Technical documentation](examples/technical-docs/) | Version-aware answers, retry rules, unknown metrics, synthetic documents |
| [Fiscal history](examples/fiscal-history/) | Historical-period aliases, fiscal query facets, source-scope guidance |

Profiles are process-wide administrator configuration; they are not selected
independently per conversation. See [domain profiles](docs/domain-profiles.md)
for all fields, scope guarantees, and limitations.

## Architecture

```mermaid
flowchart LR
    User --> UI[Next.js workspace]
    UI --> Gateway[FastAPI gateway]
    UI --> Agent[LangGraph lead agent]
    Profile[Domain profile] --> Agent
    Profile --> Retrieval[Knowledge retrieval]
    Agent --> Retrieval
    Agent --> Research[Research subagents]
    Research --> Retrieval
    Retrieval --> Sources[Documents and body-page evidence]
    Retrieval --> Index[SQLite / Qdrant]
    Sources --> Citations[Source citations]
    Citations --> UI
```

## Document and tool support

The default configuration includes retrieval, `ls`, `read_file`, `bash`, web fetch,
and image search. File reading enables progressive Skills loading. Web/image tools
require external network services. Deep-research agents retain their scoped tool
allowlists. LocalSandbox executes commands on the backend host/container; optional
AIO and [Kubernetes provisioner](docker/provisioner/README.md) deployments require
additional configuration and are not started by the default Compose stack.

From `backend/`, using the backend dependency environment:

```bash
uv run python ../scripts/ingest_structured_docs_to_db.py --docs-dir ../knowledge/docs
uv run python ../scripts/prewarm_knowledge_indexes.py
uv run python scripts/local_ocr.py --input /path/to/pdfs --output /path/to/output \
  --grpc-target 127.0.0.1:50051
```

The ingestion helper populates SQLite paragraphs/FTS from `.structured.json`;
`make index-knowledge` builds Qdrant vectors. OCR requires a separate compatible
MinerU gRPC service and moves processed PDFs into `output/done`. Place OCR results
in the knowledge corpus and ingest/index them separately. See the
[architecture](docs/architecture.md) for maintenance tools and
[CONTRIBUTING.md](CONTRIBUTING.md) for validation scope.
UTF-8 Markdown/TXT uploads are parsed locally without OCR. Raw Markdown/TXT in
`knowledge/docs`, including the quick-start examples, can be indexed with
`make index-knowledge` and located directly for body evidence and citations.
Files with ingestion records follow those records to avoid indexing both the raw
source and its structured output. The Docker gateway and agent services share
extensions configuration and a writable custom Skills volume.

Full-stack tests cover clean Docker builds, authentication, uploads,
indexing, custom Skills and cited answers over HTTP SSE. Chat and embedding
providers are deterministic HTTP fixtures. External services require
deployment-specific validation. See [CONTRIBUTING.md](CONTRIBUTING.md).

The lead agent selects sources. Ordinary questions retrieve evidence directly;
explicit research tasks can delegate bounded work. Child results are synthesized
with their citation registry. Skills, MCP, model configuration, and sandbox
providers remain extension points inherited from DeerFlow.

## Development and validation

Requires Python 3.12+, uv, Node.js 22+, and pnpm 10.26.2.

```bash
make install
make test
cd frontend && pnpm typecheck
```

`make test` runs the complete backend suite: domain isolation, setup and
publication guards, bounded retrieval, source evidence, catalog routing,
citation behavior, optional task-memory handling, and publication completeness.
Runtime tests exercise real gateway routes, local parsers, embedded Qdrant, body
location, and synchronous/asynchronous agent execution with citation state.
External chat and embedding services are replaced by deterministic local fixtures.
This is not live-service end-to-end acceptance; see [CONTRIBUTING.md](CONTRIBUTING.md)
for reproduction commands and validation scope.

Use `python3 scripts/export_open_source.py --check` to inspect publication inputs.
`make export` creates a new source-only snapshot in `release/hilo`, excluding
Git history, local settings, runtime data, private infrastructure, and demo recordings.
The exporter refuses to overwrite an existing destination. It distributes source;
the snapshot contains no Git commit history.

## Retrieval latency and tracing

Backend services emit structured `HILO_RETRIEVAL` events by default. Spans cover
catalog loading/filtering, document loading, body-page classification/ranking,
FTS, vector embeddings/search, retry waits, and citations. Events include
trace/parent-span identifiers, elapsed/self times, work/result counts, and outcomes,
without query text, document content, or credentials.

After rebuilding/restarting the backend and exercising representative queries:

```bash
docker compose -p hilo -f docker/compose.hilo.yaml logs --no-color --since 30m \
  gateway langgraph > /tmp/hilo-retrieval.log
cd backend
uv run python -m src.community.knowledge_base.telemetry_report /tmp/hilo-retrieval.log
uv run python -m src.community.knowledge_base.telemetry_report /tmp/hilo-retrieval.log --trace-id TRACE_ID
```

Reports include counts, average/P50/P95/max latency, cumulative self time,
error/empty percentages, cache-hit/fallback percentages, and slow-call counts;
`--json` exports the results. Use `--thread-id THREAD_ID` to follow separate tool
traces in the same chat.
ROOT rows measure individual retrieval/tool calls, excluding model generation
and orchestration between calls. Nested spans must not be added to ROOT latency.
Keep INFO logs enabled. Set `HILO_RETRIEVAL_SLOW_MS` (default `1000`) to adjust
slow-call logging or `HILO_RETRIEVAL_TRACE_ENABLED=false` to disable events.
Equivalent `DEER_FLOW_*` aliases remain supported. See
[retrieval observability](docs/architecture.md#retrieval-observability) for metric
definitions, trace correlation, and measurement-led optimization suggestions.

## Current scope

Hilo provides document search, question answering, and research workflows as a
full-stack Agentic Search source project. Domain profiles are process-wide.
A stable standalone SDK, per-request domain switching, and formal retrieval-quality
benchmarks are not provided. Workspace login and authenticated proxies are implemented;
direct backend APIs still need a production authorization boundary supplied by the deployment.
Citation checks verify source registration and page type; they do not prove every
claim is semantically entailed by the cited passage. Model behavior still needs
application-specific evaluation.

## Attribution and license

Hilo is derived from **DeerFlow** by ByteDance and its contributors. Its inherited
agent runtime includes orchestration, Skills, MCP integration, memory, and sandbox
infrastructure. Hilo focuses on configurable knowledge retrieval and evidence-based
research workflows. See [NOTICE](NOTICE) and [LICENSE](LICENSE) for attribution
and the MIT license. Third-party dependencies and bundled skills retain their
respective licenses.
