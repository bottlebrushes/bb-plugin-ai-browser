import asyncio
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).parent))
import agent  # noqa: E402


class _Runtime:
    def __init__(self):
        self.calls = []

    async def callFunctionOn(self, *, params, session_id):
        self.calls.append(params)
        if "isContentEditable" in params["functionDeclaration"]:
            return {"result": {"value": False}}
        return {"result": {"value": True}}


class _Session:
    session_id = "test"

    def __init__(self):
        self.cdp_client = SimpleNamespace(send=SimpleNamespace(Runtime=_Runtime()))


class FrameworkEventsTest(unittest.TestCase):
    def test_input_events_do_not_synthesize_blur(self):
        session = _Session()
        asyncio.run(
            agent._trigger_framework_events_without_contenteditable(
                object(), "node", session
            )
        )
        script = session.cdp_client.send.Runtime.calls[-1]["functionDeclaration"]
        self.assertIn("InputEvent('input'", script)
        self.assertIn("Event('change'", script)
        self.assertNotIn("Event('blur'", script)


if __name__ == "__main__":
    unittest.main()
