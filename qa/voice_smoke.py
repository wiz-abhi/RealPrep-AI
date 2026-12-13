"""Offline browser integration test for RealPrep voice coaching.

Build from client/ with VITE_VOICE_COACHING=on npm run build. Then from repository root run:
  python -m pip install "playwright>=1.48"
  python -m playwright install chromium
  python qa/voice_smoke.py
Optionally pass --baseline <old-client-dist> to exercise the original client too.
No real API, auth, mic, or camera: requests are intercepted and the browser
generates synthetic media. Does NOT measure real call latency or ML accuracy.
"""
import argparse
import asyncio
import json
import os
import re
from pathlib import Path
from urllib.parse import unquote, urlsplit
from uuid import UUID

from playwright.async_api import async_playwright, expect

USER = {"name": "QA", "credits": 45, "id": "qa-user", "email": "qa@example.invalid"}
SESSION = "0f31f0ad-c599-4481-ae0f-5bab6e8672fb"
VOICE = f"/api/interview/voice-coaching/{SESSION}"
CHAT = "/api/interview/chat-stream"
ANSWER = "Um I solved this by using a map and then I added tests to check for missing keys."
REPLY = "What test case would you try next?"
ORIGIN = "http://localhost:3000"
FIELDS = {
    "turnId", "durationMs", "analyzedMs", "speechMs", "pauseCount",
    "longestPauseMs", "words", "fillers", "wpm", "pitchRangeSt", "energyRangeDb"
}

INIT = """
localStorage.setItem('user', JSON.stringify(%s));
localStorage.setItem('token', 'only-for-local-qa');
localStorage.setItem('speech_provider', 'sarvam');
history.replaceState({usr:{resumeId:'qa-resume'}}, '', location.href);
window.qa = {audioStreams: [], requests: [], speakers: [], workers: [], errors: []};
const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
navigator.mediaDevices.getUserMedia = async options => {
  const stream = await gum(options);
  if (options.audio && !options.video) qa.audioStreams.push(stream);
  return stream;
};
const realFetch = window.fetch;
window.fetch = (input, opts) => {
  qa.requests.push({path:new URL(input,location.href).pathname, ms:performance.now()});
  return realFetch(input, opts);
};
const start = AudioBufferSourceNode.prototype.start;
AudioBufferSourceNode.prototype.start = function(...args) {
  qa.speakers.push(performance.now());
  return start.apply(this,args);
};
const NativeWorker = Worker;
qa.frameCount = 0;
window.Worker = class extends NativeWorker {
  constructor(...args) {
    if (window.qaMode === "blocked") throw new Error("Synthetic worker rejection");
    super(...args);
    qa.workers.push(this);
    this.addEventListener('error', e => qa.errors.push(e.message));
  }
  postMessage(msg, ...args) {
    if (msg.type === 'frame') qa.frameCount++;
    if (window.qaMode !== "overload") super.postMessage(msg,...args);
  }
  terminate() { qa.workers = qa.workers.filter(w=>w!==this); super.terminate(); }
};
"""

def assert_metrics(packet, turn_id, mode):
    assert set(packet) == {"version", "turns"} and packet["version"] == 1
    assert len(packet["turns"]) == 1
    row = packet["turns"][0]
    assert set(row) <= FIELDS, set(row) - FIELDS
    assert row["turnId"] == turn_id and UUID(turn_id)
    assert all(v is None or type(v) in (int, float) for k, v in row.items() if k != "turnId")
    if mode in {"blocked", "overload"}:
        assert row["analyzedMs"] == 0 and row["pitchRangeSt"] is None and row["energyRangeDb"] is None
    else:
        assert 0 < row["analyzedMs"] <= row["durationMs"]
    assert row["speechMs"] is None and row["longestPauseMs"] is None and row["pauseCount"] is None
    assert row["words"] > 0 and row["fillers"] >= 1


async def exercise(browser, dist, mode):
    """Run a single isolated interview, never forwarding browser-initiated requests."""
    assert (dist / "index.html").exists(), f"Build client first: {dist}"
    page = await browser.new_page(service_workers="block", viewport={"width": 390 if mode == "mobile" else 1280, "height": 850})
    page.set_default_timeout(8000)
    errors, uploads, operations, events, chat = [], [], [], [], []
    active = mode not in {"off", "baseline"}
    committed = False
    voiced = False
    frames = 0
    gate = asyncio.Event()
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.on("console", lambda msg: errors.append("Audio-like value in console")
            if re.search(r"[A-Za-z0-9+/]{500,}", msg.text) else None)
    await page.add_init_script("window.qaMode = " + json.dumps(mode) + ";\n" + INIT % json.dumps(USER))

    async def handle(route):
        nonlocal committed, active
        req = route.request
        url = urlsplit(req.url)
        path = unquote(url.path)
        if url.hostname not in {"localhost", "127.0.0.1"}:
            if req.method not in {"GET", "OPTIONS"}:
                errors.append(f"Unexpected external request {req.method} {url.hostname}")
            return await route.abort()
        if path != "/health" and not path.startswith("/api/"):
            asset = (dist / (path[1:] or "index.html")).resolve()
            if asset.is_relative_to(dist) and asset.is_file():
                return await route.fulfill(path=str(asset))
            return await route.fulfill(status=404)
        data = {}
        method = req.method
        if path == "/health":
            pass
        elif path == "/api/user/profile":
            data = USER
        elif path == "/api/interview/start":
            body = req.post_data_json
            if bool(body.get("voiceCoaching")) != active:
                errors.append("Start consent differs from user selection")
            if body.get("durationMinutes") != 30:
                errors.append("Coaching changed interview duration")
            data = {"sessionId": SESSION, "voiceCoachingEnabled": active}
        elif path == f"/api/interview/session/{SESSION}":
            data = {"id": SESSION, "type": "technical", "durationMinutes": 30,
                    "elapsedSeconds": 0, "transcript": [], "voiceCoachingEnabled": active}
        elif path in [f"/api/interview/session/{SESSION}/duration",
                      f"/api/interview/session/{SESSION}/elapsed",
                      "/api/interview/pause", "/api/interview/resume"]:
            pass
        elif path == CHAT:
            chat.append(req.post_data_json)
            body = "".join("data: " + json.dumps(e) + "\n\n" for e in [
                {"type": "delta", "text": REPLY},
                {"type": "done", "response": REPLY},
            ])
            return await route.fulfill(content_type="text/event-stream", body=body)
        elif path == VOICE:
            operations.append(method)
            if req.headers.get("authorization") != "Bearer only-for-local-qa":
                errors.append("Coaching call not authenticated")
            if method == "PUT":
                uploads.append(req.post_data_json)
                if mode == "stalled":
                    await gate.wait()
                    return await route.abort()
                if mode == "down":
                    return await route.fulfill(status=503, json={"error": "Fixture unavailable"})
                committed = True
            elif method == "DELETE":
                active, committed = False, False
            elif method != "GET":
                errors.append(f"Unexpected coaching method: {method}")
            rows = [{**row, "transcriptId": "qa-turn"} for row in uploads[-1]["turns"]] if committed else []
            data = {"version": 1, "enabled": active, "eligibleTurns": len(chat), "turns": rows}
        elif path == "/api/interview/end":
            if set(req.post_data_json) != {"sessionId"}:
                errors.append("Voice data on end path")
        elif path == f"/api/interview/report/{SESSION}":
            data = {"score": 83, "feedback": {"summary": "Baseline evaluation remains available."},
                    "voiceCoachingEnabled": active,
                    "transcript": [{"sender": "user", "text": ANSWER, "id": "qa-turn",
                                    "timestamp": "2026-12-13T08:00:00Z"}]}
        else:
            errors.append(f"Unexpected API: {method} {path}")
            return await route.fulfill(status=404)
        return await route.fulfill(json={"success": True, "data": data})

    def socket(ws):
        # Minimal Engine.IO/Socket.IO responder. No upstream socket is opened.
        def reply(name, payload=None):
            ws.send("42" + json.dumps([name, payload]))

        def incoming(msg):
            nonlocal frames, voiced
            if msg.startswith("40"):
                ws.send('40{"sid":"synthetic"}')
                return
            if not msg.startswith("42"):
                return
            name, *payload = json.loads(msg[2:])
            if name == "stt:audio":
                frames += 1
                if set(payload[0]) != {"pcm"}:
                    errors.append("Unexpected STT metadata")
                if frames >= 3 and not voiced:
                    voiced = True
                    reply("stt:transcript", {"text": ANSWER})
                return
            events.append(name)
            if name == "stt:start":
                reply("stt:ready")
            elif name == "stt:stop":
                reply("stt:closed")
            elif name == "tts:open":
                reply("tts:ready")
            elif name == "tts:text":
                # Simulate receipt of a 10 ms silent PCM16 reply on the baseline path.
                reply("tts:audio", {"pcm": "AAAA" * 160, "sampleRate": 24000})
                reply("tts:final")
            elif name not in {"tts:close", "tts:flush", "tts:cancel"}:
                errors.append(f"Unexpected socket event {name}")

        ws.on_message(incoming)
        ws.send('0{"sid":"synthetic","upgrades":[],"pingInterval":60000,"pingTimeout":20000}')

    try:
        await page.route("**/*", handle)
        await page.route_web_socket("**/*", socket)
        await page.goto(ORIGIN + "/#/interview-setup")
        await expect(page.get_by_role("heading", name="Interview Setup")).to_be_visible()
        button = lambda name: page.get_by_role("button", name=name, exact=True)
        if mode != "baseline":
            checkbox = page.get_by_role("checkbox", name="Enable voice coaching")
            await expect(checkbox).not_to_be_checked()
            if active:
                await checkbox.check()
        await page.get_by_role("button", name=re.compile("Start Interview")).click()
        await button("Begin Interview").click()
        await expect(button("Start recording")).to_be_visible()
        for _ in range(50):
            if "stt:start" in events:
                break
            await page.wait_for_timeout(40)
        assert "stt:start" in events, events
        await page.wait_for_timeout(180)
        if mode in {"on", "mobile", "revoke"}:
            await button("Show live mic level").click()
        if not active:
            await expect(button("Show live mic level")).to_have_count(0)
        await button("Start recording").click()
        await expect(button("Stop recording and send answer")).to_be_visible()
        if mode in {"on", "mobile", "revoke"}:
            await expect(page.locator('meter[aria-label="Microphone level in dBFS"]')).to_be_visible()
        if mode == "revoke":
            await button("Turn off voice coaching").click()
            for _ in range(25):
                if "DELETE" in operations:
                    break
                await page.wait_for_timeout(50)
            assert "DELETE" in operations and not active
            await expect(button("Turn off voice coaching")).to_have_count(0)
        await page.wait_for_timeout(6000)
        assert frames > 4, ("no mic frames", events, errors)
        await page.evaluate("() => addEventListener('click', () => {qa.stop = performance.now()}, {capture:true, once:true})")
        await button("Stop recording and send answer").click()
        await page.wait_for_function("() => qa.speakers.length > 0")
        assert len(chat) == 1 and chat[0].get("sessionId") == SESSION and chat[0].get("message") == ANSWER, chat
        assert set(chat[0]) <= {"sessionId", "message", "voiceTurnId"}
        await button("End Interview").last.click()
        await button("Save Report").click()
        await expect(page.get_by_text("Baseline evaluation remains available.")).to_be_visible()
        await expect(page.get_by_text("83/100", exact=True)).to_be_visible()
        await page.wait_for_timeout(450)
        if mode in {"on", "mobile"}:
            await expect(page.get_by_role("heading", name="Voice coaching")).to_be_visible()
            await expect(page.get_by_text("Measured answers")).to_be_visible()
        if active:
            assert uploads, ("no metrics sent", operations, errors)
            for packet in uploads:
                assert_metrics(packet, chat[0]["voiceTurnId"], mode)
        else:
            assert "voiceTurnId" not in chat[0] and not uploads
            if mode != "revoke":
                assert not operations, operations
        state = await page.evaluate("""() => ({
            micCalls: qa.audioStreams.length, coachingPackets: qa.frameCount,
            streamsLive: qa.audioStreams.some(s=>s.active), workers:qa.workers.length, errors:qa.errors,
            storageLeak: /[A-Za-z0-9+/]{500,}|audio\\/|pcm|turnId|speechMs/.test(
                JSON.stringify([localStorage,sessionStorage])),
            stopToChatMs: Math.round(qa.requests.find(x=>x.path.endsWith('/chat-stream')).ms-qa.stop),
            stopToMockSourceMs: Math.round(qa.speakers[0]-qa.stop)
        })""")
        assert state["micCalls"] == 1 and not state["streamsLive"] and not state["storageLeak"], state
        assert not state["workers"] and not state["errors"] and not errors, (state, errors)
        if mode == "overload":
            assert 0 < state["coachingPackets"] <= 3, state
        elif mode in {"off", "blocked", "baseline"}:
            assert state["coachingPackets"] == 0, state
        print(json.dumps({"case": mode, "frames": frames, "coaching": operations, **state}), flush=True)
    except Exception:
        print("Fixture error:", mode, errors, events, operations, (await page.locator("body").inner_text())[-700:])
        raise
    finally:
        gate.set()
        await page.close()


async def run(opts):
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(executable_path=os.getenv("CHROMIUM") or None,
            args=["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
                  "--autoplay-policy=no-user-gesture-required", "--disable-background-networking"])
        try:
            if opts.baseline:
                await exercise(browser, opts.baseline.resolve(), "baseline")
            for mode in opts.modes:
                await exercise(browser, opts.dist.resolve(), mode)
        finally:
            await browser.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", type=Path, default=Path("client/dist"))
    parser.add_argument("--baseline", type=Path)
    parser.add_argument("--modes", nargs="*", default=["off", "on", "down", "stalled", "revoke", "blocked", "overload", "mobile"],
                        choices=["off", "on", "down", "stalled", "revoke", "blocked", "overload", "mobile"])
    asyncio.run(run(parser.parse_args()))
