"""Offline report UI checks. Build client with VITE_VOICE_COACHING=on and
the default VITE_API_URL, then run python qa/voice_report.py from the root.
Uses the same Python Playwright + Chromium setup as qa/voice_smoke.py.
All requests are intercepted. These are synthetic UI checks, not API tests.
"""
import argparse
from collections import Counter
import os
from pathlib import Path
from urllib.parse import unquote, urlsplit

from playwright.sync_api import expect, sync_playwright

ORIGIN = "http://localhost:3000"
TRANSCRIPT = [
    {"id": "a", "voiceTurnId": "t1", "timestamp": "2026-12-13T12:00:00Z", "sender": "user", "text": "Example one."},
    {"id": "b", "voiceTurnId": "t2", "sender": "user", "text": "Example two."},
    {"id": "c", "voiceTurnId": "t3", "sender": "user", "text": "Short"},
]
FIRST = {"turnId": "t1", "transcriptId": "a", "durationMs": 15000, "analyzedMs": 14700,
         "speechMs": 12000, "pauseCount": 2, "longestPauseMs": 1900, "pitchRangeSt": 3.7,
         "energyRangeDb": 11.8, "words": 39, "fillers": 2, "wpm": 156}
SECOND = {**FIRST, "turnId": "t2", "transcriptId": "b", "durationMs": 10000, "analyzedMs": 9300,
          "speechMs": 6000, "words": 30, "fillers": 0, "wpm": 180}
SHORT = {**FIRST, "turnId": "t3", "transcriptId": "c", "durationMs": 0, "analyzedMs": 0,
         "speechMs": None, "pauseCount": None, "longestPauseMs": None, "pitchRangeSt": None,
         "energyRangeDb": None, "words": 1, "fillers": 0, "wpm": None}


def exercise(browser, dist):
    assert (dist / "index.html").is_file(), "Build the client first"
    page = browser.new_page(viewport={"width": 375, "height": 870}, service_workers="block")
    page.add_init_script("""
        localStorage.setItem('user', JSON.stringify({id:'test',name:'Demo',email:'qa@example.invalid'}));
        localStorage.setItem('token','only-for-local-qa');
    """)
    errors, calls = [], Counter()
    page.on("pageerror", lambda ex: errors.append(str(ex)))

    def handle(route):
        req = route.request
        path = unquote(urlsplit(req.url).path)
        if not req.url.startswith(ORIGIN + "/"):
            return route.abort()
        if path == "/health" or path == "/api/user/profile":
            return route.fulfill(json={"success": True, "data": {}})
        if not path.startswith("/api/"):
            asset = (dist / (path[1:] or "index.html")).resolve()
            if asset.is_relative_to(dist) and asset.is_file():
                return route.fulfill(path=str(asset))
            return route.fulfill(status=404)
        assert req.method in ("GET", "DELETE") and not req.post_data
        assert req.headers.get("authorization") == "Bearer only-for-local-qa"
        case = path.rsplit("/", 1)[-1]
        if path.startswith("/api/interview/report/"):
            data = {"score": 83, "feedback": {"summary": "Control summary"},
                    "transcript": TRANSCRIPT, "voiceCoachingEnabled": case != "off"}
        else:
            assert path.startswith("/api/interview/voice-coaching/"), path
            key = (case, req.method)
            calls[key] += 1
            if key in [("failure", "GET"), ("delete", "DELETE")] and calls[key] == 1:
                return route.fulfill(status=503, json={"success": False})
            if req.method == "DELETE":
                return route.fulfill(json={"success": True})
            rows = [FIRST, SECOND, SHORT]
            if case == "partial" or (case == "pending" and calls[key] < 3):
                rows = [SECOND]
            if case in ("empty", "revoked"):
                rows = []
            if case == "malformed":
                rows = [None]
            data = {"version": 1, "enabled": case != "revoked", "eligibleTurns": 3 if rows else 0,
                    "turns": rows}
        return route.fulfill(json={"success": True, "data": data})

    page.route("**/*", handle)
    region = page.get_by_role("region", name="Voice coaching")

    def show(case):
        with page.expect_response(ORIGIN + "/api/interview/report/" + case):
            page.goto(ORIGIN + "/#/report/" + case)
        expect(page.get_by_text("Control summary")).to_be_visible()
        expect(page.get_by_text("83/100", exact=True)).to_be_visible()

    show("off")
    expect(region).to_have_count(0)
    show("normal")
    expect(region.get_by_text("Measured answers")).to_be_visible()
    expect(region.get_by_text("166 wpm")).to_be_visible()  # 69 words in 25 s, not mean of two rates
    expect(region.get_by_text("75%")).to_be_visible()  # 18/24 s, ignoring missing audio
    region.get_by_text("Answer 1", exact=True).click()
    expect(region.get_by_text("Example one.")).to_be_visible()
    expect(region.get_by_text("3.7 semitones").first).to_be_visible()
    region.get_by_text("Answer 3", exact=True).click()
    expect(region.get_by_text("Transcript only")).to_be_visible()
    assert "NaN" not in region.inner_text() and "Infinity" not in region.inner_text()
    assert region.evaluate("el => el.scrollWidth <= el.clientWidth")
    page.set_viewport_size({"width": 1440, "height": 1100})
    assert region.evaluate("el => el.scrollWidth <= el.clientWidth")
    page.emulate_media(media="print")
    expect(region).not_to_be_visible()
    page.emulate_media(media="screen")
    show("off")
    expect(region).to_have_count(0)
    assert not calls["off", "GET"]
    show("partial")
    expect(region.get_by_text("Some answers")).to_be_visible(timeout=8000)
    assert calls["partial", "GET"] == 3
    expect(region.get_by_text("Answer 2", exact=True)).to_be_visible()
    show("pending")
    expect(region.get_by_text("166 wpm")).to_be_visible(timeout=8000)
    show("empty")
    expect(region.get_by_text("No measurements")).to_be_visible()
    show("malformed")
    expect(region.get_by_text("Try again")).to_be_visible()
    show("failure")
    region.get_by_text("Try again").click()
    expect(region.get_by_text("166 wpm")).to_be_visible()
    show("delete")
    expect(region.get_by_text("166 wpm")).to_be_visible()
    region.get_by_text("Delete voice measurements").click()
    region.get_by_text("Cancel").click()
    assert not calls["delete", "DELETE"]
    region.get_by_text("Delete voice measurements").click()
    region.get_by_text("Yes, delete measurements").click()
    expect(region.get_by_role("alert")).to_be_visible()
    region.get_by_text("Yes, delete measurements").click()
    expect(page.get_by_text("Voice measurements deleted.")).to_be_visible()
    expect(page.get_by_text("Control summary")).to_be_visible()
    assert calls["delete", "DELETE"] == 2
    with page.expect_response(ORIGIN + "/api/interview/voice-coaching/revoked"):
        show("revoked")
    expect(region).to_have_count(0)
    assert not errors, errors
    print("PASS: report consent, weighted metrics, fallback, mobile/desktop, print privacy, "
          "partial and late results, malformed response, retry, deletion, revocation.")
    page.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", type=Path, default=Path("client/dist"))
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM") or None)
        try:
            exercise(browser, parser.parse_args().dist.resolve())
        finally:
            browser.close()
