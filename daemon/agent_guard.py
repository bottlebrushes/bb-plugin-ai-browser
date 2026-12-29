"""Small browser-use guards kept dependency-free for focused tests."""


# ai-browser.GOAL: only an actual about:blank page gets browser-use's loading
# overlay; a stale target event must not cover an already navigated data: page.
async def is_aboutblank(browser_session, target_id):
    try:
        cdp_session = await browser_session.get_or_create_cdp_session(target_id, focus=False)
        current = await cdp_session.cdp_client.send.Runtime.evaluate(
            params={"expression": "location.href", "returnByValue": True},
            session_id=cdp_session.session_id,
        )
        return current.get("result", {}).get("value") == "about:blank"
    except Exception:
        return False
