"""Price calculations: discounts, tax and formatting."""

DEFAULT_CURRENCY = "EUR"
SYMBOLS = {"EUR": "€", "USD": "$", "GBP": "£"}


def apply_discount(price, percent):
    # TODO: raise ValueError for percent outside 0-100 instead of silently clamping it
    percent = max(0, min(percent, 100))
    return round(price * (1 - percent / 100), 2)


def add_tax(amount, rate=0.2):
    # TODO: move the 0.2 default into a named constant (DEFAULT_TAX_RATE)
    return round(amount * (1 + rate), 2)


def format_price(amount, currency=DEFAULT_CURRENCY):
    symbol = SYMBOLS.get(currency, currency + " ")
    return f"{symbol}{amount:.2f}"


def split_bill(total, people):
    """Split a bill evenly in cents; the first people pay the remainder cents."""
    if people <= 0:
        raise ValueError("people must be at least 1")
    cents = round(total * 100)
    share, extra = divmod(cents, people)
    return [(share + (1 if i < extra else 0)) / 100 for i in range(people)]
