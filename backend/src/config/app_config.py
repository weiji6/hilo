import logging
import os
import re
from pathlib import Path
from typing import Any, Self

import yaml
from dotenv import load_dotenv
from pydantic import BaseModel, ConfigDict, Field

from src.config.domain_config import DomainProfile, set_domain_profile
from src.config.extensions_config import ExtensionsConfig
from src.config.knowledge_base_config import KnowledgeBaseConfig, load_knowledge_base_config_from_dict
from src.config.memory_config import load_memory_config_from_dict
from src.config.model_config import ModelConfig
from src.config.sandbox_config import SandboxConfig
from src.config.skills_config import SkillsConfig
from src.config.subagents_config import load_subagents_config_from_dict
from src.config.suggestions_config import SuggestionsConfig, set_suggestions_config
from src.config.summarization_config import load_summarization_config_from_dict
from src.config.task_memory_config import TaskMemoryConfig, set_task_memory_config
from src.config.title_config import load_title_config_from_dict
from src.config.tool_config import ToolConfig, ToolGroupConfig

logger = logging.getLogger(__name__)

# Load backend env file from `backend/.env`.
_cwd = Path(os.getcwd())
if _cwd.name == "backend":
    if (_cwd / ".env").exists():
        load_dotenv(_cwd / ".env")
load_dotenv()

_ENV_WITH_DEFAULT_PATTERN = re.compile(r"^\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-(.*))?\}$")


class AppConfig(BaseModel):
    """Config for the DeerFlow application"""

    models: list[ModelConfig] = Field(default_factory=list, description="Available models")
    sandbox: SandboxConfig = Field(description="Sandbox configuration")
    tools: list[ToolConfig] = Field(default_factory=list, description="Available tools")
    tool_groups: list[ToolGroupConfig] = Field(default_factory=list, description="Available tool groups")
    skills: SkillsConfig = Field(default_factory=SkillsConfig, description="Skills configuration")
    knowledge_base: KnowledgeBaseConfig = Field(default_factory=KnowledgeBaseConfig, description="Knowledge base configuration")
    domain: DomainProfile = Field(default_factory=DomainProfile, description="Domain instructions and retrieval adaptation")
    suggestions: SuggestionsConfig = Field(default_factory=SuggestionsConfig)
    task_memory: TaskMemoryConfig = Field(default_factory=TaskMemoryConfig)
    extensions: ExtensionsConfig = Field(default_factory=ExtensionsConfig, description="Extensions configuration (MCP servers and skills state)")
    model_config = ConfigDict(extra="allow", frozen=False)

    @classmethod
    def resolve_config_path(cls, config_path: str | None = None) -> Path:
        """Resolve the config file path.

        Priority:
        1. If provided `config_path` argument, use it.
        2. If provided `DEER_FLOW_CONFIG_PATH` environment variable, use it.
        3. Otherwise, first check the `config.yaml` in the current directory, then fallback to `config.yaml` in the parent directory.
        """
        if config_path:
            path = Path(config_path)
            if not Path.exists(path):
                raise FileNotFoundError(f"Config file specified by param `config_path` not found at {path}")
            return path
        elif os.getenv("HILO_CONFIG_PATH") or os.getenv("DEER_FLOW_CONFIG_PATH"):
            path = Path(os.getenv("HILO_CONFIG_PATH") or os.environ["DEER_FLOW_CONFIG_PATH"])
            if not Path.exists(path):
                raise FileNotFoundError(f"Config file specified by HILO_CONFIG_PATH/DEER_FLOW_CONFIG_PATH not found at {path}")
            return path
        else:
            # Check if the config.yaml is in the current directory
            path = Path(os.getcwd()) / "config.yaml"
            if not path.exists():
                # Check if the config.yaml is in the parent directory of CWD
                path = Path(os.getcwd()).parent / "config.yaml"
                if not path.exists():
                    raise FileNotFoundError("`config.yaml` file not found at the current directory nor its parent directory")
            return path

    @classmethod
    def from_file(cls, config_path: str | None = None) -> Self:
        """Load config from YAML file.

        See `resolve_config_path` for more details.

        Args:
            config_path: Path to the config file.

        Returns:
            AppConfig: The loaded config.
        """
        resolved_path = cls.resolve_config_path(config_path)
        with open(resolved_path) as f:
            config_data = yaml.safe_load(f) or {}

        raw_models = config_data.pop("models", [])
        config_data = cls.resolve_env_variables(config_data)
        config_data["models"] = cls.resolve_model_configs(raw_models)
        config_data["domain"] = DomainProfile.from_config(config_data.get("domain"), config_dir=resolved_path.resolve().parent)

        # Load title config if present
        if "title" in config_data:
            load_title_config_from_dict(config_data["title"])

        # Load summarization config if present
        if "summarization" in config_data:
            load_summarization_config_from_dict(config_data["summarization"])

        # Load memory config if present
        if "memory" in config_data:
            load_memory_config_from_dict(config_data["memory"])

        # Load knowledge base config if present
        if "knowledge_base" in config_data:
            load_knowledge_base_config_from_dict(config_data["knowledge_base"])

        # Load subagents config if present
        if "subagents" in config_data:
            load_subagents_config_from_dict(config_data["subagents"])

        # Load extensions config separately (it's in a different file)
        extensions_config = ExtensionsConfig.from_file()
        config_data["extensions"] = extensions_config.model_dump()

        result = cls.model_validate(config_data)
        set_domain_profile(result.domain)
        set_suggestions_config(result.suggestions)
        set_task_memory_config(result.task_memory)
        return result

    @classmethod
    def resolve_model_configs(cls, models: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Resolve model configs, skipping models with missing environment variables."""
        resolved_models = []
        for index, model in enumerate(models):
            try:
                resolved_models.append(cls.resolve_env_variables(model))
            except ValueError as e:
                if not cls._is_missing_env_error(e):
                    raise
                model_name = model.get("name") or f"model[{index}]"
                logger.warning("Skipping model '%s' because %s", model_name, e)
        return resolved_models

    @staticmethod
    def _is_missing_env_error(error: ValueError) -> bool:
        """Return True when the value error was raised for a missing env var reference."""
        return str(error).startswith("Environment variable ")

    @classmethod
    def resolve_env_variables(cls, config: Any) -> Any:
        """Recursively resolve environment variables in the config.

        Environment variables are resolved using the `os.getenv` function. Example: $OPENAI_API_KEY

        Args:
            config: The config to resolve environment variables in.

        Returns:
            The config with environment variables resolved.
        """
        if isinstance(config, str):
            if match := _ENV_WITH_DEFAULT_PATTERN.fullmatch(config):
                env_name, default_value = match.groups()
                env_value = os.getenv(env_name)
                if env_value is not None:
                    return env_value
                if default_value is not None:
                    if default_value in {"null", "None", "~"}:
                        return None
                    return default_value
                raise ValueError(f"Environment variable {env_name} not found for config value {config}")
            if config.startswith("$"):
                env_value = os.getenv(config[1:])
                if env_value is None:
                    raise ValueError(f"Environment variable {config[1:]} not found for config value {config}")
                return env_value
            return config
        elif isinstance(config, dict):
            return {k: cls.resolve_env_variables(v) for k, v in config.items()}
        elif isinstance(config, list):
            return [cls.resolve_env_variables(item) for item in config]
        return config

    def get_model_config(self, name: str) -> ModelConfig | None:
        """Get the model config by name.

        Args:
            name: The name of the model to get the config for.

        Returns:
            The model config if found, otherwise None.
        """
        return next((model for model in self.models if model.name == name), None)

    def get_tool_config(self, name: str) -> ToolConfig | None:
        """Get the tool config by name.

        Args:
            name: The name of the tool to get the config for.

        Returns:
            The tool config if found, otherwise None.
        """
        return next((tool for tool in self.tools if tool.name == name), None)

    def get_tool_group_config(self, name: str) -> ToolGroupConfig | None:
        """Get the tool group config by name.

        Args:
            name: The name of the tool group to get the config for.

        Returns:
            The tool group config if found, otherwise None.
        """
        return next((group for group in self.tool_groups if group.name == name), None)


_app_config: AppConfig | None = None


def get_app_config() -> AppConfig:
    """Get the DeerFlow config instance.

    Returns a cached singleton instance. Use `reload_app_config()` to reload
    from file, or `reset_app_config()` to clear the cache.
    """
    global _app_config
    if _app_config is None:
        _app_config = AppConfig.from_file()
    return _app_config


def reload_app_config(config_path: str | None = None) -> AppConfig:
    """Reload the config from file and update the cached instance.

    This is useful when the config file has been modified and you want
    to pick up the changes without restarting the application.

    Args:
        config_path: Optional path to config file. If not provided,
                     uses the default resolution strategy.

    Returns:
        The newly loaded AppConfig instance.
    """
    global _app_config
    _app_config = AppConfig.from_file(config_path)
    return _app_config


def reset_app_config() -> None:
    """Reset the cached config instance.

    This clears the singleton cache, causing the next call to
    `get_app_config()` to reload from file. Useful for testing
    or when switching between different configurations.
    """
    global _app_config
    _app_config = None
    set_domain_profile()
    set_suggestions_config()
    set_task_memory_config()
