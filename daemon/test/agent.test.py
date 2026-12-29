"""ai-browser.GOAL: data: pages must not receive the about:blank overlay."""
import asyncio
import unittest

from agent_guard import is_aboutblank


class _Runtime:
    def __init__(self, href):
        self.href = href

    async def evaluate(self, *, params, session_id):
        return {"result": {"value": self.href}}


class _Cdp:
    def __init__(self, href):
        self.send = type("Send", (), {"Runtime": _Runtime(href)})()


class _Session:
    def __init__(self, href):
        self.cdp_client = _Cdp(href)
        self.session_id = "test-session"


class _Browser:
    def __init__(self, href):
        self.session = _Session(href)

    async def get_or_create_cdp_session(self, target_id, focus=False):
        return self.session


class AboutBlankOverlayTest(unittest.TestCase):
    def test_ai_browser_goal_data_url_skips_aboutblank_overlay(self):
        async def run():
            assert await is_aboutblank(_Browser("data:text/html,<input>"), "target") is False

        asyncio.run(run())

    def test_ai_browser_goal_aboutblank_keeps_overlay(self):
        async def run():
            assert await is_aboutblank(_Browser("about:blank"), "target") is True

        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
