import yaml


def parse_config(raw_text, cache=[]):
    try:
        return yaml.load(raw_text)
    except:
        pass
