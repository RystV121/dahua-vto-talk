"""Constants for Dahua VTO Talk."""

from __future__ import annotations

DOMAIN = "dahua_vto_talk"
VERSION = "0.4.12"

CONF_RTSP_PORT = "rtsp_port"
CONF_HTTP_PORT = "http_port"
CONF_CHANNEL = "channel"

# options
CONF_FORCE_CODEC = "force_codec_before_talk"
CONF_WATCHDOG_INTERVAL = "watchdog_interval"
CONF_PACKET_BYTES = "packet_bytes"
CONF_ZERO_TIMESTAMP = "zero_timestamp"
CONF_L16_LITTLE_ENDIAN = "l16_little_endian"
CONF_CANCEL_CALL_ENTITY = "cancel_call_entity"
CONF_SUBTYPE = "subtype"
CONF_SETUP_RECEIVE_AUDIO = "setup_receive_audio"
CONF_RESTORE_CODEC = "restore_codec_after_talk"
CONF_FIX_SUB_STREAM = "fix_sub_stream_audio"
DEFAULT_TALK_GAIN_DB = 0.0
CONF_RING_ENTITY = "ring_entity"
CONF_RING_TIMEOUT = "ring_timeout"
DEFAULT_RING_TIMEOUT = 60

CALL_IDLE = "idle"
CALL_RINGING = "ringing"
CALL_ANSWERED = "answered"
CALL_STATES = [CALL_IDLE, CALL_RINGING, CALL_ANSWERED]

# ringtones played by the card on the devices that show the call popup
RINGTONES = ["dingdong", "bells", "marimba", "drop", "harp", "off"]

# language of the card's quick replies spoken at the gate (TTS language codes)
REPLY_LANGUAGES = ["pl", "en", "de", "es", "it", "fr"]

# what the "courier autopilot" switch says at the gate when someone rings
COURIER_AUTO_TEXT = {
    "pl": "Dzień dobry. Proszę zostawić paczkę pod drzwiami. Dziękuję!",
    "en": "Hello. Please leave the parcel at the door. Thank you!",
    "de": "Guten Tag. Bitte legen Sie das Paket vor die Tür. Danke!",
    "es": "Hola. Por favor, deje el paquete en la puerta. ¡Gracias!",
    "it": "Buongiorno. Per favore lasci il pacco davanti alla porta. Grazie!",
    "fr": "Bonjour. Veuillez laisser le colis devant la porte. Merci !",
}
# seconds between the ring and the message: let the courier step back from the button
COURIER_AUTO_DELAY = 2.0
DEFAULT_RINGTONE = "dingdong"
DEFAULT_RING_VOLUME = 60

DEFAULT_RTSP_PORT = 554
DEFAULT_HTTP_PORT = 80
DEFAULT_CHANNEL = 1
DEFAULT_WATCHDOG_INTERVAL = 30
DEFAULT_PACKET_BYTES = 1024

SIGNAL_UPDATE = f"{DOMAIN}_update_{{}}"
# call state of any door station: survives entry reloads (open pages keep listening)
SIGNAL_CALL = f"{DOMAIN}_call"

TALK_IDLE = "idle"
TALK_CONNECTING = "connecting"
TALK_TALKING = "talking"
TALK_PLAYING = "playing"
TALK_ERROR = "error"
TALK_STATES = [TALK_IDLE, TALK_CONNECTING, TALK_TALKING, TALK_PLAYING, TALK_ERROR]

CARD_URL = f"/{DOMAIN}/dahua-vto-talk-card.js"

# --- ring extras: phone notification, ring history, announcement on speakers
CONF_NOTIFY_SERVICES = "notify_services"
CONF_OPEN_DOOR_ENTITY = "open_door_entity"
CONF_ANNOUNCE_PLAYERS = "announce_players"
CONF_ANNOUNCE_MESSAGE = "announce_message"
CONF_SNAPSHOTS = "ring_snapshots"
CONF_LOUD_RING = "loud_ring"  # critical (iOS) / alarm stream (Android) notification
CONF_NOTIFY_OPEN = "notify_open_view"  # dashboard opened by tapping the notification

HISTORY_MAX = 50  # rings kept (with their pictures)
PHOTOS_PER_RING = 10  # pictures taken by hand during one ring
PHOTO_RING_WINDOW = 600  # s: a picture taken this long after a ring belongs to it
EVENT_SNAPSHOT = "dahua_vto_talk_snapshot"
HISTORY_ATTR_MAX = 20  # rings listed in the "last ring" sensor's attributes
RING_REPEAT_WINDOW = 20  # s: pressing again while it rings is the same visitor
NOTIFY_ACTION_PREFIX = "DVTO"

# what the quick replies say at the gate (same texts as the card)
REPLY_TEXT = {
    "pl": {
        "courier": "Furtka otwarta. Proszę zostawić paczkę pod drzwiami. Dziękuję!",
        "leave": "Proszę zostawić paczkę pod drzwiami. Dziękuję!",
        "coming": "Dzień dobry, zaraz schodzę.",
    },
    "en": {
        "courier": "The gate is open. Please leave the parcel at the door. Thank you!",
        "leave": "Please leave the parcel at the door. Thank you!",
        "coming": "Hello, I'll be right there.",
    },
    "de": {
        "courier": "Das Tor ist offen. Bitte legen Sie das Paket vor die Tür. Danke!",
        "leave": "Bitte legen Sie das Paket vor die Tür. Danke!",
        "coming": "Guten Tag, ich komme sofort.",
    },
    "es": {
        "courier": "La puerta está abierta. Por favor, deje el paquete en la puerta. ¡Gracias!",
        "leave": "Por favor, deje el paquete en la puerta. ¡Gracias!",
        "coming": "Hola, ya voy.",
    },
    "it": {
        "courier": "Il cancello è aperto. Per favore lasci il pacco davanti alla porta. Grazie!",
        "leave": "Per favore lasci il pacco davanti alla porta. Grazie!",
        "coming": "Buongiorno, arrivo subito.",
    },
    "fr": {
        "courier": "Le portail est ouvert. Veuillez laisser le colis devant la porte. Merci !",
        "leave": "Veuillez laisser le colis devant la porte. Merci !",
        "coming": "Bonjour, j'arrive tout de suite.",
    },
}

# texts for the household (notification, speakers): Home Assistant's language
HOUSE_TEXT = {
    "pl": {
        "ringing": "Ktoś dzwoni do furtki",
        "announce": "Ktoś dzwoni do furtki.",
        "courier": "Wpuść kuriera",
        "leave": "Zostaw pod drzwiami",
        "coming": "Zaraz schodzę",
        "open": "Otwórz furtkę",
        "auto": "Automat dla kuriera odpowiedział",
    },
    "en": {
        "ringing": "Someone is at the gate",
        "announce": "Someone is at the gate.",
        "courier": "Let the courier in",
        "leave": "Leave at the door",
        "coming": "Coming down",
        "open": "Open gate",
        "auto": "The courier autopilot answered",
    },
    "de": {
        "ringing": "Jemand klingelt am Tor",
        "announce": "Jemand klingelt am Tor.",
        "courier": "Kurier reinlassen",
        "leave": "Vor die Tür legen",
        "coming": "Komme sofort",
        "open": "Tor öffnen",
        "auto": "Der Kurier-Autopilot hat geantwortet",
    },
    "es": {
        "ringing": "Alguien llama a la puerta",
        "announce": "Alguien llama a la puerta.",
        "courier": "Dejar pasar al mensajero",
        "leave": "Dejar en la puerta",
        "coming": "Ya voy",
        "open": "Abrir la puerta",
        "auto": "El piloto automático respondió",
    },
    "it": {
        "ringing": "Qualcuno è al cancello",
        "announce": "Qualcuno è al cancello.",
        "courier": "Fai entrare il corriere",
        "leave": "Lascia davanti alla porta",
        "coming": "Arrivo subito",
        "open": "Apri cancello",
        "auto": "Ha risposto la risposta automatica per il corriere",
    },
    "fr": {
        "ringing": "Quelqu'un est devant le portail",
        "announce": "Quelqu'un est devant le portail.",
        "courier": "Faites entrer le livreur",
        "leave": "Laissez au portail",
        "coming": "J'arrive",
        "open": "Ouvrir le portail",
        "auto": "L'autopilote livreur a répondu",
    },
}

# outcomes of a ring in the history
OUTCOME_MISSED = "missed"
OUTCOME_ANSWERED = "answered"
OUTCOME_DECLINED = "declined"
OUTCOME_AUTO = "auto"
OUTCOMES = [OUTCOME_MISSED, OUTCOME_ANSWERED, OUTCOME_DECLINED, OUTCOME_AUTO, "courier", "leave", "coming", "open"]

# separate login for the talk channel (RTSP proto=Onvif checks the ONVIF user
# list on some firmware); empty = the main login
# talk only: never use the HTTP API (firmware that refuses it); codec set by hand
CONF_NO_HTTP_API = "no_http_api"
CONF_ONVIF_USERNAME = "onvif_username"
CONF_ONVIF_PASSWORD = "onvif_password"


def rtsp_login(data: dict) -> tuple[str, str]:
    """The login for RTSP: the ONVIF one when set, else the main one."""
    from homeassistant.const import CONF_PASSWORD, CONF_USERNAME  # noqa: PLC0415

    user = (data.get(CONF_ONVIF_USERNAME) or "").strip()
    if user:
        return user, data.get(CONF_ONVIF_PASSWORD) or ""
    return data[CONF_USERNAME], data[CONF_PASSWORD]
