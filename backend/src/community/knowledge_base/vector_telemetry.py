"""Time embedding calls without changing provider configuration or retries."""

from langchain_core.embeddings import Embeddings

from src.community.knowledge_base.telemetry import retrieval_attributes, retrieval_span


class TimedEmbeddings(Embeddings):
    def __init__(self, delegate: Embeddings):
        self.delegate = delegate

    def embed_query(self, text: str) -> list[float]:
        with retrieval_span("embedding.query"):
            return self.delegate.embed_query(text)

    def embed_documents(self, texts: list[str]) -> list[list[float]]:
        with retrieval_span("embedding.documents"):
            retrieval_attributes(document_count=len(texts))
            return self.delegate.embed_documents(texts)
