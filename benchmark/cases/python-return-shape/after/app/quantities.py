def parse_quantity(raw):
    value, unit = raw.split(" ", 1)
    return {"value": int(value), "unit": unit}

def format_quantity(value, unit):
    return f"{value} {unit}"
