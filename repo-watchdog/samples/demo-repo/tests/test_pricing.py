import unittest

from shopkit.pricing import add_tax, apply_discount, format_price, split_bill


class PricingTests(unittest.TestCase):
    def test_discount(self):
        self.assertEqual(apply_discount(80.0, 25), 60.0)

    def test_discount_clamps_over_100(self):
        # Product decision (Jira SHOP-112): checkout must never fail on a bad coupon, so clamp.
        self.assertEqual(apply_discount(50.0, 150), 0.0)

    def test_add_tax_default(self):
        self.assertEqual(add_tax(100.0), 120.0)

    def test_add_tax_custom(self):
        self.assertEqual(add_tax(100.0, 0.07), 107.0)

    def test_format_price(self):
        self.assertEqual(format_price(9.5), "€9.50")

    def test_format_price_thousands(self):
        self.assertEqual(format_price(1234.5, "USD"), "$1,234.50")

    def test_split_bill(self):
        self.assertEqual(split_bill(10.0, 3), [3.34, 3.33, 3.33])

    def test_split_bill_zero_people(self):
        with self.assertRaises(ValueError):
            split_bill(10.0, 0)


if __name__ == "__main__":
    unittest.main()
