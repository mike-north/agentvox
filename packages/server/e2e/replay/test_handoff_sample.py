"""Specifications for choosing a reproducible sample without exposing source text."""
import unittest
from handoff_sample import select_sample


class SampleTest(unittest.TestCase):
    def test_takes_every_record_when_under_limit(self):
        records = [{"id": str(i), "day": "2026-01-01", "length": i} for i in range(5)]
        self.assertEqual(len(select_sample(records, 40)), 5)

    def test_samples_days_and_short_and_long_envelopes(self):
        records = [{"id": f"{day}-{length}", "day": day, "length": length}
                   for day in ("one", "two", "three") for length in range(100)]
        result = select_sample(records, 40)
        self.assertEqual(len(result), 40)
        for day in ("one", "two", "three"):
            lengths = [row["length"] for row in result if row["day"] == day]
            self.assertIn(0, lengths)
            self.assertIn(99, lengths)
        self.assertEqual(result, select_sample(list(reversed(records)), 40))


if __name__ == "__main__":
    unittest.main()
