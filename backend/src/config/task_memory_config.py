"""Optional retrieval of prior completed research tasks."""

import os

from pydantic import BaseModel, Field


class TaskMemoryConfig(BaseModel):
    enabled: bool = True
    retrieval_enabled: bool = True
    timeout_seconds: float = Field(default=3.0, gt=0, le=60)
    first_turn_timeout_seconds: float = Field(default=0.45, gt=0, le=60)


_config = TaskMemoryConfig()


def get_task_memory_config() -> TaskMemoryConfig:
    return _config


def set_task_memory_config(config: TaskMemoryConfig | None = None) -> None:
    global _config
    _config = config or TaskMemoryConfig()


def task_memory_enabled() -> bool:
    return _config.enabled and os.getenv("TASK_MEMORY_ENABLED", "true").strip().lower() not in {"0", "false", "no", "off"}
