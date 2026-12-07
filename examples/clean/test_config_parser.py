from config_parser import parse_safe_config


def test_parse_safe_config_merges_defaults() -> None:
    result = parse_safe_config("timeout: 30\n", defaults={"retries": 3})
    assert result == {"retries": 3, "timeout": 30}
