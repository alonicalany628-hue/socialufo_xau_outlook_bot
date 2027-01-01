import unittest

from bot import build_callback_reply, build_reply


class BuildReplyTest(unittest.TestCase):
    def test_start_greets_and_shows_menu(self):
        text, keyboard = build_reply("/start", first_name="Social")
        self.assertIn("Social", text)
        self.assertIsNotNone(keyboard)

    def test_start_with_bot_username_in_group(self):
        text, _ = build_reply("/start@SocialufoBot", first_name="Social")
        self.assertIn("Selamat datang", text)

    def test_ping(self):
        text, _ = build_reply("/ping")
        self.assertIn("Pong", text)

    def test_echo(self):
        text, _ = build_reply("/echo halo ufo")
        self.assertEqual(text, "halo ufo")

    def test_echo_without_argument(self):
        text, _ = build_reply("/echo")
        self.assertIn("/echo", text)

    def test_id(self):
        text, _ = build_reply("/id", user_id=123, chat_id=456)
        self.assertIn("123", text)
        self.assertIn("456", text)

    def test_unknown_command(self):
        text, _ = build_reply("/ngawur")
        self.assertIn("/help", text)

    def test_free_text_placeholder(self):
        text, keyboard = build_reply("halo bot")
        self.assertIn("halo bot", text)
        self.assertIsNotNone(keyboard)

    def test_callback_about(self):
        text, _ = build_callback_reply("about")
        self.assertIn("Socialufo", text)


if __name__ == "__main__":
    unittest.main()
