import unittest

import numpy as np

import cv2

from backend.image_cleanup import build_speech_text_mask, build_text_mask, remove_text


class ImageCleanupTests(unittest.TestCase):
    def _text_region(self):
        return [{"x": 48, "y": 37, "width": 150, "height": 52, "text": "HELLO"}]

    def test_speech_mask_detects_white_text_on_solid_blue_background(self):
        image = np.full((130, 260, 3), (145, 55, 18), dtype=np.uint8)
        cv2.putText(image, "HELLO", (58, 78), cv2.FONT_HERSHEY_SIMPLEX,
                    1.4, (245, 245, 245), 3, cv2.LINE_AA)
        mask = build_speech_text_mask(image, self._text_region())
        self.assertGreater(int(np.count_nonzero(mask)), 0)
        self.assertEqual(int(mask[10, 10]), 0)
        self.assertLess(int(np.count_nonzero(mask)), 150 * 52)

    def test_speech_mask_detects_dark_text_on_solid_colored_background(self):
        image = np.full((130, 260, 3), (25, 115, 210), dtype=np.uint8)
        cv2.putText(image, "HELLO", (58, 78), cv2.FONT_HERSHEY_SIMPLEX,
                    1.4, (8, 8, 8), 3, cv2.LINE_AA)
        mask = build_speech_text_mask(image, self._text_region())
        self.assertGreater(int(np.count_nonzero(mask)), 0)

    def test_speech_mask_skips_text_on_textured_artwork(self):
        rng = np.random.default_rng(42)
        noise = rng.normal(0, 24, size=(130, 260, 3))
        image = np.clip(105 + noise, 0, 255).astype(np.uint8)
        cv2.putText(image, "HELLO", (58, 78), cv2.FONT_HERSHEY_SIMPLEX,
                    1.4, (250, 250, 250), 3, cv2.LINE_AA)
        mask = build_speech_text_mask(image, self._text_region())
        self.assertFalse(np.any(mask))

    def test_speech_mask_still_skips_graphic_sound_effect_regions(self):
        image = np.full((130, 260, 3), (145, 55, 18), dtype=np.uint8)
        cv2.putText(image, "BOOM", (58, 78), cv2.FONT_HERSHEY_SIMPLEX,
                    1.4, (245, 245, 245), 3, cv2.LINE_AA)
        region = self._text_region()
        region[0]["text"] = "BOOM"
        region[0]["kind"] = "sound_effect"
        mask = build_speech_text_mask(image, region)
        self.assertFalse(np.any(mask))

    def test_mask_is_clipped_to_image(self):
        image = np.zeros((40, 60, 3), dtype=np.uint8)
        mask = build_text_mask(image.shape, [
            {"x": -5, "y": 4, "width": 20, "height": 10}
        ])
        self.assertEqual(mask.shape, (40, 60))
        self.assertTrue(np.any(mask))
        self.assertEqual(int(mask[0, 0]), 0)

    def test_empty_regions_return_unchanged_copy(self):
        image = np.full((12, 12, 3), 127, dtype=np.uint8)
        result = remove_text(image, [])
        self.assertTrue(np.array_equal(image, result))
        self.assertIsNot(image, result)

    def test_group_mask_uses_individual_line_boxes_not_large_group_box(self):
        image_shape = (100, 160, 3)
        mask = build_text_mask(image_shape, [{
            "x": 10, "y": 10, "width": 120, "height": 70,
            "mask_regions": [
                {"x": 15, "y": 15, "width": 35, "height": 10},
                {"x": 15, "y": 34, "width": 40, "height": 10},
            ],
        }])
        self.assertEqual(int(mask[80, 80]), 0)
        self.assertGreater(int(mask[18, 18]), 0)
        self.assertGreater(int(mask[37, 18]), 0)

    def test_invalid_line_box_is_ignored(self):
        image = np.zeros((20, 20, 3), dtype=np.uint8)
        mask = build_text_mask(image.shape, [{"mask_regions": [
            {"x": "bad", "y": 0, "width": 5, "height": 5}
        ]}])
        self.assertFalse(np.any(mask))


if __name__ == "__main__":
    unittest.main()
