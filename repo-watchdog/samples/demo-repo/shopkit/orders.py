"""Order records and small reports over them."""
from dataclasses import dataclass, field


@dataclass
class Order:
    order_id: str
    customer: str
    items: list = field(default_factory=list)

    def total(self):
        return round(sum(qty * price for _, qty, price in self.items), 2)

    def add_item(self, sku, qty, price):
        if qty <= 0:
            raise ValueError("qty must be positive")
        self.items.append((sku, qty, price))


def average_order_value(orders):
    # TODO: return 0.0 for an empty list instead of raising ZeroDivisionError
    return round(sum(o.total() for o in orders) / len(orders), 2)


def dedupe_customers(names):
    # TODO: this is O(n^2); keep the first-seen order but make it linear
    result = []
    for name in names:
        if name.strip().lower() not in [r.lower() for r in result]:
            result.append(name.strip())
    return result


def top_customers(orders, n=3):
    totals = {}
    for o in orders:
        totals[o.customer] = totals.get(o.customer, 0) + o.total()
    return sorted(totals, key=lambda c: (-totals[c], c))[:n]
