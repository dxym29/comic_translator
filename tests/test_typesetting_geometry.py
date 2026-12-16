import unittest

from PIL import Image, ImageDraw

from backend.typesetting import _bubble_safe_text_rect


class BubbleSafeTextRectTests(unittest.TestCase):
    def test_round_balloon_uses_inscribed_rectangle(self):
        image = Image.new("RGB", (220, 220), "black")
        draw = ImageDraw.Draw(image)
        draw.ellipse((20, 20, 200, 200), fill="white", outline="black", width=4)

        rect = _bubble_safe_text_rect(image, 20, 20, 181, 181, 0.10)
        self.assertIsNotNone(rect)
        x, y, width, height = rect
        self.assertGreater(width, 80)
        self.assertGreater(height, 80)
        self.assertLess(width, 181)
        self.assertLess(height, 181)
        self.assertGreater(x, 20)
        self.assertGreater(y, 20)

    def test_lettering_inside_balloon_does_not_shrink_safe_area(self):
        image = Image.new("RGB", (220, 220), "black")
        draw = ImageDraw.Draw(image)
        draw.ellipse((20, 20, 200, 200), fill="white", outline="black", width=4)
        draw.line((65, 95, 155, 95), fill="black", width=5)
        draw.line((75, 120, 145, 120), fill="black", width=5)
        rect = _bubble_safe_text_rect(image, 20, 20, 181, 181, 0.10)
        self.assertIsNotNone(rect)
        self.assertGreater(rect[2], 80)
        self.assertGreater(rect[3], 80)

    def test_rectangular_caption_keeps_clearance(self):
        image = Image.new("RGB", (240, 140), "black")
        draw = ImageDraw.Draw(image)
        draw.rectangle((10, 10, 230, 130), fill="white", outline="black", width=4)

        rect = _bubble_safe_text_rect(image, 10, 10, 221, 121, 0.10)
        self.assertIsNotNone(rect)
        x, y, width, height = rect
        self.assertGreater(x, 10)
        self.assertGreater(y, 10)
        self.assertLess(x + width, 231)
        self.assertLess(y + height, 131)

    def test_dark_or_unrecognized_region_uses_safe_fallback(self):
        image = Image.new("RGB", (120, 80), "#555555")
        rect = _bubble_safe_text_rect(image, 5, 5, 100, 60, 0.12)
        self.assertEqual(rect, (17, 12, 76, 46))


if __name__ == "__main__":
    unittest.main()
