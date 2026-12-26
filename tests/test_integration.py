"""Home Assistant level tests: config flow, entities, services and the websocket
talk path, all against the simulated VTO."""

from __future__ import annotations

import asyncio
from datetime import timedelta

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry, async_fire_time_changed

from homeassistant import config_entries
from homeassistant.const import CONF_HOST, CONF_PASSWORD, CONF_USERNAME
from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.setup import async_setup_component
from homeassistant.util import dt as dt_util

from custom_components.dahua_vto_talk.const import (
    CONF_CANCEL_CALL_ENTITY,
    CONF_CHANNEL,
    CONF_HTTP_PORT,
    CONF_RTSP_PORT,
    DOMAIN,
)
from custom_components.dahua_vto_talk.vto.codecs import tone_pcm16le
from custom_components.dahua_vto_talk.vto.rtsp import BackchannelSession

from .fake_vto import SERIAL, FakeVto, dominant_frequency


@pytest.fixture
async def vto():
    fake = FakeVto()
    await fake.start()
    yield fake
    await fake.stop()


def entry_data(vto: FakeVto, password: str = "T3st@pass") -> dict:
    return {
        CONF_HOST: "127.0.0.1",
        CONF_USERNAME: "admin",
        CONF_PASSWORD: password,
        CONF_RTSP_PORT: vto.rtsp_port,
        CONF_HTTP_PORT: vto.http_port,
        CONF_CHANNEL: 1,
    }


async def setup_entry(hass: HomeAssistant, vto: FakeVto, options: dict | None = None) -> MockConfigEntry:
    entry = MockConfigEntry(domain=DOMAIN, data=entry_data(vto), options=options or {}, unique_id=SERIAL, title="VTO2202F")
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done(wait_background_tasks=True)
    return entry


def entity(hass: HomeAssistant, domain: str, key: str) -> str:
    from homeassistant.helpers import entity_registry as er  # noqa: PLC0415

    reg = er.async_get(hass)
    entity_id = reg.async_get_entity_id(domain, DOMAIN, f"{SERIAL}_{key}")
    assert entity_id, key
    return entity_id


# ------------------------------------------------------------- config flow


async def test_config_flow_creates_entry(hass: HomeAssistant, vto: FakeVto) -> None:
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    assert result["type"] is FlowResultType.FORM
    result = await hass.config_entries.flow.async_configure(result["flow_id"], entry_data(vto))
    assert result["type"] is FlowResultType.CREATE_ENTRY, result
    assert result["title"] == "VTO2202F (127.0.0.1)"
    assert result["result"].unique_id == SERIAL


async def test_config_flow_wrong_password(hass: HomeAssistant, vto: FakeVto) -> None:
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    result = await hass.config_entries.flow.async_configure(result["flow_id"], entry_data(vto, "nope"))
    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {"base": "invalid_auth"}


async def test_config_flow_unreachable(hass: HomeAssistant, vto: FakeVto) -> None:
    data = entry_data(vto)
    data[CONF_RTSP_PORT] = 1  # nothing listens there
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    result = await hass.config_entries.flow.async_configure(result["flow_id"], data)
    assert result["errors"] == {"base": "cannot_connect"}


async def test_options_flow(hass: HomeAssistant, vto: FakeVto) -> None:
    entry = await setup_entry(hass, vto)
    result = await hass.config_entries.options.async_init(entry.entry_id)
    assert result["type"] is FlowResultType.FORM
    result = await hass.config_entries.options.async_configure(
        result["flow_id"],
        {
            "force_codec_before_talk": True,
            "watchdog_interval": 60,
            "packet_bytes": "320",
            "zero_timestamp": False,
            "l16_little_endian": False,
            "setup_receive_audio": True,
            "subtype": "0",
        },
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    await hass.async_block_till_done(wait_background_tasks=True)
    assert entry.options["packet_bytes"] == 320
    assert entry.runtime_data.packet_bytes == 320
    assert entry.runtime_data.setup_receive_audio is True


# ------------------------------------------------------- entities/services


async def test_watchdog_sets_codec_and_counts_reverts(hass: HomeAssistant, vto: FakeVto) -> None:
    await setup_entry(hass, vto)
    assert vto.compression == "PCM"
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(seconds=3))
    await hass.async_block_till_done(wait_background_tasks=True)
    assert (vto.compression, vto.frequency) == ("G.711A", 8000)
    assert hass.states.get(entity(hass, "sensor", "main_codec")).state == "G.711A/8000"
    assert hass.states.get(entity(hass, "sensor", "codec_reverts")).state == "0"
    # the sub stream gets sound in G.711A too, so a WebRTC preview is not silent
    assert (vto.sub_enabled, vto.sub_compression, vto.sub_frequency) == ("true", "G.711A", "8000")
    # and the sub stream's own RTSP description now really offers that sound
    assert hass.states.get(entity(hass, "sensor", "sub_stream_audio")).state == "PCMA/8000"

    # the real VTO went back to PCM on its own; the watchdog notices and fixes it
    vto.compression, vto.frequency = "PCM", 16000
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(seconds=40))
    await hass.async_block_till_done(wait_background_tasks=True)
    assert vto.compression == "G.711A"
    assert hass.states.get(entity(hass, "sensor", "codec_reverts")).state == "1"


async def test_keep_codec_switch_off_stops_watchdog(hass: HomeAssistant, vto: FakeVto) -> None:
    await setup_entry(hass, vto)
    await hass.services.async_call("switch", "turn_off", {"entity_id": entity(hass, "switch", "keep_codec")}, blocking=True)
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(seconds=40))
    await hass.async_block_till_done(wait_background_tasks=True)
    assert vto.compression == "PCM"


async def test_test_tone_button_is_heard(hass: HomeAssistant, vto: FakeVto) -> None:
    """Device starts in PCM (like the real one); the button must still be heard."""
    await setup_entry(hass, vto)
    assert vto.compression == "PCM"
    await hass.services.async_call("button", "press", {"entity_id": entity(hass, "button", "test_tone")}, blocking=True)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert vto.compression == "G.711A"
    talk = vto.talks[-1]
    assert talk.payload_type == 8
    heard = vto.heard_pcm(talk)
    assert len(heard) >= 3 * 8000 * 0.95
    assert abs(dominant_frequency(heard[:8000]) - 800) <= 10
    assert hass.states.get(entity(hass, "sensor", "talk_status")).state == "idle"
    assert hass.states.get(entity(hass, "sensor", "backchannel_format")).state == "PCMA/8000"
    assert vto.talk_holder is None


async def test_small_packet_tone(hass: HomeAssistant, vto: FakeVto) -> None:
    await setup_entry(hass, vto)
    await hass.services.async_call(
        DOMAIN, "play_test_tone", {"seconds": 1, "frequency": 1000, "packet_bytes": 160, "zero_timestamp": False}, blocking=True
    )
    talk = vto.talks[-1]
    assert all(len(p) == 160 for *_x, p in talk.packets)
    stamps = [ts for _s, ts, _m, _p in talk.packets]
    assert stamps[1] - stamps[0] == 160
    assert abs(dominant_frequency(vto.heard_pcm(talk)[:4000]) - 1000) <= 10


async def test_http_tone(hass: HomeAssistant, vto: FakeVto) -> None:
    await setup_entry(hass, vto)
    await hass.services.async_call(DOMAIN, "play_test_tone", {"seconds": 0.5, "transport": "http"}, blocking=True)
    content_type, data = vto.post_audio[-1]
    assert content_type == "Audio/G.711A"
    assert len(data) == 4000


async def test_fix_codec_service_response(hass: HomeAssistant, vto: FakeVto) -> None:
    await setup_entry(hass, vto)
    result = await hass.services.async_call(DOMAIN, "fix_codec", {}, blocking=True, return_response=True)
    assert result == {"changed": True, "main_codec": "G.711A/8000", "backchannel": "PCMA/8000"}


async def test_cancel_call_entity_is_pressed(hass: HomeAssistant, vto: FakeVto) -> None:
    assert await async_setup_component(hass, "input_button", {"input_button": {"hangup": {}}})
    before = hass.states.get("input_button.hangup").state
    await setup_entry(hass, vto, {CONF_CANCEL_CALL_ENTITY: "input_button.hangup"})
    await hass.services.async_call(DOMAIN, "play_test_tone", {"seconds": 0.5}, blocking=True)
    assert hass.states.get("input_button.hangup").state != before


async def test_cancel_call_pressed_once_per_answered_call(hass: HomeAssistant, vto: FakeVto) -> None:
    assert await async_setup_component(hass, "input_button", {"input_button": {"hangup": {}}})
    presses: list = []
    hass.bus.async_listen("call_service", lambda e: e.data.get("domain") == "input_button" and presses.append(1))
    device = (await setup_entry(hass, vto, {CONF_CANCEL_CALL_ENTITY: "input_button.hangup"})).runtime_data
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    device.call_action("answer", "card")
    await hass.services.async_call(DOMAIN, "play_test_tone", {"seconds": 0.5}, blocking=True)
    # the talk channel opens again during the same call (mic back on, a quick reply)
    await hass.services.async_call(DOMAIN, "play_test_tone", {"seconds": 0.5}, blocking=True)
    await hass.async_block_till_done()
    assert len(presses) == 1
    # the next call is hung up again
    device.call_action("hangup", "card")
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    await hass.services.async_call(DOMAIN, "play_test_tone", {"seconds": 0.5}, blocking=True)
    await hass.async_block_till_done()
    assert len(presses) == 2
    # nothing detected as ringing: still pressed, as before (setups without a ring source)
    device.call_action("dismiss", "card")
    await hass.services.async_call(DOMAIN, "play_test_tone", {"seconds": 0.5}, blocking=True)
    await hass.async_block_till_done()
    assert len(presses) == 3


async def test_busy_backchannel_reports_clear_error(hass: HomeAssistant, vto: FakeVto) -> None:
    await setup_entry(hass, vto)
    vto.set_codec("G.711A", 8000)
    other = BackchannelSession("127.0.0.1", vto.rtsp_port, "admin", "T3st@pass")
    await other.open()
    try:
        from homeassistant.exceptions import HomeAssistantError  # noqa: PLC0415

        with pytest.raises(HomeAssistantError, match="zajęty"):
            await hass.services.async_call(DOMAIN, "play_test_tone", {"seconds": 0.5}, blocking=True)
        assert hass.states.get(entity(hass, "sensor", "talk_status")).state == "error"
    finally:
        await other.close()


# ----------------------------------------------------------- websocket talk


async def test_sub_stream_fix_can_be_turned_off(hass: HomeAssistant, vto: FakeVto) -> None:
    await setup_entry(hass, vto, {"fix_sub_stream_audio": False})
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(seconds=3))
    await hass.async_block_till_done(wait_background_tasks=True)
    assert vto.compression == "G.711A"
    assert (vto.sub_enabled, vto.sub_compression) == ("false", "PCM")
    assert hass.states.get(entity(hass, "sensor", "sub_stream_audio")).state == "unknown"


async def test_sub_stream_audio_probe_reports_missing_sound(hass: HomeAssistant, vto: FakeVto) -> None:
    entry = await setup_entry(hass, vto, {"fix_sub_stream_audio": False})
    assert await entry.runtime_data.probe_sub_stream_audio() == "none"
    vto.sub_enabled, vto.sub_compression, vto.sub_frequency = "true", "PCM", "16000"
    assert await entry.runtime_data.probe_sub_stream_audio() == "L16/16000"


async def test_websocket_talk_end_to_end(hass: HomeAssistant, vto: FakeVto, hass_ws_client, hass_client) -> None:
    """Browser mic -> websocket binary frames -> HA -> RTSP backchannel -> door speaker."""
    await setup_entry(hass, vto)
    client = await hass_ws_client(hass)

    await client.send_json({"id": 1, "type": f"{DOMAIN}/list"})
    listed = await client.receive_json()
    assert listed["success"] and listed["result"][0]["host"] == "127.0.0.1"

    await client.send_json({"id": 2, "type": f"{DOMAIN}/talk"})
    result = await client.receive_json()
    assert result["success"], result
    ready = await client.receive_json()
    assert ready["event"]["event"] == "ready", ready
    assert ready["event"]["sample_rate"] == 8000
    assert ready["event"]["codec"] == "PCMA/8000"
    handler_id = ready["event"]["handler_id"]
    assert hass.states.get(entity(hass, "sensor", "talk_status")).state == "talking"

    # what the card sends: 20 ms of 16-bit LE PCM per frame, in real time
    pcm = tone_pcm16le(8000, 2.0, 600, beep_on=1, beep_off=0)
    frame = 320
    for i in range(0, len(pcm), frame):
        await client.send_bytes(bytes([handler_id]) + pcm[i : i + frame])
        await asyncio.sleep(0.02)

    stats = None
    for _ in range(5):
        msg = await asyncio.wait_for(client.receive_json(), 3)
        if msg.get("event", {}).get("event") == "stats":
            stats = msg["event"]
            break
    assert stats and stats["packets_sent"] > 0

    await client.send_json({"id": 3, "type": "unsubscribe_events", "subscription": 2})
    for _ in range(10):
        msg = await asyncio.wait_for(client.receive_json(), 3)
        if msg.get("id") == 3:
            break
    for _ in range(50):
        await asyncio.sleep(0.05)
        if vto.talk_holder is None:
            break
    await hass.async_block_till_done(wait_background_tasks=True)

    heard = vto.heard_pcm()
    assert len(heard) >= 8000 * 1.5
    assert abs(dominant_frequency(heard[2000:10000]) - 600) <= 10
    assert vto.talk_holder is None, "talk track must be released when the card stops"
    assert hass.states.get(entity(hass, "sensor", "talk_status")).state == "idle"

    # the card's "play back what went to the gate": exactly what was sent
    http = await hass_client()
    resp = await http.get("/api/dahua_vto_talk/last_talk.wav")
    assert resp.status == 200
    assert resp.headers["Content-Type"] == "audio/wav"
    body = await resp.read()
    import io, wave  # noqa: E401, PLC0415

    with wave.open(io.BytesIO(body)) as wav:
        assert wav.getframerate() == 8000
        frames = wav.readframes(wav.getnframes())
    assert frames == pcm
    samples = [int.from_bytes(frames[i : i + 2], "little", signed=True) for i in range(0, len(frames), 2)]
    assert abs(dominant_frequency(samples[2000:10000]) - 600) <= 10

    # HA's own view of the session, and the card's report, end up in sensors
    server = hass.states.get(entity(hass, "sensor", "talk_report")).attributes["home_assistant"]
    assert server["received_seconds"] == 2.0 and server["packets_sent"] > 0 and server["peak"] > 0.3
    assert server["gain_db"] == 0
    gain = hass.states.get(entity(hass, "number", "talk_gain"))
    assert gain is not None and float(gain.state) == 0
    await hass.services.async_call("number", "set_value", {"entity_id": gain.entity_id, "value": 9}, blocking=True)
    assert hass.config_entries.async_loaded_entries(DOMAIN)[0].runtime_data.talk_gain_db == 9
    preview = hass.states.get(entity(hass, "number", "preview_gain"))
    assert preview is not None and float(preview.state) == 0  # off by default: playback unchanged
    await hass.services.async_call("number", "set_value", {"entity_id": preview.entity_id, "value": 12}, blocking=True)
    assert float(hass.states.get(preview.entity_id).state) == 12
    await client.send_json(
        {"id": 10, "type": f"{DOMAIN}/client_report", "kind": "talk",
         "data": {"frames_sent": 100, "max_peak": 0.37, "seconds": 2.0, "ctx_rate": 48000, "worklet": True}}
    )
    assert (await client.receive_json())["success"]
    await hass.async_block_till_done()
    state = hass.states.get(entity(hass, "sensor", "talk_report"))
    assert state.state.startswith("OK: 2.0 s"), state.state
    assert state.attributes["browser"]["ctx_rate"] == 48000

    # the card says the mic gave pure silence -> the sensor says so
    await client.send_json(
        {"id": 11, "type": f"{DOMAIN}/client_report", "kind": "talk", "data": {"frames_sent": 250, "max_peak": 0}}
    )
    assert (await client.receive_json())["success"]
    await hass.async_block_till_done()
    assert hass.states.get(entity(hass, "sensor", "talk_report")).state == "microphone gave pure silence"

    await client.send_json(
        {"id": 12, "type": f"{DOMAIN}/client_report", "kind": "preview",
         "data": {"player": "MSE", "audio_track": False, "muted": False}}
    )
    assert (await client.receive_json())["success"]
    await hass.async_block_till_done()
    assert hass.states.get(entity(hass, "sensor", "preview_report")).state == "MSE • audio: no • muted: no"


async def test_websocket_talk_error_event(hass: HomeAssistant, vto: FakeVto, hass_ws_client) -> None:
    await setup_entry(hass, vto)
    vto.password = "changed-on-device"
    client = await hass_ws_client(hass)
    await client.send_json({"id": 5, "type": f"{DOMAIN}/talk"})
    assert (await client.receive_json())["success"]
    event = (await asyncio.wait_for(client.receive_json(), 5))["event"]
    assert event["event"] == "error"
    assert "hasło" in event["message"]


async def test_disconnect_releases_talk_track(hass: HomeAssistant, vto: FakeVto, hass_ws_client) -> None:
    await setup_entry(hass, vto)
    client = await hass_ws_client(hass)
    await client.send_json({"id": 7, "type": f"{DOMAIN}/talk"})
    await client.receive_json()
    ready = await client.receive_json()
    assert ready["event"]["event"] == "ready"
    assert vto.talk_holder is not None
    await client.close()
    for _ in range(60):
        await asyncio.sleep(0.05)
        await hass.async_block_till_done(wait_background_tasks=True)
        if vto.talk_holder is None:
            break
    assert vto.talk_holder is None


async def test_unload(hass: HomeAssistant, vto: FakeVto) -> None:
    entry = await setup_entry(hass, vto)
    assert await hass.config_entries.async_unload(entry.entry_id)
    await hass.async_block_till_done(wait_background_tasks=True)


async def test_restore_codec_after_talk(hass: HomeAssistant, vto: FakeVto) -> None:
    from custom_components.dahua_vto_talk.const import CONF_RESTORE_CODEC  # noqa: PLC0415

    await setup_entry(hass, vto, {CONF_RESTORE_CODEC: True})
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(seconds=40))
    await hass.async_block_till_done(wait_background_tasks=True)
    assert vto.compression == "PCM", "watchdog must stay away in restore mode"
    await hass.services.async_call(DOMAIN, "play_test_tone", {"seconds": 0.5}, blocking=True)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert vto.talks[-1].payload_type == 8  # talked in G.711A...
    assert abs(dominant_frequency(vto.heard_pcm()) - 800) <= 10
    assert (vto.compression, vto.frequency) == ("PCM", 16000)  # ...and gave DMSS its PCM back


async def test_diagnostics(hass: HomeAssistant, vto: FakeVto) -> None:
    from custom_components.dahua_vto_talk.diagnostics import async_get_config_entry_diagnostics  # noqa: PLC0415

    entry = await setup_entry(hass, vto)
    diag = await async_get_config_entry_diagnostics(hass, entry)
    assert diag["entry"]["password"] == "**REDACTED**"
    assert diag["rtsp_describe"]["backchannel"] in ("L16/16000", "PCMA/8000")
    assert diag["rtsp_describe"]["medias"][3]["control"] == "trackID=5"
    assert "table.Encode[0].MainFormat[0].Audio.Compression" in diag["encode_audio"]


# ----------------------------------------------------------- call popup


async def test_ring_entity_drives_call_state_and_popup_events(hass: HomeAssistant, vto: FakeVto, hass_ws_client) -> None:
    hass.states.async_set("binary_sensor.vto_button", "off")
    await setup_entry(hass, vto, {"ring_entity": "binary_sensor.vto_button", "ring_timeout": 30})
    client = await hass_ws_client(hass)
    await client.send_json({"id": 1, "type": f"{DOMAIN}/subscribe_calls"})
    assert (await client.receive_json())["success"]
    first = await client.receive_json()
    assert first["event"]["state"] == "idle"
    call = entity(hass, "sensor", "call_state")
    assert hass.states.get(call).state == "idle"

    # doorbell pressed -> every open screen hears "ringing"
    hass.states.async_set("binary_sensor.vto_button", "on")
    await hass.async_block_till_done()
    ev = await client.receive_json()
    assert ev["event"]["state"] == "ringing" and ev["event"]["source"] == "entity:binary_sensor.vto_button"
    assert hass.states.get(call).state == "ringing"

    # answered on the iPad -> the others are told who took it
    await client.send_json({"id": 2, "type": f"{DOMAIN}/call_action", "action": "answer", "client": "ipad-1"})
    ev = await client.receive_json()
    assert ev["event"]["state"] == "answered" and ev["event"]["by"] == "ipad-1"
    assert (await client.receive_json())["success"]
    # a second press while talking does not pop up again
    hass.states.async_set("binary_sensor.vto_button", "off")
    hass.states.async_set("binary_sensor.vto_button", "on")
    await hass.async_block_till_done()
    assert hass.states.get(call).state == "answered"

    await client.send_json({"id": 3, "type": f"{DOMAIN}/call_action", "action": "hangup", "client": "ipad-1"})
    ev = await client.receive_json()
    assert ev["event"]["state"] == "idle"
    assert (await client.receive_json())["success"]
    assert hass.states.get(call).state == "idle"


async def test_answered_call_ends_when_the_answering_page_leaves(hass: HomeAssistant, vto: FakeVto, hass_ws_client) -> None:
    """Answered on a phone that then closed the page (or switched the app to
    another address): nobody presses "Hang up", yet the next ring must ring."""
    await setup_entry(hass, vto)
    call = entity(hass, "sensor", "call_state")

    async def page(client_id: str):
        ws = await hass_ws_client(hass)
        await ws.send_json({"id": 1, "type": f"{DOMAIN}/subscribe_calls", "client": client_id})
        assert (await ws.receive_json())["success"]
        await ws.receive_json()  # current state
        return ws

    phone = await page("phone-1")
    wall = await page("wall-1")
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    await phone.send_json({"id": 2, "type": f"{DOMAIN}/call_action", "action": "answer", "client": "phone-1"})
    while (await phone.receive_json()).get("id") != 2:
        pass
    assert hass.states.get(call).state == "answered"

    # another page leaving changes nothing
    await wall.close()
    await hass.async_block_till_done()
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(seconds=40))
    await hass.async_block_till_done()
    assert hass.states.get(call).state == "answered"

    # the phone drops its connection but comes back (Wi-Fi blip): still answered
    await phone.close()
    await hass.async_block_till_done()
    phone = await page("phone-1")
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(seconds=80))
    await hass.async_block_till_done()
    assert hass.states.get(call).state == "answered"

    # gone for good: the call ends after the grace time and the next ring rings
    await phone.close()
    await hass.async_block_till_done()
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(seconds=10))
    await hass.async_block_till_done()
    assert hass.states.get(call).state == "answered"  # still within the grace time
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(seconds=31))
    await hass.async_block_till_done()
    assert hass.states.get(call).state == "idle"
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    assert hass.states.get(call).state == "ringing"


async def test_ring_times_out_and_services(hass: HomeAssistant, vto: FakeVto) -> None:
    await setup_entry(hass, vto, {"ring_timeout": 20})
    call = entity(hass, "sensor", "call_state")
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    assert hass.states.get(call).state == "ringing"
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(seconds=25))
    await hass.async_block_till_done()
    assert hass.states.get(call).state == "idle"

    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    await hass.services.async_call(DOMAIN, "dismiss", {}, blocking=True)
    assert hass.states.get(call).state == "idle"


async def test_event_entity_rings_on_new_event_only(hass: HomeAssistant, vto: FakeVto) -> None:
    hass.states.async_set("event.vto_doorbell", "2026-11-18T10:00:00+00:00")
    await setup_entry(hass, vto, {"ring_entity": "event.vto_doorbell"})
    call = entity(hass, "sensor", "call_state")
    hass.states.async_set("event.vto_doorbell", "unavailable")
    hass.states.async_set("event.vto_doorbell", "2026-11-18T10:00:00+00:00")  # back after a restart: no ring
    await hass.async_block_till_done()
    assert hass.states.get(call).state == "idle"
    hass.states.async_set("event.vto_doorbell", "2026-11-18T10:05:00+00:00")
    await hass.async_block_till_done()
    assert hass.states.get(call).state == "ringing"


async def test_popup_subscription_survives_reload_and_late_setup(hass: HomeAssistant, vto: FakeVto, hass_ws_client) -> None:
    """A wall-panel page stays open for days: changing the options (entry
    reload) or a restart must not leave it deaf to the doorbell."""
    entry = await setup_entry(hass, vto)
    client = await hass_ws_client(hass)
    await client.send_json({"id": 1, "type": f"{DOMAIN}/subscribe_calls"})
    assert (await client.receive_json())["success"]
    assert (await client.receive_json())["event"]["state"] == "idle"

    # options changed -> entry reloaded -> a new device object
    assert await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done()
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    for _ in range(5):
        ev = await asyncio.wait_for(client.receive_json(), 3)
        if ev["event"]["state"] == "ringing":
            break
    assert ev["event"]["state"] == "ringing", "the open page must still hear the doorbell"



async def test_old_cards_no_longer_get_the_ring(hass: HomeAssistant, vto: FakeVto, hass_ws_client) -> None:
    """Cards from 0.2.x rang on every device; their subscription is refused."""
    await setup_entry(hass, vto)
    client = await hass_ws_client(hass)
    await client.send_json({"id": 1, "type": f"{DOMAIN}/subscribe_call"})
    res = await client.receive_json()
    assert not res["success"] and res["error"]["code"] == "unknown_command"



def test_card_version_matches_manifest():
    """The card reports its version in diagnostics; keep it in step with the integration."""
    import json
    import re
    from pathlib import Path

    root = Path(__file__).resolve().parents[1] / "custom_components" / "dahua_vto_talk"
    manifest = json.loads((root / "manifest.json").read_text())["version"]
    card = (root / "frontend" / "dahua-vto-talk-card.js").read_text()
    assert re.search(r'const CARD_VERSION = "([^"]+)"', card).group(1) == manifest
    # const.VERSION drives the card URL (?v=) and the device sw_version
    const = (root / "const.py").read_text()
    assert re.search(r'^VERSION = "([^"]+)"', const, re.M).group(1) == manifest



async def test_config_flow_http_refused_but_rtsp_ok(hass: HomeAssistant, vto: FakeVto) -> None:
    """Seen on VTO2211G-WP-S2 fw 4.800: RTSP takes the login, the HTTP API does not."""
    vto.http_password = "something-else"
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    result = await hass.config_entries.flow.async_configure(result["flow_id"], entry_data(vto))
    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {"base": "http_auth"}


async def test_http_api_sha256_only_firmware(hass: HomeAssistant, vto: FakeVto, caplog) -> None:
    """VTO 4.800: offers MD5 and SHA-256 but takes only SHA-256; a refused digest gets a bare 401."""
    vto.http_sha256_only = True
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    result = await hass.config_entries.flow.async_configure(result["flow_id"], entry_data(vto))
    assert result["type"] is FlowResultType.CREATE_ENTRY, result.get("errors")
    await hass.async_block_till_done()
    device = hass.config_entries.async_entries(DOMAIN)[0].runtime_data
    await device.http.get_config("Encode")
    before = vto.http_401s
    # the integration remembers SHA-256: further requests do not go through MD5 again
    await device.http.get_config("Encode")
    await device.http.get_config("Encode")
    assert vto.http_401s == before
    assert "refused with 401" not in caplog.text


async def test_http_wrong_password_logs_the_offer(hass: HomeAssistant, vto: FakeVto, caplog) -> None:
    vto.http_sha256_only = True
    vto.http_password = "something-else"
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    result = await hass.config_entries.flow.async_configure(result["flow_id"], entry_data(vto))
    assert result["errors"] == {"base": "http_auth"}
    assert "algorithm=SHA-256" in caplog.text and "tried: ['MD5', 'SHA-256']" in caplog.text
    assert "nonce" not in caplog.text.split("refused with 401")[1].split("\n")[0]


async def test_separate_onvif_login(hass: HomeAssistant, vto: FakeVto) -> None:
    """VTO 4.800: web account for the HTTP API, a different ONVIF user for the talk channel."""
    vto.http_password = "WebPass1"
    vto.onvif_users = {"ha": "OnvifPass2", "admin": "old-onvif-admin"}
    data = entry_data(vto, password="WebPass1")

    # one login only: the talk channel refuses admin -> clear hint about ONVIF
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    result = await hass.config_entries.flow.async_configure(result["flow_id"], data)
    assert result["errors"] == {"base": "onvif_auth"}

    # a wrong ONVIF password gets its own message
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {**data, "onvif_username": "ha", "onvif_password": "nope"}
    )
    assert result["errors"] == {"base": "invalid_onvif_auth"}

    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {**data, "onvif_username": " ha ", "onvif_password": "OnvifPass2"}
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY, result.get("errors")
    assert result["data"]["onvif_username"] == "ha"
    await hass.async_block_till_done()
    entry = hass.config_entries.async_entries(DOMAIN)[0]
    device = entry.runtime_data
    assert (device.rtsp_username, device.username) == ("ha", "admin")
    # talking goes through the ONVIF user, codec keeping through the web account
    await hass.services.async_call(DOMAIN, "play_test_tone", {"seconds": 0.5}, blocking=True)
    assert vto.talks and len(vto.talks[-1].packets) > 0
    assert (await device.http.get_config("Encode"))


async def test_old_entries_without_onvif_fields_keep_working(hass: HomeAssistant, vto: FakeVto) -> None:
    """Entries made before 0.4.2 have no ONVIF keys: the main login is used for RTSP, as before."""
    entry = await setup_entry(hass, vto)
    assert "onvif_username" not in entry.data
    device = entry.runtime_data
    assert (device.rtsp_username, device.rtsp_password) == (device.username, device.password)
    await hass.services.async_call(DOMAIN, "play_test_tone", {"seconds": 0.5}, blocking=True)
    assert vto.talks and len(vto.talks[-1].packets) > 0


async def test_without_http_api(hass: HomeAssistant, vto: FakeVto, tmp_path) -> None:
    """Firmware that refuses the HTTP API: talking only, not one HTTP request."""
    hass.config.media_dirs = {"local": str(tmp_path)}
    vto.http_password = "the-api-never-takes-it"
    vto.compression, vto.frequency = "G.711A", 8000  # set by hand on the door station
    data = entry_data(vto)
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    result = await hass.config_entries.flow.async_configure(result["flow_id"], data)
    assert result["errors"] == {"base": "http_auth"}
    before = vto.http_401s
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {**data, "no_http_api": True})
    assert result["type"] is FlowResultType.CREATE_ENTRY, result.get("errors")
    assert result["data"]["no_http_api"] is True
    await hass.async_block_till_done()
    device = hass.config_entries.async_entries(DOMAIN)[0].runtime_data
    assert device.http.disabled
    await device._watchdog()  # noqa: SLF001 - does nothing without the API
    await hass.services.async_call(DOMAIN, "play_test_tone", {"seconds": 0.5}, blocking=True)
    assert vto.talks and len(vto.talks[-1].packets) > 0
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    await hass.async_block_till_done(wait_background_tasks=True)
    from homeassistant.helpers import entity_registry as er  # noqa: PLC0415

    entry = hass.config_entries.async_entries(DOMAIN)[0]
    ring_id = next(e.entity_id for e in er.async_entries_for_config_entry(er.async_get(hass), entry.entry_id)
                   if e.translation_key == "last_ring")
    last = hass.states.get(ring_id)
    assert last.attributes["outcome"] == "missed" and last.attributes["image"] is None
    assert vto.http_401s == before and vto.snapshots == 0  # never asked the API


async def test_old_entries_keep_the_http_api(hass: HomeAssistant, vto: FakeVto) -> None:
    entry = await setup_entry(hass, vto)
    assert "no_http_api" not in entry.data
    assert not entry.runtime_data.http.disabled
    assert await entry.runtime_data.http.get_config("Encode")


async def test_backchannel_offering_aac_first(hass: HomeAssistant, vto: FakeVto) -> None:
    """VTO2111D-P-S3: AAC listed first on the talk line, G.711A further down -> talk in PCMA."""
    vto.backchannel_offer = [(97, "MPEG4-GENERIC/16000"), (8, "PCMA/8000")]
    await setup_entry(hass, vto)
    await hass.services.async_call(DOMAIN, "play_test_tone", {"seconds": 0.5}, blocking=True)
    talk = vto.talks[-1]
    assert talk.sent_payload_types == {8} and len(talk.packets) > 0


async def test_backchannel_only_aac_gives_a_clear_error(hass: HomeAssistant, vto: FakeVto) -> None:
    from homeassistant.exceptions import HomeAssistantError  # noqa: PLC0415

    vto.backchannel_offer = [(97, "MPEG4-GENERIC/16000")]
    await setup_entry(hass, vto)
    with pytest.raises(HomeAssistantError, match="only takes MPEG4-GENERIC/16000"):
        await hass.services.async_call(DOMAIN, "play_test_tone", {"seconds": 0.5}, blocking=True)


async def test_single_use_nonces(hass: HomeAssistant, vto: FakeVto) -> None:
    """Dahua nonces work for one request; the next one gets stale=TRUE -> retry, never 'wrong password'.

    0.4.1-0.4.6 treated that as a refusal: config flow failed on the second request
    (VTO2111D-P-S3) and the codec watchdog's setConfig after getConfig (VTO2202F).
    """
    vto.http_single_use_nonce = True
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    result = await hass.config_entries.flow.async_configure(result["flow_id"], entry_data(vto))
    assert result["type"] is FlowResultType.CREATE_ENTRY, result.get("errors")
    await hass.async_block_till_done()
    device = hass.config_entries.async_entries(DOMAIN)[0].runtime_data
    vto.set_codec("PCM", 16000)
    await device.ensure_codec()  # getConfig then setConfig, back to back
    assert vto.compression == "G.711A"
    for _ in range(3):
        assert await device.http.get_config("Encode")
    assert vto.http_stale_answers > 0  # the case really happened


async def test_reply_language_select(hass: HomeAssistant, vto: FakeVto) -> None:
    """The quick replies' language lives in the integration, for a technical dashboard."""
    hass.config.language = "en"
    entry = await setup_entry(hass, vto)
    sel = entity(hass, "select", "reply_language")
    state = hass.states.get(sel)
    assert state.state == "en"  # follows the HA language on first start
    assert state.attributes["options"] == ["pl", "en", "de", "es", "it"]
    await hass.services.async_call("select", "select_option", {"entity_id": sel, "option": "de"}, blocking=True)
    assert hass.states.get(sel).state == "de"
    assert entry.runtime_data.reply_language == "de"


async def test_courier_autopilot(hass: HomeAssistant, vto: FakeVto, monkeypatch) -> None:
    """Switch on: a ring is answered with "leave the parcel at the door"; never opens the gate."""
    from custom_components.dahua_vto_talk import device as dev  # noqa: PLC0415

    monkeypatch.setattr(dev, "COURIER_AUTO_DELAY", 0)
    hass.config.language = "pl"  # the message language follows the select, which starts at the HA language
    entry = await setup_entry(hass, vto)
    device = entry.runtime_data
    played: list[str] = []

    async def fake_play(media: str) -> None:
        played.append(media)

    monkeypatch.setattr(device, "play_media", fake_play)
    monkeypatch.setattr(device, "_courier_engine", lambda lang: ("tts.google_translate_pl_pl", "pl"))

    # off: a ring stays a ring
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert played == []
    await hass.services.async_call(DOMAIN, "dismiss", {}, blocking=True)

    sw = entity(hass, "switch", "courier_auto")
    await hass.services.async_call("switch", "turn_on", {"entity_id": sw}, blocking=True)
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert len(played) == 1
    assert played[0].startswith("media-source://tts/tts.google_translate_pl_pl?message=")
    assert played[0].endswith("&language=pl")
    assert "paczk" in __import__("urllib.parse").parse.unquote(played[0])
    assert hass.states.get(sw).attributes["last_answered"]
    await hass.services.async_call(DOMAIN, "dismiss", {}, blocking=True)

    # someone answered before the message: stay quiet
    monkeypatch.setattr(dev, "COURIER_AUTO_DELAY", 0.2)
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    device.call_action("answer", "tablet")
    await hass.async_block_till_done(wait_background_tasks=True)
    assert len(played) == 1


# ------------------------------------------------ ring extras (0.4.0)


def _capture(hass: HomeAssistant, domain: str, service: str) -> list:
    calls: list = []

    async def handler(call) -> None:
        calls.append(dict(call.data))

    hass.services.async_register(domain, service, handler)
    return calls


async def test_ring_without_options_keeps_old_behaviour(hass: HomeAssistant, vto: FakeVto, tmp_path) -> None:
    """Nothing set: no extra switches, no notifications; the history still records the ring."""
    from homeassistant.helpers import entity_registry as er  # noqa: PLC0415

    hass.config.media_dirs = {"local": str(tmp_path)}
    entry = await setup_entry(hass, vto)
    reg = er.async_get(hass)
    for key in ("notify_phone", "announce"):
        assert reg.async_get_entity_id("switch", DOMAIN, f"{SERIAL}_{key}") is None
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    await hass.async_block_till_done(wait_background_tasks=True)
    state = hass.states.get(entity(hass, "sensor", "last_ring"))
    assert state.state not in ("unknown", "unavailable")
    assert state.attributes["outcome"] == "missed"
    assert state.attributes["image"].startswith(f"/media/local/dahua_vto_talk/{SERIAL.lower()}/")
    assert vto.snapshots == 1
    files = list((tmp_path / "dahua_vto_talk").rglob("*.jpg"))
    assert len(files) == 1 and files[0].read_bytes().startswith(b"\xff\xd8")
    assert entry.runtime_data.call_state == "ringing"


async def test_ring_notification_and_reply_from_phone(hass: HomeAssistant, vto: FakeVto, tmp_path, monkeypatch) -> None:
    hass.config.media_dirs = {"local": str(tmp_path)}
    hass.config.language = "pl"
    notes = _capture(hass, "notify", "mobile_app_telefon")
    unlocks = _capture(hass, "lock", "unlock")
    entry = await setup_entry(
        hass,
        vto,
        {"notify_services": ["notify.mobile_app_telefon"], "open_door_entity": "lock.furtka"},
    )
    device = entry.runtime_data
    played: list[str] = []

    async def fake_play(media: str) -> None:
        played.append(media)

    monkeypatch.setattr(device, "play_media", fake_play)
    monkeypatch.setattr(device, "_courier_engine", lambda lang: ("tts.google_translate_pl_pl", "pl"))
    assert hass.states.get(entity(hass, "switch", "notify_phone")).state == "on"

    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert len(notes) == 1
    note = notes[0]
    assert note["title"] == "VTO2202F"
    assert note["message"].startswith("Ktoś dzwoni do furtki")
    assert note["data"]["image"].startswith("/media/local/dahua_vto_talk/")
    actions = note["data"]["actions"]
    assert [a["title"] for a in actions] == ["Wpuść kuriera", "Zostaw pod drzwiami", "Zaraz schodzę", "Otwórz furtkę"]
    assert actions[0]["authenticationRequired"] is True and "authenticationRequired" not in actions[1]

    # pressing again while it rings: same visitor, no second notification
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert len(notes) == 1 and len(device.extras.history) == 1

    # "let the courier in" from the lock screen: gate opens, message plays, popup closes
    hass.bus.async_fire("mobile_app_notification_action", {"action": actions[0]["action"]})
    await hass.async_block_till_done(wait_background_tasks=True)
    assert unlocks == [{"entity_id": "lock.furtka"}]
    assert len(played) == 1 and "paczk" in __import__("urllib.parse").parse.unquote(played[0])
    assert device.call_state == "idle"
    state = hass.states.get(entity(hass, "sensor", "last_ring"))
    assert state.attributes["outcome"] == "courier"
    assert state.attributes["history"][0]["by"] == "phone"

    # another door station's button does nothing here
    hass.bus.async_fire("mobile_app_notification_action", {"action": "DVTO_OPEN_someotherentry"})
    await hass.async_block_till_done(wait_background_tasks=True)
    assert len(unlocks) == 1

    # answered at home: the notification goes away on the phones
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    await hass.async_block_till_done(wait_background_tasks=True)
    device.call_action("answer", "tablet")
    await hass.async_block_till_done(wait_background_tasks=True)
    assert notes[-1] == {"message": "clear_notification", "data": {"tag": f"dahua_vto_talk_{entry.entry_id}"}}
    assert hass.states.get(entity(hass, "sensor", "last_ring")).attributes["outcome"] == "answered"
    device.call_action("hangup", "tablet")

    # switched off (e.g. at night): no notification
    await hass.services.async_call("switch", "turn_off", {"entity_id": entity(hass, "switch", "notify_phone")}, blocking=True)
    count = len(notes)
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert len(notes) == count


async def test_notification_without_gate_has_no_open_buttons(hass: HomeAssistant, vto: FakeVto, tmp_path) -> None:
    hass.config.media_dirs = {"local": str(tmp_path)}
    hass.config.language = "en"
    notes = _capture(hass, "notify", "mobile_app_x")
    await setup_entry(hass, vto, {"notify_services": ["notify.mobile_app_x"]})
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert [a["title"] for a in notes[0]["data"]["actions"]] == ["Leave at the door", "Coming down"]
    # nothing set: tapping the notification opens the app as before
    assert "clickAction" not in notes[0]["data"] and "url" not in notes[0]["data"]


async def test_notification_opens_the_doorbell_view(hass: HomeAssistant, vto: FakeVto, tmp_path) -> None:
    hass.config.media_dirs = {"local": str(tmp_path)}
    notes = _capture(hass, "notify", "mobile_app_x")
    await setup_entry(hass, vto, {"notify_services": ["notify.mobile_app_x"], "notify_open_view": " lovelace/domofon "})
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert notes[0]["data"]["clickAction"] == "/lovelace/domofon"
    assert notes[0]["data"]["url"] == "/lovelace/domofon"


async def test_loud_ring_notification(hass: HomeAssistant, vto: FakeVto, tmp_path) -> None:
    hass.config.media_dirs = {"local": str(tmp_path)}
    notes = _capture(hass, "notify", "mobile_app_x")
    await setup_entry(hass, vto, {"notify_services": ["notify.mobile_app_x"], "loud_ring": True})
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    await hass.async_block_till_done(wait_background_tasks=True)
    data = notes[0]["data"]
    assert data["push"] == {"interruption-level": "critical", "sound": {"name": "default", "critical": 1, "volume": 1.0}}
    assert data["channel"] == "alarm_stream" and data["sticky"] == "true"
    assert data["ttl"] == 0 and data["priority"] == "high" and len(data["actions"]) >= 2


async def test_quiet_ring_notification_by_default(hass: HomeAssistant, vto: FakeVto, tmp_path) -> None:
    hass.config.media_dirs = {"local": str(tmp_path)}
    notes = _capture(hass, "notify", "mobile_app_x")
    await setup_entry(hass, vto, {"notify_services": ["notify.mobile_app_x"]})
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    await hass.async_block_till_done(wait_background_tasks=True)
    data = notes[0]["data"]
    assert data["push"] == {"interruption-level": "time-sensitive"}
    assert data["channel"] != "alarm_stream" and "sticky" not in data


def test_notify_open_view_paths() -> None:
    from custom_components.dahua_vto_talk.ring_extras import notify_open_view  # noqa: PLC0415

    assert notify_open_view(None) == ""
    assert notify_open_view("") == ""
    assert notify_open_view("/lovelace/x") == "/lovelace/x"
    assert notify_open_view("dashboard-door/0") == "/dashboard-door/0"
    assert notify_open_view("https://example.org/x") == "https://example.org/x"


async def test_photo_by_hand_goes_to_the_ring(hass: HomeAssistant, vto: FakeVto, tmp_path) -> None:
    hass.config.media_dirs = {"local": str(tmp_path)}
    entry = await setup_entry(hass, vto)
    extras = entry.runtime_data.extras
    events: list = []
    hass.bus.async_listen("dahua_vto_talk_snapshot", lambda e: events.append(e.data))

    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    await hass.async_block_till_done(wait_background_tasks=True)
    first = await hass.services.async_call(DOMAIN, "snapshot", {"by": "card"}, blocking=True, return_response=True)
    await hass.services.async_call(DOMAIN, "snapshot", {}, blocking=True)
    await hass.async_block_till_done()
    assert first["image"].startswith(f"/media/local/dahua_vto_talk/{SERIAL.lower()}/")
    assert first["image"].endswith("-photo.jpg")
    assert first["ring"] == extras.history[0]["time"]
    assert len(extras.history) == 1 and len(extras.history[0]["photos"]) == 2
    state = hass.states.get(entity(hass, "sensor", "last_ring"))
    assert state.attributes["history"][0]["photos"][0] == first["image"]
    assert events[0]["by"] == "card" and events[0]["entry_id"] == entry.entry_id
    assert vto.snapshots == 3
    assert len(list((tmp_path / "dahua_vto_talk").rglob("*.jpg"))) == 3

    # long after the ring: the picture is kept, but no ring gets it
    await hass.services.async_call(DOMAIN, "dismiss", {}, blocking=True)
    extras.history[0]["time"] = "2020-01-01T00:00:00+00:00"
    late = await hass.services.async_call(DOMAIN, "snapshot", {}, blocking=True, return_response=True)
    assert late["ring"] is None and len(extras.history[0]["photos"]) == 2

    # clearing the history removes the ring's pictures too
    await hass.services.async_call(DOMAIN, "clear_history", {}, blocking=True)
    assert len(list((tmp_path / "dahua_vto_talk").rglob("*.jpg"))) == 1


async def test_photo_by_hand_with_ring_pictures_off(hass: HomeAssistant, vto: FakeVto, tmp_path) -> None:
    hass.config.media_dirs = {"local": str(tmp_path)}
    entry = await setup_entry(hass, vto, {"ring_snapshots": False})
    extras = entry.runtime_data.extras
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert extras.history[0]["image"] is None and vto.snapshots == 0
    result = await hass.services.async_call(DOMAIN, "snapshot", {}, blocking=True, return_response=True)
    # asked for by hand, so it is taken anyway and becomes the ring's picture
    assert extras.history[0]["image"] and extras.history[0].get("photos") == []
    assert result["image"].endswith(extras.history[0]["image"])


async def test_photo_by_hand_without_http_api(hass: HomeAssistant, vto: FakeVto, tmp_path) -> None:
    from homeassistant.exceptions import ServiceValidationError  # noqa: PLC0415

    hass.config.media_dirs = {"local": str(tmp_path)}
    entry = MockConfigEntry(
        domain=DOMAIN, data={**entry_data(vto), "no_http_api": True}, unique_id=SERIAL, title="VTO2202F"
    )
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done(wait_background_tasks=True)
    with pytest.raises(ServiceValidationError):
        await hass.services.async_call(DOMAIN, "snapshot", {}, blocking=True)


async def test_reply_without_tts_does_not_open_the_gate(hass: HomeAssistant, vto: FakeVto, monkeypatch) -> None:
    from homeassistant.exceptions import HomeAssistantError  # noqa: PLC0415

    unlocks = _capture(hass, "lock", "unlock")
    entry = await setup_entry(hass, vto, {"open_door_entity": "lock.furtka"})
    monkeypatch.setattr(entry.runtime_data, "_courier_engine", lambda lang: (None, None))
    with pytest.raises(HomeAssistantError):
        await hass.services.async_call(DOMAIN, "reply", {"reply": "courier"}, blocking=True)
    assert unlocks == []
    await hass.services.async_call(DOMAIN, "reply", {"reply": "open"}, blocking=True)
    assert unlocks == [{"entity_id": "lock.furtka"}]


async def test_ring_announced_on_speakers(hass: HomeAssistant, vto: FakeVto, monkeypatch) -> None:
    from homeassistant.components.media_player import MediaPlayerEntityFeature  # noqa: PLC0415

    hass.config.language = "pl"
    plays = _capture(hass, "media_player", "play_media")
    hass.states.async_set("media_player.salon", "idle", {"supported_features": int(MediaPlayerEntityFeature.MEDIA_ANNOUNCE)})
    hass.states.async_set("media_player.kuchnia", "idle", {"supported_features": 0})
    hass.states.async_set("media_player.garaz", "unavailable", {})
    entry = await setup_entry(
        hass, vto, {"announce_players": ["media_player.salon", "media_player.kuchnia", "media_player.garaz"]}
    )
    monkeypatch.setattr(entry.runtime_data, "_courier_engine", lambda lang: ("tts.google_translate_pl_pl", "pl"))
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert [p["entity_id"] for p in plays] == ["media_player.salon", "media_player.kuchnia"]
    assert plays[0]["announce"] is True and "announce" not in plays[1]
    assert "Kto%C5%9B%20dzwoni" in plays[0]["media_content_id"]

    await hass.services.async_call("switch", "turn_off", {"entity_id": entity(hass, "switch", "announce")}, blocking=True)
    await hass.services.async_call(DOMAIN, "dismiss", {}, blocking=True)
    await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert len(plays) == 2


async def test_history_keeps_the_last_rings_and_their_pictures(hass: HomeAssistant, vto: FakeVto, tmp_path, monkeypatch) -> None:
    from custom_components.dahua_vto_talk import ring_extras  # noqa: PLC0415

    monkeypatch.setattr(ring_extras, "HISTORY_MAX", 2)
    hass.config.media_dirs = {"local": str(tmp_path)}
    entry = await setup_entry(hass, vto)
    extras = entry.runtime_data.extras
    stamps = iter(["2026-12-01T10:00:00+00:00", "2026-12-01T11:00:00+00:00", "2026-12-01T12:00:00+00:00"])
    for _ in range(3):
        monkeypatch.setattr(ring_extras.dt_util, "utcnow", lambda t=next(stamps): ring_extras.dt_util.parse_datetime(t))
        await hass.services.async_call(DOMAIN, "ring", {}, blocking=True)
        await hass.async_block_till_done(wait_background_tasks=True)
        await hass.services.async_call(DOMAIN, "dismiss", {}, blocking=True)
    assert [r["time"][11:13] for r in extras.history] == ["12", "11"]
    names = sorted(p.name for p in (tmp_path / "dahua_vto_talk").rglob("*.jpg"))
    assert len(names) == 2
    await hass.services.async_call(DOMAIN, "clear_history", {}, blocking=True)
    assert extras.history == [] and not list((tmp_path / "dahua_vto_talk").rglob("*.jpg"))


async def _redirect_server(target_base: str):
    """A port-80 stand-in that answers everything with "Auto Redirect to HTTPS"."""
    from aiohttp import web  # noqa: PLC0415

    async def handler(request: web.Request) -> web.Response:
        raise web.HTTPFound(target_base + request.path_qs)

    app = web.Application()
    app.router.add_route("*", "/{tail:.*}", handler)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    return runner, site._server.sockets[0].getsockname()[1]  # noqa: SLF001


def _self_signed(tmp_path):
    import datetime as dt  # noqa: PLC0415
    import ssl  # noqa: PLC0415

    from cryptography import x509  # noqa: PLC0415
    from cryptography.hazmat.primitives import hashes, serialization  # noqa: PLC0415
    from cryptography.hazmat.primitives.asymmetric import ec  # noqa: PLC0415
    from cryptography.x509.oid import NameOID  # noqa: PLC0415

    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "vto")])
    now = dt.datetime.now(dt.UTC)
    cert = (
        x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
        .serial_number(1).not_valid_before(now).not_valid_after(now + dt.timedelta(days=1))
        .sign(key, hashes.SHA256())
    )
    (tmp_path / "c.pem").write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    (tmp_path / "k.pem").write_bytes(
        key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
    )
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(tmp_path / "c.pem", tmp_path / "k.pem")
    return ctx


async def test_http_api_redirected_to_https(hass: HomeAssistant, vto: FakeVto, tmp_path) -> None:
    """VTO2211G-WP "Auto Redirect to HTTPS": port 80 redirects to 443 (issue #3)."""
    from aiohttp import web  # noqa: PLC0415

    tls = web.TCPSite(vto.http_runner, "127.0.0.1", 0, ssl_context=_self_signed(tmp_path))
    await tls.start()
    tls_port = tls._server.sockets[0].getsockname()[1]  # noqa: SLF001
    redirect, redirect_port = await _redirect_server(f"https://127.0.0.1:{tls_port}")
    try:
        data = {**entry_data(vto), CONF_HTTP_PORT: redirect_port}
        result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
        result = await hass.config_entries.flow.async_configure(result["flow_id"], data)
        assert result["type"] is FlowResultType.CREATE_ENTRY, result.get("errors")
        await hass.async_block_till_done()
        device = hass.config_entries.async_entries(DOMAIN)[0].runtime_data
        vto.set_codec("PCM", 16000)
        await device.ensure_codec()
        assert vto.compression == "G.711A"
        assert device.http._base == f"https://127.0.0.1:{tls_port}"  # noqa: SLF001 - remembered
    finally:
        await redirect.cleanup()


def test_port_443_means_https() -> None:
    from custom_components.dahua_vto_talk.vto.http_api import DahuaHttp, legacy_ssl_context  # noqa: PLC0415

    http = DahuaHttp(None, "10.0.0.2", 443, "u", "p")
    assert http._base == "https://10.0.0.2:443"  # noqa: SLF001
    assert http._ssl is legacy_ssl_context()  # noqa: SLF001
    assert DahuaHttp(None, "10.0.0.2", 80, "u", "p")._ssl is False  # noqa: SLF001
