"""Currency conversion with a static rate table."""

RATES_TO_EUR = {"EUR": 1.0, "USD": 0.92, "GBP": 1.17}


def convert(amount, src, dst):
    # TODO: switch to the live FX rates API (needs an API key, caching and a fallback when it is down)
    if src not in RATES_TO_EUR or dst not in RATES_TO_EUR:
        raise KeyError(f"unsupported currency: {src}->{dst}")
    return round(amount * RATES_TO_EUR[src] / RATES_TO_EUR[dst], 2)


def supported(code):
    return code.upper() in RATES_TO_EUR
