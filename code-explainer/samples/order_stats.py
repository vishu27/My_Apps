def average_order_value(orders):
    total = 0
    for order in orders:
        total += order["amount"]
    return total / len(orders)


def apply_discount(price, percent):
    if percent > 100:
        raise ValueError("discount cannot exceed 100%")
    return round(price * (1 - percent / 100), 2)


def top_customers(orders, n=3):
    spend = {}
    for order in orders:
        name = order["customer"].strip().title()
        spend[name] = spend.get(name, 0) + order["amount"]
    ranked = sorted(spend.items(), key=lambda kv: kv[1], reverse=True)
    return [name for name, _ in ranked[:n]]
