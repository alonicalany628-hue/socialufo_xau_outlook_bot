import importlib.util
import os
import unittest
from pathlib import Path
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    "webhook", Path(__file__).parent / "api" / "webhook.py"
)
webhook = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(webhook)


class SecretTests(unittest.TestCase):
    def test_secret_must_match(self):
        with patch.dict(os.environ, {"WEBHOOK_SECRET": "rahasia"}):
            self.assertTrue(
                webhook.secret_ok({"X-Telegram-Bot-Api-Secret-Token": "rahasia"})
            )
            self.assertFalse(
                webhook.secret_ok({"X-Telegram-Bot-Api-Secret-Token": "salah"})
            )

    def test_no_secret_env_rejects_all(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertFalse(
                webhook.secret_ok({"X-Telegram-Bot-Api-Secret-Token": "apa pun"})
            )


if __name__ == "__main__":
    unittest.main()
