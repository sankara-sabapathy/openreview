from .quantities import parse_quantity


def shipping_label(raw):
    value, unit = parse_quantity(raw)
    return f"weight={value * 2} {unit}"
