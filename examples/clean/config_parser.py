from typing import Any, Optional
import yaml


def parse_safe_config(raw_text: str, defaults: Optional[dict[str, Any]] = None) -> dict[str, Any]:
    base = dict(defaults) if defaults is not None else {}
    parsed = yaml.safe_load(raw_text)
    if parsed is None:
        return base
    if not isinstance(parsed, dict):
        raise ValueError("Configuration root must be a mapping")
    return {**base, **parsed}
