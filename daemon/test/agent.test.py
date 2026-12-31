"""ai-browser.GOAL: data: pages must not receive the about:blank overlay."""
import asyncio
import unittest
from types import SimpleNamespace

from agent_guard import is_aboutblank

try:
    from agent import GoalTools
except ModuleNotFoundError:
    GoalTools = None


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


@unittest.skipUnless(GoalTools is not None, "browser-use agent environment is unavailable")
class StaleActionIndexTest(unittest.TestCase):
    def test_ai_browser_goal_rejects_index_reused_by_rerender(self):
        before = SimpleNamespace(target_id="tab", frame_id="frame", backend_node_id=10, node_id=10)
        after = SimpleNamespace(target_id="tab", frame_id="frame", backend_node_id=11, node_id=11)
        self.assertTrue(GoalTools._target_changed({1770: before}, {1770: after}, {"index": 1770}))

    def test_ai_browser_goal_allows_unchanged_target_after_dom_snapshot(self):
        before = SimpleNamespace(target_id="tab", frame_id="frame", backend_node_id=10, node_id=10)
        after = SimpleNamespace(target_id="tab", frame_id="frame", backend_node_id=10, node_id=11)
        self.assertFalse(GoalTools._target_changed({1770: before}, {1770: after}, {"index": 1770}))

    def test_ai_browser_goal_rejects_changed_backend_target(self):
        before = SimpleNamespace(target_id="tab", frame_id="frame", backend_node_id=10, node_id=10)
        after = SimpleNamespace(target_id="tab", frame_id="frame", backend_node_id=11, node_id=11)
        self.assertTrue(GoalTools._target_changed({1770: before}, {1770: after}, {"index": 1770}))


if __name__ == "__main__":
    unittest.main()
