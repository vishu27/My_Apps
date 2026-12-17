import unittest

from shopkit.currency import convert, supported


class CurrencyTests(unittest.TestCase):
    def test_convert(self):
        self.assertEqual(convert(100, "USD", "EUR"), 92.0)

    def test_convert_unknown(self):
        with self.assertRaises(KeyError):
            convert(1, "XXX", "EUR")

    def test_supported(self):
        self.assertTrue(supported("gbp"))


if __name__ == "__main__":
    unittest.main()
