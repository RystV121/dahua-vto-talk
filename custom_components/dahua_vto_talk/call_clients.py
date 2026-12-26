"""Which pages (card CLIENT_IDs) are listening for calls right now.

A call answered on a page stays "answered" until that page hangs up. When the
page goes away instead (closed, reloaded, the app switched to another server
address), nobody would ever hang up, and every later ring would be swallowed
as "already talking". The door station listens for that page leaving.
"""

from __future__ import annotations

from collections import Counter

from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.dispatcher import async_dispatcher_send

from .const import DOMAIN, SIGNAL_CALL_CLIENT_GONE

_KEY = f"{DOMAIN}_call_clients"


def _clients(hass: HomeAssistant) -> Counter:
    return hass.data.setdefault(_KEY, Counter())


@callback
def client_connected(hass: HomeAssistant, client: str) -> None:
    _clients(hass)[client] += 1


@callback
def client_disconnected(hass: HomeAssistant, client: str) -> None:
    clients = _clients(hass)
    clients[client] -= 1
    if clients[client] <= 0:
        del clients[client]
        async_dispatcher_send(hass, SIGNAL_CALL_CLIENT_GONE, client)


@callback
def is_connected(hass: HomeAssistant, client: str) -> bool:
    return _clients(hass)[client] > 0
