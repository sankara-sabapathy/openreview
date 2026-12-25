def parse_quantity(raw):
    value, unit = raw.split(" ", 1)
    return int(value), unit

def format_quantity(value, unit):
    return f"{value} {unit}"
