"""Runtime object for one door station: codec keeping and talk sessions."""

from __future__ import annotations

import asyncio
import contextlib
import logging
from urllib.parse import quote
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import CONF_HOST, CONF_PASSWORD, CONF_USERNAME
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.dispatcher import async_dispatcher_connect, async_dispatcher_send
from homeassistant.helpers.event import async_call_later, async_track_time_interval
from homeassistant.util import dt as dt_util

from .call_clients import is_connected
from .const import (
    ANSWERED_CLIENT_GRACE_S,
    SIGNAL_CALL_CLIENT_GONE,
    COURIER_AUTO_DELAY,
    CONF_NO_HTTP_API,
    rtsp_login,
    COURIER_AUTO_TEXT,
    CONF_CANCEL_CALL_ENTITY,
    CONF_CHANNEL,
    CONF_FIX_SUB_STREAM,
    CONF_RING_ENTITY,
    CONF_RING_TIMEOUT,
    CALL_ANSWERED,
    CALL_IDLE,
    CALL_RINGING,
    DEFAULT_RING_TIMEOUT,
    CONF_FORCE_CODEC,
    CONF_HTTP_PORT,
    CONF_L16_LITTLE_ENDIAN,
    CONF_PACKET_BYTES,
    CONF_RESTORE_CODEC,
    CONF_RTSP_PORT,
    CONF_SETUP_RECEIVE_AUDIO,
    CONF_SUBTYPE,
    CONF_WATCHDOG_INTERVAL,
    CONF_ZERO_TIMESTAMP,
    DEFAULT_CHANNEL,
    DEFAULT_HTTP_PORT,
    DEFAULT_PACKET_BYTES,
    DEFAULT_RTSP_PORT,
    DEFAULT_TALK_GAIN_DB,
    DEFAULT_WATCHDOG_INTERVAL,
    SIGNAL_CALL,
    SIGNAL_UPDATE,
    TALK_CONNECTING,
    TALK_ERROR,
    TALK_IDLE,
    TALK_PLAYING,
    TALK_TALKING,
)
from .vto.codecs import Encoder, pcm16le_to_alaw, resample_pcm16le, tone_pcm16le
from .vto.http_api import (
    WANTED_COMPRESSION,
    WANTED_FREQUENCY,
    DahuaHttp,
    DahuaHttpError,
)
from .vto.rtsp import BackchannelSession, RtspError
from .vto.talker import Talker

_LOGGER = logging.getLogger(__name__)

G711 = ("PCMA", "PCMU")


@dataclass
class TalkHandle:
    """An open talk channel and what feeds it."""

    session: BackchannelSession
    talker: Talker
    task: asyncio.Task
    client: str
    encoder: Encoder
    opened: datetime = field(default_factory=dt_util.utcnow)

    @property
    def sample_rate(self) -> int:
        return self.encoder.clock_rate

    def stats(self) -> dict[str, Any]:
        return {
            "packets_sent": self.session.packets_sent,
            "bytes_sent": self.session.bytes_sent,
            "buffered_ms": self.talker.buffered_ms,
            "dropped_ms": int(self.talker.dropped_bytes / self.encoder.byte_rate * 1000),
            "level": round(self.talker.peak / 32768, 3),
            "underruns": self.talker.underruns,
            "gap_ms": int(self.talker.gap_seconds * 1000),
        }


class VtoTalkDevice:
    """Everything this integration does with one VTO."""

    def __init__(self, hass: HomeAssistant, entry: ConfigEntry) -> None:
        self.hass = hass
        self.entry = entry
        data = entry.data
        opts = entry.options
        self.host: str = data[CONF_HOST]
        self.username: str = data[CONF_USERNAME]
        self.password: str = data[CONF_PASSWORD]
        # talk channel: a separate ONVIF login when set (VTO 4.800 keeps two user lists)
        self.rtsp_username, self.rtsp_password = rtsp_login(data)
        self.rtsp_port: int = data.get(CONF_RTSP_PORT, DEFAULT_RTSP_PORT)
        self.http_port: int = data.get(CONF_HTTP_PORT, DEFAULT_HTTP_PORT)
        self.channel: int = data.get(CONF_CHANNEL, DEFAULT_CHANNEL)
        self.subtype: int = int(opts.get(CONF_SUBTYPE, 0))
        self.force_codec: bool = opts.get(CONF_FORCE_CODEC, True)
        self.watchdog_interval: int = int(opts.get(CONF_WATCHDOG_INTERVAL, DEFAULT_WATCHDOG_INTERVAL))
        self.packet_bytes: int = int(opts.get(CONF_PACKET_BYTES, DEFAULT_PACKET_BYTES))
        self.zero_timestamp: bool = opts.get(CONF_ZERO_TIMESTAMP, True)
        self.l16_little_endian: bool = opts.get(CONF_L16_LITTLE_ENDIAN, False)
        self.setup_receive_audio: bool = opts.get(CONF_SETUP_RECEIVE_AUDIO, False)
        self.cancel_call_entity: str = opts.get(CONF_CANCEL_CALL_ENTITY, "") or ""
        self._cancel_pressed = False  # Cancel call already pressed for this call
        self.restore_codec: bool = opts.get(CONF_RESTORE_CODEC, False)
        self._original_codec: tuple[str, str] | None = None
        self.fix_sub_stream: bool = opts.get(CONF_FIX_SUB_STREAM, True)
        self.sub_codec: str | None = None
        # what the sub stream really carries (from its RTSP description)
        self.sub_stream_audio: str | None = None
        # what the last card session actually sent (16-bit LE PCM), for the
        # card's "play back what went to the gate" check
        self.last_talk_pcm: bytes = b""
        self.last_talk_rate: int = 8000
        self.last_talk_peak: float = 0.0
        # what HA itself saw of the last card session, and what the browser
        # reported (sensors "talk_report" / "preview_report")
        self.last_talk_server: dict[str, Any] | None = None
        self.client_reports: dict[str, dict[str, Any]] = {}

        self.http = DahuaHttp(
            async_get_clientsession(hass, verify_ssl=False),
            self.host,
            self.http_port,
            self.username,
            self.password,
            disabled=bool(data.get(CONF_NO_HTTP_API)),
        )
        self.keep_codec = True  # the switch entity restores the user's choice
        self.talk_gain_db = DEFAULT_TALK_GAIN_DB  # the number entity restores it
        self.preview_gain_db = 0.0  # applied by the card in the browser
        self.ringtone = "dingdong"  # select entity restores it; the card plays it
        self.reply_language = "pl"  # select entity restores it; the card's quick replies use it
        self.courier_auto = False  # switch: answer every ring with "leave the parcel at the door"
        self.courier_auto_last: str | None = None
        self.ring_volume = 60.0

        # call popup: idle -> ringing -> answered -> idle
        self.ring_entity: str = opts.get(CONF_RING_ENTITY, "") or ""
        self.ring_timeout: int = int(opts.get(CONF_RING_TIMEOUT, DEFAULT_RING_TIMEOUT))
        self.call_state = CALL_IDLE
        self.call_since: datetime | None = None
        self.call_by: str | None = None
        self.call_source: str | None = None
        self._call_timer = None
        self._gone_timer = None  # the page that answered left: hang up unless it is back

        # state shown by entities
        self.talk_state = TALK_IDLE
        self.talk_client: str | None = None
        self.last_error: str | None = None
        self.main_codec: str | None = None
        self.backchannel_format: str | None = None
        self.codec_reverts = 0
        self.last_revert: datetime | None = None
        self.last_codec_check: datetime | None = None
        self._codec_known_good = False

        self._active: TalkHandle | None = None
        self._lock = asyncio.Lock()
        self._unsubs: list = []

        from .ring_extras import RingExtras  # noqa: PLC0415

        # picture + history, phone notification, speakers
        self.extras = RingExtras(self)

    # ----------------------------------------------------------- lifecycle

    @property
    def signal(self) -> str:
        return SIGNAL_UPDATE.format(self.entry.entry_id)

    @callback
    def _refresh(self) -> None:
        async_dispatcher_send(self.hass, self.signal)

    async def async_start(self) -> None:
        await self.extras.async_start()
        self._unsubs.append(
            async_track_time_interval(
                self.hass,
                self._watchdog,
                timedelta(seconds=max(10, self.watchdog_interval)),
                name=f"{self.entry.title} codec watchdog",
            )
        )
        # first check shortly after start, without delaying setup
        self._unsubs.append(async_call_later(self.hass, 2, self._watchdog))
        self._unsubs.append(async_dispatcher_connect(self.hass, SIGNAL_CALL_CLIENT_GONE, self._call_client_gone))
        if self.ring_entity:
            from homeassistant.helpers.event import async_track_state_change_event  # noqa: PLC0415

            self._unsubs.append(
                async_track_state_change_event(self.hass, [self.ring_entity], self._ring_entity_changed)
            )

    async def async_stop(self) -> None:
        for unsub in self._unsubs:
            unsub()
        self._unsubs.clear()
        self._cancel_call_timer()
        await self.extras.async_stop()
        await self.stop_talk()

    # --------------------------------------------------------------- codec

    async def _watchdog(self, _now=None) -> None:
        if self.http.disabled or not self.keep_codec or self.restore_codec or self._active is not None or self._lock.locked():
            return
        try:
            await self.ensure_codec()
            await self.ensure_sub_stream_audio()
        except DahuaHttpError as err:
            _LOGGER.debug("Codec watchdog on %s: %s", self.host, err)

    async def ensure_sub_stream_audio(self) -> bool:
        """Keep sub stream sound on and in G.711A so a WebRTC preview has audio.

        The VTO sends PCM 16 kHz on the sub stream by default; browsers (WebRTC)
        only play PCMA/PCMU/Opus, so a go2rtc preview of subtype=1 is silent.
        """
        if not self.fix_sub_stream or self.subtype == 1:
            return False
        table = await self.http.get_config("Encode")
        base = f"Encode[{self.channel - 1}].ExtraFormat[0]"
        comp = table.get(f"table.{base}.Audio.Compression")
        freq = table.get(f"table.{base}.Audio.Frequency")
        enabled = table.get(f"table.{base}.AudioEnable")
        if comp is None:
            return False  # no sub stream on this model
        if comp == WANTED_COMPRESSION and freq == WANTED_FREQUENCY and enabled == "true":
            self.sub_codec = f"{comp}/{freq}"
            if self.sub_stream_audio is None:
                await self.probe_sub_stream_audio()
            return False
        await self.http.set_config(
            {
                f"{base}.AudioEnable": "true",
                f"{base}.Audio.Compression": WANTED_COMPRESSION,
                f"{base}.Audio.Frequency": WANTED_FREQUENCY,
            }
        )
        _LOGGER.info("%s sub stream audio was %s/%s (enabled=%s); set to G.711A/8000", self.host, comp, freq, enabled)
        self.sub_codec = f"{WANTED_COMPRESSION}/{WANTED_FREQUENCY}"
        await asyncio.sleep(1)  # the VTO restarts the stream after setConfig
        await self.probe_sub_stream_audio()
        return True

    async def probe_sub_stream_audio(self) -> str:
        """DESCRIBE the sub stream: does it carry sound, and in what format."""
        from .vto.sdp import find_receive_audio  # noqa: PLC0415

        session = BackchannelSession(
            self.host, self.rtsp_port, self.rtsp_username, self.rtsp_password, channel=self.channel, subtype=1
        )
        try:
            audio = find_receive_audio(await session.describe_only())
        except (RtspError, OSError, TimeoutError) as err:
            _LOGGER.debug("Sub stream DESCRIBE on %s failed: %s", self.host, err)
            return self.sub_stream_audio or "?"
        self.sub_stream_audio = audio.describe() if audio else "none"
        self._refresh()
        return self.sub_stream_audio

    @property
    def _encode_format(self) -> tuple[str, int]:
        """Which encoder table feeds the RTSP stream we talk on."""
        return ("ExtraFormat", 0) if self.subtype == 1 else ("MainFormat", 0)

    async def _read_codec_pair(self) -> tuple[str, str]:
        fmt, index = self._encode_format
        return await self.http.read_audio_codec(channel_index=self.channel - 1, fmt=fmt, index=index)

    async def _write_codec_pair(self, comp: str = WANTED_COMPRESSION, freq: str = WANTED_FREQUENCY) -> None:
        await self.http.write_audio_codec(comp, freq, channel_index=self.channel - 1, targets=(self._encode_format,))

    async def read_codec(self) -> str:
        comp, freq = await self._read_codec_pair()
        self.main_codec = f"{comp}/{freq}"
        self.last_codec_check = dt_util.utcnow()
        self._refresh()
        return self.main_codec

    async def ensure_codec(self) -> bool:
        """Make the main stream (and so the talk track) G.711A 8 kHz.

        Returns True if it had to be changed. The VTO2202F has been seen to
        go back to PCM 16 kHz on its own within minutes, so this is checked
        right before every talk session and by the watchdog.
        """
        comp, freq = await self._read_codec_pair()
        self.last_codec_check = dt_util.utcnow()
        if comp == WANTED_COMPRESSION and freq == WANTED_FREQUENCY:
            self.main_codec = f"{comp}/{freq}"
            self._codec_known_good = True
            self._refresh()
            return False
        if self._original_codec is None:
            self._original_codec = (comp, freq)
        if self._codec_known_good:
            self.codec_reverts += 1
            self.last_revert = dt_util.utcnow()
            _LOGGER.info(
                "%s switched its audio back to %s/%s (revert #%s); setting G.711A/8000 again",
                self.host,
                comp,
                freq,
                self.codec_reverts,
            )
        await self._write_codec_pair()
        comp, freq = await self._read_codec_pair()
        self.main_codec = f"{comp}/{freq}"
        self._codec_known_good = comp == WANTED_COMPRESSION and freq == WANTED_FREQUENCY
        self._refresh()
        return True

    async def probe_backchannel(self) -> str:
        """DESCRIBE only: what format would the talk track have right now."""
        session = self._new_session()
        from .vto.sdp import find_backchannel  # noqa: PLC0415

        medias = await session.describe_only()
        back = find_backchannel(medias)
        self.backchannel_format = back.describe() if back else "none"
        self._refresh()
        return self.backchannel_format

    # ---------------------------------------------------------------- talk

    def _new_session(self) -> BackchannelSession:
        return BackchannelSession(
            self.host,
            self.rtsp_port,
            self.rtsp_username,
            self.rtsp_password,
            channel=self.channel,
            subtype=self.subtype,
            setup_receive_audio=self.setup_receive_audio,
            zero_timestamp=self.zero_timestamp,
            on_closed=self._on_session_closed,
        )

    @callback
    def _on_session_closed(self, reason: str | None) -> None:
        if reason:
            _LOGGER.warning("Talk channel to %s closed: %s", self.host, reason)
            self.last_error = reason

    def _set_state(self, state: str, client: str | None = None, error: str | None = None) -> None:
        self.talk_state = state
        self.talk_client = client
        if error is not None:
            self.last_error = error
        self._refresh()

    @property
    def active(self) -> TalkHandle | None:
        return self._active

    async def _press_cancel_call(self) -> None:
        entity_id = self.cancel_call_entity
        if not entity_id:
            return
        if self.call_state == CALL_ANSWERED and self._cancel_pressed:
            # already hung up for this call: pressing it again (mic back on,
            # a quick reply) only makes the VTO refuse
            return
        domain = entity_id.split(".", 1)[0]
        service = {"button": "press", "input_button": "press", "script": "turn_on", "switch": "turn_on"}.get(domain)
        if service is None:
            return
        try:
            self._cancel_pressed = True
            await self.hass.services.async_call(domain, service, {"entity_id": entity_id}, blocking=True)
            # the VTO needs a moment to leave the call before the talk track is free
            await asyncio.sleep(0.5)
        except Exception as err:  # noqa: BLE001
            # with nothing ringing the VTO refuses the hang-up: that is expected
            level = logging.WARNING if self.call_state == CALL_RINGING else logging.DEBUG
            _LOGGER.log(level, "Could not press %s before talking: %s", entity_id, err)

    async def open_talk(self, client: str, *, packet_bytes: int | None = None, zero_timestamp: bool | None = None) -> TalkHandle:
        """Open the talk track and start the sender. Replaces any open one."""
        async with self._lock:
            await self._stop_active()
            self._set_state(TALK_CONNECTING, client)
            try:
                handle = await self._open(client, packet_bytes, zero_timestamp)
            except Exception as err:
                message = _friendly(err)
                self._set_state(TALK_ERROR, None, message)
                raise HomeAssistantError(message) from err
            self._active = handle
            self.last_error = None
            self._set_state(TALK_PLAYING if client != "card" else TALK_TALKING, client)
            handle.task.add_done_callback(lambda _t, h=handle: self.hass.async_create_task(self._on_task_done(h)))
            return handle

    async def _open(self, client: str, packet_bytes: int | None, zero_timestamp: bool | None) -> TalkHandle:
        await self._press_cancel_call()
        session: BackchannelSession | None = None
        # without the HTTP API the codec is whatever is set on the door station
        force_codec = self.force_codec and not self.http.disabled
        for attempt in range(3):
            if force_codec:
                try:
                    await self.ensure_codec()
                except DahuaHttpError as err:
                    _LOGGER.warning("Could not check/set the audio codec over HTTP: %s", err)
            session = self._new_session()
            if zero_timestamp is not None:
                session.zero_timestamp = zero_timestamp
            back = await session.open()
            self.backchannel_format = back.describe()
            if back.encoding in G711 or not force_codec or attempt == 2:
                break
            # The VTO still offers L16: it can lag behind setConfig. Try again.
            _LOGGER.debug("Talk track is %s, retrying after setting the codec again", back.describe())
            await session.close()
            await asyncio.sleep(0.7)
        assert session is not None and session.backchannel is not None
        back = session.backchannel
        if back.encoding not in G711:
            _LOGGER.warning(
                "%s offers its talk track as %s; door stations of this family usually stay "
                "silent unless it is G.711A/8000. Sending it anyway.",
                self.host,
                back.describe(),
            )
        try:
            try:
                encoder = Encoder(back.encoding, back.clock_rate, self.l16_little_endian)
            except ValueError as err:
                raise ValueError(
                    f"the door station only takes {back.offered()} on the talk channel; "
                    "the integration can send G.711 (PCMA/PCMU) or L16"
                ) from err
        except ValueError:
            await session.close()
            raise
        talker = Talker(session, encoder, packet_bytes or self.packet_bytes)
        if client == "card":
            talker.gain_db = self.talk_gain_db
        task = self.hass.async_create_background_task(talker.run(), f"{self.host} talk sender")
        return TalkHandle(session, talker, task, client, encoder)

    async def _on_task_done(self, handle: TalkHandle) -> None:
        if handle.talker._finishing and handle.session.close_reason is None:  # noqa: SLF001
            # a clip finished normally; whoever started it closes the channel
            return
        if self._active is handle:
            async with self._lock:
                if self._active is handle:
                    await self._close_handle(handle)
                    self._active = None
                    await self._maybe_restore_codec()
                    reason = handle.session.close_reason
                    self._set_state(TALK_ERROR if reason else TALK_IDLE, None, reason)

    async def _close_handle(self, handle: TalkHandle) -> None:
        if handle.client == "card":
            record = bytes(handle.talker.record)
            if record:
                self.last_talk_pcm = record
                self.last_talk_rate = handle.sample_rate
            self.last_talk_peak = round(handle.talker.max_peak / 32768, 3)
            self.last_talk_server = {
                "opened": handle.opened.isoformat(),
                "closed": dt_util.utcnow().isoformat(),
                "codec": repr(handle.encoder),
                "gain_db": handle.talker.gain_db,
                "received_seconds": round(handle.talker.received_bytes / 2 / handle.sample_rate, 1),
                "peak": self.last_talk_peak,
                "rms": _rms(record),
                "packets_sent": handle.session.packets_sent,
                "dropped_ms": int(handle.talker.dropped_bytes / handle.encoder.byte_rate * 1000),
                "underruns": handle.talker.underruns,
                "gap_ms": int(handle.talker.gap_seconds * 1000),
                "close_reason": handle.session.close_reason,
            }
            _LOGGER.info("Talk from the card ended: %s", self.last_talk_server)
            self._refresh()
        handle.talker.finish()
        if not handle.task.done():
            try:
                await asyncio.wait_for(asyncio.shield(handle.task), 1.5)
            except (TimeoutError, asyncio.CancelledError):
                handle.task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await handle.task
            except Exception:  # noqa: BLE001
                pass
        await handle.session.close()

    async def _stop_active(self) -> None:
        handle, self._active = self._active, None
        if handle is not None:
            await self._close_handle(handle)
            await self._maybe_restore_codec()
            self._set_state(TALK_IDLE)

    async def _maybe_restore_codec(self) -> None:
        """Give DMSS its original audio back once Home Assistant stops talking."""
        if not self.restore_codec or self._original_codec is None:
            return
        comp, freq = self._original_codec
        try:
            await self._write_codec_pair(comp, freq)
            self.main_codec = f"{comp}/{freq}"
            self._codec_known_good = False
        except DahuaHttpError as err:
            _LOGGER.warning("Could not restore the audio codec to %s/%s: %s", comp, freq, err)

    async def stop_talk(self, handle: TalkHandle | None = None) -> None:
        async with self._lock:
            if handle is not None and handle is not self._active:
                return
            await self._stop_active()

    async def play_pcm(self, pcm_le: bytes, sample_rate: int, client: str, **kwargs: Any) -> None:
        handle = await self.open_talk(client, **kwargs)
        try:
            pcm = resample_pcm16le(pcm_le, sample_rate, handle.sample_rate)
            handle.talker._buffer += handle.encoder.encode(pcm)  # noqa: SLF001
            handle.talker.finish()
            await asyncio.wait_for(asyncio.shield(handle.task), len(pcm) / 2 / handle.sample_rate + 10)
            await asyncio.sleep(min(1.0, handle.talker.packet_seconds * 2))
        finally:
            await self.stop_talk(handle)

    async def play_test_tone(
        self,
        seconds: float = 3.0,
        frequency: float = 800.0,
        transport: str = "rtsp",
        **kwargs: Any,
    ) -> None:
        if transport == "http":
            pcm = tone_pcm16le(8000, seconds, frequency)
            self._set_state(TALK_PLAYING, "tone_http")
            try:
                await self.http.post_audio(pcm16le_to_alaw(pcm), "Audio/G.711A", 8000, self.channel)
            except DahuaHttpError as err:
                self._set_state(TALK_ERROR, None, str(err))
                raise HomeAssistantError(str(err)) from err
            self._set_state(TALK_IDLE)
            return
        await self.play_pcm(tone_pcm16le(8000, seconds, frequency), 8000, "tone", **kwargs)

    async def play_media(self, media_content_id: str) -> None:
        pcm = await _decode_media(self.hass, media_content_id)
        await self.play_pcm(pcm, 8000, "media")

    def _courier_engine(self, language: str) -> tuple[str | None, str | None]:
        """A TTS engine and its code for `language` ("pl" -> "pl_PL"); prefers one that speaks it."""
        from homeassistant.components import tts  # noqa: PLC0415

        def match(engine: str) -> str | None:
            inst = tts.get_engine_instance(self.hass, engine)
            langs = list(getattr(inst, "supported_languages", None) or [])
            for code in langs:
                if code.lower() == language:
                    return code
            for code in langs:
                if code.lower().replace("_", "-").startswith(language + "-"):
                    return code
            return None

        default = tts.async_resolve_engine(self.hass, None)
        engines = sorted(e for e in self.hass.states.async_entity_ids("tts"))
        engines.sort(key=lambda e: f"_{language}" not in e)
        if default and default not in engines:
            engines.append(default)  # e.g. a legacy provider without an entity
        for engine in engines:
            code = match(engine)
            if code:
                return engine, code
        return (default, None) if default else (None, None)

    def tts_media(self, text: str, language: str) -> str | None:
        """media-source URL that speaks `text` in `language`; None without a TTS engine."""
        from .ring_extras import media_url_for_tts  # noqa: PLC0415

        engine, code = self._courier_engine(language)
        if engine is None:
            return None
        if code is None and not (self.hass.config.language or "").startswith(language):
            _LOGGER.warning("%s: no TTS engine speaks %s, using %s's default voice", self.host, language, engine)
        return media_url_for_tts(engine, text, code)

    async def _courier_auto_reply(self) -> None:
        """Someone rang while the courier autopilot is on: ask them to leave the parcel."""
        await asyncio.sleep(COURIER_AUTO_DELAY)
        if self.call_state != CALL_RINGING or not self.courier_auto:
            return  # somebody answered (or switched it off) in the meantime
        language = self.reply_language if self.reply_language in COURIER_AUTO_TEXT else "pl"
        engine, code = self._courier_engine(language)
        if engine is None:
            _LOGGER.warning("%s: courier autopilot is on, but Home Assistant has no TTS engine", self.host)
            return
        if code is None and not (self.hass.config.language or "").startswith(language):
            _LOGGER.warning("%s: courier autopilot: no TTS engine speaks %s, using %s's default voice", self.host, language, engine)
        media = f"media-source://tts/{engine}?message={quote(COURIER_AUTO_TEXT[language])}" + (f"&language={code}" if code else "")
        try:
            await self.play_media(media)
        except HomeAssistantError as err:
            _LOGGER.warning("%s: courier autopilot could not speak: %s", self.host, err)
            return
        self.courier_auto_last = dt_util.utcnow().isoformat()
        self.extras.set_outcome("auto", "autopilot")
        _LOGGER.info("%s: courier autopilot answered the ring (%s, %s)", self.host, engine, language)
        self._refresh()

    def set_talk_gain(self, gain_db: float) -> None:
        self.talk_gain_db = float(gain_db)
        if self._active is not None and self._active.client == "card":
            self._active.talker.gain_db = self.talk_gain_db

    # ---------------------------------------------------------- call popup

    @callback
    def _ring_entity_changed(self, event) -> None:
        old = event.data.get("old_state")
        new = event.data.get("new_state")
        if new is None or new.state in ("unavailable", "unknown"):
            return
        domain = new.entity_id.split(".", 1)[0]
        if domain in ("binary_sensor", "input_boolean", "switch"):
            ring = new.state == "on" and (old is None or old.state != "on")
        else:
            # event entities (state = time of the last event) and sensors:
            # any real change means a new ring
            ring = old is not None and old.state not in ("unavailable", "unknown") and old.state != new.state
        if ring:
            self.start_ring(f"entity:{new.entity_id}")

    def call_info(self) -> dict[str, Any]:
        return {
            "entry_id": self.entry.entry_id,
            "title": self.entry.title,
            "state": self.call_state,
            "since": self.call_since.isoformat() if self.call_since else None,
            "by": self.call_by,
            "source": self.call_source,
        }

    @callback
    def _set_call(self, state: str, by: str | None = None, source: str | None = None) -> None:
        self._cancel_call_timer()
        self.call_state = state
        self.call_since = dt_util.utcnow() if state != CALL_IDLE else None
        self.call_by = by
        if source is not None or state == CALL_IDLE:
            self.call_source = source
        if state in (CALL_RINGING, CALL_IDLE):
            self._cancel_pressed = False  # a new call gets hung up again
        if state == CALL_RINGING:
            self._call_timer = async_call_later(self.hass, self.ring_timeout, self._ring_timed_out)
        elif state == CALL_ANSWERED:
            # nobody hangs up forever: free the popup after 15 minutes
            self._call_timer = async_call_later(self.hass, 900, self._ring_timed_out)
        async_dispatcher_send(self.hass, SIGNAL_CALL, self.call_info())
        self._refresh()

    def _cancel_call_timer(self) -> None:
        if self._call_timer is not None:
            self._call_timer()
            self._call_timer = None
        if self._gone_timer is not None:
            self._gone_timer()
            self._gone_timer = None

    @callback
    def _call_client_gone(self, client: str) -> None:
        """The page that answered closed its connection (page closed, app
        switched to another address). Give it time to reconnect; if it does
        not come back, nobody will ever press "Hang up": end the call, or the
        next rings would be swallowed as "already talking"."""
        if self.call_state != CALL_ANSWERED or self.call_by != client or self._gone_timer is not None:
            return

        @callback
        def check(_now=None) -> None:
            self._gone_timer = None
            if self.call_state != CALL_ANSWERED or self.call_by != client:
                return
            if is_connected(self.hass, client):
                return  # reconnected (Wi-Fi blip, Home Assistant restart)
            _LOGGER.info("%s: the page that answered is gone, ending the call", self.host)
            self._set_call(CALL_IDLE)

        self._gone_timer = async_call_later(self.hass, ANSWERED_CLIENT_GRACE_S, check)

    @callback
    def _ring_timed_out(self, _now=None) -> None:
        self._call_timer = None
        self._set_call(CALL_IDLE)

    @callback
    def start_ring(self, source: str = "service") -> None:
        if self.call_state == CALL_ANSWERED:
            return  # already talking: a second press does not pop up again
        _LOGGER.info("%s: ringing (%s)", self.host, source)
        repeat = self.call_state == CALL_RINGING
        self._set_call(CALL_RINGING, source=source)
        try:
            self.extras.on_ring(source, repeat=repeat)
        except Exception:  # noqa: BLE001 - extras never break the ring
            _LOGGER.exception("%s: ring extras failed", self.host)
        if self.courier_auto:
            self.hass.async_create_background_task(self._courier_auto_reply(), "dahua_vto_talk courier autopilot")

    @callback
    def call_action(self, action: str, client: str | None = None) -> None:
        """answer / hangup / decline, from the card or a service."""
        if action == "answer":
            self._set_call(CALL_ANSWERED, by=client)
            self.extras.set_outcome("answered", client)
            self.hass.async_create_task(self.extras.clear_notification())
        elif action in ("hangup", "decline", "dismiss"):
            if action == "decline" and self.call_state == CALL_RINGING:
                self.extras.set_outcome("declined", client)
                self.hass.async_create_task(self.extras.clear_notification())
            if self.call_state != CALL_IDLE:
                self._set_call(CALL_IDLE, by=client)
            if action == "hangup" and self._active is not None and self._active.client == "card":
                self.hass.async_create_task(self.stop_talk(self._active))

    @callback
    def store_client_report(self, kind: str, data: dict[str, Any]) -> None:
        self.client_reports[kind] = {**data, "received": dt_util.utcnow().isoformat()}
        _LOGGER.info("Card report (%s): %s", kind, data)
        self._refresh()

    def talk_verdict(self) -> str:
        """One line: where the voice got lost, if it did."""
        text = self._verdict()
        if (self.hass.config.language or "").startswith("pl"):
            for en, pl in _VERDICT_PL.items():
                text = text.replace(en, pl)
        return text

    def _verdict(self) -> str:
        client = self.client_reports.get("talk")
        server = self.last_talk_server
        if client is None and server is None:
            return "no data"
        if client and client.get("error"):
            return f"card error: {client['error']}"[:250]
        if client is not None and not client.get("frames_sent"):
            return "browser sent no audio (microphone/AudioContext did not start)"
        if client is not None and not client.get("max_peak"):
            return "microphone gave pure silence"
        if server is not None and server["received_seconds"] < 0.3:
            return "audio did not reach Home Assistant"
        if server is not None and not server["packets_sent"]:
            return "nothing was sent to the door"
        if server is not None and server["peak"] < 0.01:
            return f"very quiet: max {round(server['peak'] * 100, 1)}%"
        seconds = server["received_seconds"] if server else client.get("seconds")
        peak = server["peak"] if server else client.get("max_peak", 0)
        text = f"OK: {seconds} s, max {round(peak * 100)}%"
        if server is not None and (server.get("underruns") or server.get("dropped_ms")):
            text += f", choppy: {server.get('underruns', 0)} gaps"
            if server.get("dropped_ms"):
                text += f", {server['dropped_ms']} ms dropped"
        return text

    def diagnostics(self) -> dict[str, Any]:
        return {
            "host": self.host,
            "rtsp_port": self.rtsp_port,
            "http_port": self.http_port,
            "talk_state": self.talk_state,
            "main_codec": self.main_codec,
            "sub_stream_codec": self.sub_codec,
            "sub_stream_audio": self.sub_stream_audio,
            "talk_verdict": self.talk_verdict(),
            "call": self.call_info(),
            "ring_entity": self.ring_entity,
            "last_talk_server": self.last_talk_server,
            "client_reports": self.client_reports,
            "last_talk_seconds": round(len(self.last_talk_pcm) / 2 / self.last_talk_rate, 1),
            "last_talk_peak": self.last_talk_peak,
            "backchannel_format": self.backchannel_format,
            "codec_reverts": self.codec_reverts,
            "last_revert": self.last_revert.isoformat() if self.last_revert else None,
            "last_error": self.last_error,
            "keep_codec": self.keep_codec,
            "restore_codec": self.restore_codec,
            "original_codec": self._original_codec,
            "active": {"client": self._active.client, "codec": repr(self._active.encoder), **self._active.stats()}
            if self._active
            else None,
            "options": dict(self.entry.options),
        }


_VERDICT_PL = {
    "no data": "brak danych",
    "card error": "błąd karty",
    "browser sent no audio (microphone/AudioContext did not start)": "przeglądarka nie wysłała dźwięku (mikrofon/AudioContext nie ruszył)",
    "microphone gave pure silence": "mikrofon dawał samą ciszę",
    "audio did not reach Home Assistant": "dźwięk nie dotarł do Home Assistanta",
    "nothing was sent to the door": "nic nie poszło do domofonu",
    "very quiet": "bardzo cicho",
    "choppy": "przerywany",
    "gaps": "przerw",
    "dropped": "odrzucone",
}


def _rms(pcm_le: bytes) -> float:
    """RMS of 16-bit LE PCM as a 0..1 fraction (sampled, cheap)."""
    if len(pcm_le) < 2:
        return 0.0
    step = max(2, (len(pcm_le) // 4000) & ~1)
    total = 0
    count = 0
    for i in range(0, len(pcm_le) - 1, step):
        v = int.from_bytes(pcm_le[i : i + 2], "little", signed=True)
        total += v * v
        count += 1
    return round((total / count) ** 0.5 / 32768, 4)


def _friendly(err: Exception) -> str:
    from .vto.rtsp import AuthError, BackchannelBusyError, NoBackchannelError  # noqa: PLC0415

    if isinstance(err, AuthError):
        return "Domofon odrzucił login/hasło (RTSP 401)."
    if isinstance(err, BackchannelBusyError):
        return (
            "Kanał mówienia jest zajęty przez inny podgląd. Najczęściej to podgląd "
            "kamery w HA przez WebRTC (camera_entity) albo go2rtc bez #backchannel=0, "
            "DMSS lub integracja Dahua. Użyj w karcie camera_card z WebRTC Camera i "
            "strumieniem z #backchannel=0, a w integracji Dahua włącz 'Don't open the "
            "two-way audio channel when streaming'."
        )
    if isinstance(err, NoBackchannelError):
        return "Domofon nie wystawił ścieżki do mówienia (brak a=sendonly w SDP)."
    if isinstance(err, (TimeoutError, OSError)):
        return f"Brak połączenia z domofonem: {err or type(err).__name__}"
    if isinstance(err, RtspError):
        return f"Błąd RTSP: {err}"
    return f"{type(err).__name__}: {err}"


async def _decode_media(hass: HomeAssistant, media_content_id: str) -> bytes:
    """Any media (TTS, file, URL) -> 8 kHz mono s16le via HA's ffmpeg."""
    from homeassistant.components import media_source  # noqa: PLC0415
    from homeassistant.components.ffmpeg import get_ffmpeg_manager  # noqa: PLC0415
    from homeassistant.components.media_player import async_process_play_media_url  # noqa: PLC0415

    url = media_content_id
    if media_source.is_media_source_id(url):
        resolved = await media_source.async_resolve_media(hass, url, None)
        url = resolved.url
    if url.startswith("/"):
        url = async_process_play_media_url(hass, url)
    if not url.startswith(("http://", "https://")):
        raise HomeAssistantError("Podaj media-source:// albo adres http(s)")
    binary = get_ffmpeg_manager(hass).binary
    proc = await asyncio.create_subprocess_exec(
        binary,
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        url,
        "-vn",
        "-t",
        "120",
        "-ar",
        "8000",
        "-ac",
        "1",
        "-f",
        "s16le",
        "pipe:1",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        out, err = await asyncio.wait_for(proc.communicate(), 60)
    except TimeoutError as exc:
        proc.kill()
        await proc.wait()
        raise HomeAssistantError("ffmpeg nie zdążył przekonwertować pliku") from exc
    if proc.returncode != 0 or not out:
        raise HomeAssistantError(f"ffmpeg: {err.decode(errors='replace').strip()[:200] or 'brak dźwięku'}")
    return out
