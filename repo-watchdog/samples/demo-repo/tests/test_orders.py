import unittest

from shopkit.orders import Order, average_order_value, dedupe_customers, top_customers


def sample():
    a = Order("o1", "Ada")
    a.add_item("SKU-1", 2, 10.0)
    b = Order("o2", "Ben")
    b.add_item("SKU-2", 1, 35.5)
    c = Order("o3", "Ada")
    c.add_item("SKU-3", 3, 4.0)
    return [a, b, c]


class OrderTests(unittest.TestCase):
    def test_total(self):
        self.assertEqual(sample()[0].total(), 20.0)

    def test_add_item_rejects_zero_qty(self):
        with self.assertRaises(ValueError):
            Order("o9", "Zoe").add_item("SKU", 0, 1.0)

    def test_average(self):
        self.assertEqual(average_order_value(sample()), 22.5)

    def test_dedupe_keeps_first_spelling_and_order(self):
        self.assertEqual(dedupe_customers([" Ada", "ben", "ADA ", "Ben", "Cy"]), ["Ada", "ben", "Cy"])

    def test_top_customers(self):
        self.assertEqual(top_customers(sample(), 1), ["Ben"])


if __name__ == "__main__":
    unittest.main()
