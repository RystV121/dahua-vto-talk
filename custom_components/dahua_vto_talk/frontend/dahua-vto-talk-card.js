/* Dahua VTO Talk card
 *
 * Shows the door camera (your existing camera entity) and a talk button.
 * The microphone is captured in the browser, resampled to the rate the
 * door station asked for (8 kHz for G.711A), turned into 16-bit PCM and sent
 * to Home Assistant over the websocket's binary channel (the same one Assist
 * uses). Home Assistant encodes it and plays it on the VTO speaker through
 * the ONVIF RTSP backchannel.
 *
 * type: custom:dahua-vto-talk-card
 * camera_entity: camera.domofon_main      # optional
 * prefer_webrtc: true                     # default; see _preferWebRtc
 * preview_gain_db: 0                      # optional; default: the integration's
 *                                         # "Preview sound boost" slider
 * camera_card:                            # optional, any card instead of the
 *   type: custom:webrtc-camera            # built-in camera view (e.g. a light
 *   url: domofon_sub                      # sub stream via go2rtc / WebRTC)
 * open_door_entity: button.domofon_open_door   # optional
 * gate_entity: script.open_driveway_gate  # optional second button, e.g. the driveway
 * gate_name: Brama                        # optional label for it
 * snapshot_button: false                 # hide the "Picture" button (shown while it
 *                                         # rings and during a call; the picture goes
 *                                         # to the ring history)
 * quick_replies: true                     # optional: ready-made Polish/English
 *                                         # buttons, or your own list:
 *   - name: Wpuść kuriera                 #   button label
 *     icon: mdi:package-variant           #   optional
 *     message: Furtka otwarta, proszę zostawić paczkę pod drzwiami.
 *     open_door: true                     #   open the gate first (needs open_door_entity)
 *   - name: Gong                          #   or play any media instead of TTS:
 *     media: media-source://media_source/local/gong.mp3
 * reply_language: en                      # optional; default: the integration's
 *                                         # "Gate message language" select (pl/en/de/es/it);
 *                                         # own messages can be {pl: ..., en: ...}
 * tts_engine: tts.google_translate_pl_pl  # optional; default: first tts.* entity
 * courier_auto: false                     # hide the "courier autopilot" toggle
 * mode: toggle | hold                     # default toggle
 * mute_while_talking: false               # mute door audio while you talk;
 *                                         # "auto": only while your voice is heard
 *                                         # (no echo, and you still hear the visitor)
 * entry_id: ...                           # only with several door stations
 *
 * call_popup: true                        # the popup looks like this card
 * ringtone: dingdong|bells|marimba|drop|harp|off   # default: integration's select
 * ring_volume: 60                         # 0-100, default: integration's slider
 *
 * Call popup: when the integration's call state goes to "ringing" (doorbell
 * entity in its options, or the dahua_vto_talk.ring service), the devices
 * that opted in (call_popup: true on a card they showed, or the bell chip)
 * pop up the card in call mode: Answer (mic + door sound on), mic mute,
 * open, hang up. Other phones/tablets stay quiet.
 */

const CARD_VERSION = "0.4.12";

// One id per open page: tells "answered here" from "answered on another screen".
const CLIENT_ID = `c${Math.random().toString(36).slice(2, 10)}`;
// "on" = this device rings (popup + ringtone). A new key in 0.3.0: earlier
// versions switched devices on by themselves; now only the bell chip does.
const POPUP_FLAG = "dahua_vto_talk_ring_here";
const POPUP_CONFIG = "dahua_vto_talk_popup_config"; // the card config the popup uses

function storageGet(key) {
  try { return window.localStorage.getItem(key); } catch (e) { return null; }
}
function storageSet(key, value) {
  try { window.localStorage.setItem(key, value); } catch (e) { /* private mode */ }
}
// Off by default: only the devices you choose ring (a wall-panel iPad), not
// every phone and tablet logged in to Home Assistant. Only the bell chip on
// the card switches it, on the device you tap it on.
function popupEnabled(value) {
  if (value !== undefined) storageSet(POPUP_FLAG, value ? "on" : "off");
  return storageGet(POPUP_FLAG) === "on";
}

const WORKLET_SOURCE = `
class VtoPcmSender extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions || {};
    this.target = o.targetRate || 8000;
    this.ratio = sampleRate / this.target;
    this.frame = Math.max(80, Math.round(this.target / 50)); // 20 ms
    this.out = new Int16Array(this.frame);
    this.n = 0;
    this.t = 0;
    this.prev = 0;
    this.peak = 0;
    this.frames = 0;
    // 6th order Butterworth low-pass (3 RBJ biquads) at ~0.41 x target
    // rate, so 4-8 kHz content from a 48 kHz mic does not alias into the
    // telephone band the door speaker plays
    const fc = Math.min(0.4125 * this.target, 0.45 * sampleRate);
    const w0 = 2 * Math.PI * fc / sampleRate;
    const cos = Math.cos(w0);
    this.stages = [0.5176, 0.7071, 1.9319].map((q) => {
      const alpha = Math.sin(w0) / (2 * q);
      const a0 = 1 + alpha;
      return {
        b0: ((1 - cos) / 2) / a0, b1: (1 - cos) / a0, b2: ((1 - cos) / 2) / a0,
        a1: (-2 * cos) / a0, a2: (1 - alpha) / a0, x1: 0, x2: 0, y1: 0, y2: 0,
      };
    });
    this.filter = this.ratio > 1.01;
  }
  push(sample) {
    let v = sample;
    if (v > 1) v = 1; else if (v < -1) v = -1;
    const s = v < 0 ? v * 0x8000 : v * 0x7fff;
    this.out[this.n++] = s;
    const a = Math.abs(s);
    if (a > this.peak) this.peak = a;
    if (this.n === this.frame) {
      const buf = this.out.buffer.slice(0);
      this.port.postMessage({ pcm: buf, peak: this.peak / 32768 }, [buf]);
      this.n = 0;
      this.peak = 0;
    }
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const ch = input[0];
    const L = ch.length;
    // filter in place into a copy
    const x = new Float32Array(L + 1);
    x[0] = this.prev;
    for (let i = 0; i < L; i++) {
      let v = ch[i];
      if (this.filter) {
        for (const f of this.stages) {
          const y = f.b0 * v + f.b1 * f.x1 + f.b2 * f.x2 - f.a1 * f.y1 - f.a2 * f.y2;
          f.x2 = f.x1; f.x1 = v; f.y2 = f.y1; f.y1 = y; v = y;
        }
      }
      x[i + 1] = v;
    }
    let t = this.t;
    while (t < L) {
      const i = Math.floor(t);
      const f = t - i;
      this.push(x[i] + (x[i + 1] - x[i]) * f);
      t += this.ratio;
    }
    this.t = t - L;
    this.prev = x[L];
    return true;
  }
}
registerProcessor("vto-pcm-sender", VtoPcmSender);
`;

const TEXT = {
  pl: {
    talk: "Mów",
    door: "Furtka",
    answer: "Odbierz",
    decline: "Odrzuć",
    hangup: "Rozłącz",
    mic_on: "Mikrofon",
    mic_off: "Mikrofon wył.",
    mic_muted: "Wyciszony",
    listen_short: "Dźwięk",
    sound_on: "Słychać",
    live: "na żywo",
    muted_short: "wyciszony",
    ringing: "Ktoś dzwoni do furtki",
    in_call: "Rozmowa",
    answered_elsewhere: "Odebrano na innym urządzeniu",
    close: "Zamknij",
    popup_on: "okienko",
    popup_off: "bez okienka",
    popup_hint: "Okienko „Ktoś dzwoni” na tym urządzeniu (wł./wył.)",
    popup_no_cam: "Brak podglądu w okienku: na tym urządzeniu otwórz raz kartę domofonu z kamerą i z call_popup: true.",
    stop: "Zakończ",
    hold: "Przytrzymaj, żeby mówić",
    open: "Otwórz furtkę",
    gate: "Otwórz bramę",
    courier_on: "Automat: wł.",
    courier_off: "Automat: wył.",
    courier_hint: "Automat dla kuriera: sam odpowiada na dzwonek „proszę zostawić paczkę pod drzwiami” (nie otwiera furtki)",
    no_tts: "Brak silnika TTS – dodaj integrację TTS albo ustaw tts_engine w karcie.",
    replies: [
      { key: "courier", name: "Wpuść kuriera", icon: "mdi:package-variant", open_door: true },
      { key: "leave", name: "Zostaw pod drzwiami", icon: "mdi:package-down" },
      { key: "coming", name: "Zaraz schodzę", icon: "mdi:run-fast" },
    ],
    tts_no_lang: "Silnik TTS {engine} nie mówi w tym języku ({lang}). Wybierz inny język albo ustaw tts_engine.",
    connecting: "Łączenie z domofonem…",
    listen: "Dźwięk z furtki",
    talking: "Mówisz",
    idle: "Gotowy",
    mic_denied: "Brak dostępu do mikrofonu. Zezwól na mikrofon dla tej strony / aplikacji (wymagane HTTPS).",
    no_https: "Mikrofon działa tylko przez HTTPS (lub localhost).",
    not_setup: "Integracja Dahua VTO Talk nie jest skonfigurowana.",
    packets: "pakiety",
    gaps: "przerwy",
    boost: "wzmocnienie",
    ended: "Połączenie zakończone",
    no_entity: "Nie ma takiej encji kamery",
    sent: "Wysłano",
    loudest: "max głośność",
    silent: "⚠ mikrofon dawał ciszę – sprawdź uprawnienia mikrofonu albo spróbuj w Safari",
    playback: "▶ Odsłuchaj, co poszło do furtki",
    no_recording: "Brak nagrania (zaktualizuj integrację i zrestartuj HA)",
    diag_no_video: "🔊 nie znalazłem odtwarzacza wideo w podglądzie",
    tap_again: "Podgląd przełączony na WebRTC – stuknij 🔊 jeszcze raz, żeby włączyć dźwięk",
    diag_audio: "ścieżka dźwięku",
    diag_muted: "wyciszony",
    diag_volume: "głośność",
    diag_paused: "zatrzymany",
    diag_playing: "gra",
    yes: "tak",
    no: "nie",
    history: "historia",
    history_title: "Historia dzwonków",
    history_empty: "Nikt jeszcze nie dzwonił.",
    history_hint: "Kto i kiedy dzwonił",
    today: "dziś",
    yesterday: "wczoraj",
    outcome: {
      missed: "Nikt nie odebrał", answered: "Odebrane", declined: "Odrzucone", auto: "Automat dla kuriera",
      courier: "Wpuszczony kurier", leave: "Zostaw pod drzwiami", coming: "Zaraz schodzę", open: "Otwarta furtka",
    },
    by_phone: "z telefonu",
    photo: "Zdjęcie",
    photo_saved: "Zapisane",
    photo_hint: "Zapisz zdjęcie tego, kto stoi przy furtce (trafia do historii dzwonków)",
    photos_more: "zdjęcia zrobione w trakcie",
  },
  en: {
    talk: "Talk",
    door: "Gate",
    answer: "Answer",
    decline: "Decline",
    hangup: "Hang up",
    mic_on: "Mic",
    mic_off: "Mic off",
    mic_muted: "Muted",
    listen_short: "Sound",
    sound_on: "Sound on",
    live: "live",
    muted_short: "muted",
    ringing: "Someone is at the gate",
    in_call: "Call",
    answered_elsewhere: "Answered on another screen",
    close: "Close",
    popup_on: "popup",
    popup_off: "no popup",
    popup_hint: "\"Someone is ringing\" popup on this device (on/off)",
    popup_no_cam: "No preview in the popup: open the door card with a camera and call_popup: true once on this device.",
    stop: "Stop",
    hold: "Hold to talk",
    open: "Open gate",
    gate: "Open driveway",
    courier_on: "Autopilot: on",
    courier_off: "Autopilot: off",
    courier_hint: "Courier autopilot: answers the bell with \"please leave the parcel at the door\" (never opens the gate)",
    no_tts: "No TTS engine – add a TTS integration or set tts_engine in the card.",
    replies: [
      { key: "courier", name: "Let the courier in", icon: "mdi:package-variant", open_door: true },
      { key: "leave", name: "Leave at the door", icon: "mdi:package-down" },
      { key: "coming", name: "Coming down", icon: "mdi:run-fast" },
    ],
    tts_no_lang: "The TTS engine {engine} does not speak this language ({lang}). Pick another language or set tts_engine.",
    connecting: "Connecting to the door…",
    listen: "Door audio",
    talking: "Talking",
    idle: "Ready",
    mic_denied: "Microphone access denied. Allow the microphone for this page / app (HTTPS required).",
    no_https: "The microphone only works over HTTPS (or localhost).",
    not_setup: "Dahua VTO Talk is not set up.",
    packets: "packets",
    gaps: "gaps",
    boost: "boost",
    ended: "Call ended",
    no_entity: "Camera entity not found",
    sent: "Sent",
    loudest: "loudest",
    silent: "⚠ the microphone gave silence – check mic permission or try Safari",
    playback: "▶ Play back what went to the gate",
    no_recording: "No recording (update the integration and restart HA)",
    diag_no_video: "🔊 no video player found in the preview",
    tap_again: "Preview switched to WebRTC – tap 🔊 once more to turn the sound on",
    diag_audio: "audio track",
    diag_muted: "muted",
    diag_volume: "volume",
    diag_paused: "paused",
    diag_playing: "playing",
    yes: "yes",
    no: "no",
    history: "history",
    history_title: "Ring history",
    history_empty: "Nobody has rung yet.",
    history_hint: "Who rang and when",
    today: "today",
    yesterday: "yesterday",
    outcome: {
      missed: "Missed", answered: "Answered", declined: "Declined", auto: "Courier autopilot",
      courier: "Courier let in", leave: "Leave at the door", coming: "Coming down", open: "Gate opened",
    },
    by_phone: "from the phone",
    photo: "Picture",
    photo_saved: "Saved",
    photo_hint: "Save a picture of who is at the gate (kept in the ring history)",
    photos_more: "pictures taken during the call",
  },
  it: {
    talk: "Parla",
    door: "Cancello",
    answer: "Rispondi",
    decline: "Rifiuta",
    hangup: "Riaggancia",
    mic_on: "Microfono",
    mic_off: "Microfono spento",
    mic_muted: "Muto",
    listen_short: "Audio",
    sound_on: "Audio attivo",
    live: "live",
    muted_short: "muto",
    ringing: "Qualcuno è al cancello",
    in_call: "Chiamata",
    answered_elsewhere: "Risposto da un altro schermo",
    close: "Chiudi",
    popup_on: "popup",
    popup_off: "no popup",
    popup_hint: "Popup \"Stanno suonando\" su questo dispositivo (on/off)",
    popup_no_cam: "Nessuna anteprima nel popup: apri una volta su questo dispositivo la card del citofono con una telecamera e call_popup: true.",
    stop: "Stop",
    hold: "Tieni premuto per parlare",
    open: "Apri cancello",
    gate: "Apri il passo carraio",
    courier_on: "Automatico: on",
    courier_off: "Automatico: off",
    courier_hint: "Risposta automatica per il corriere: risponde al campanello con \"lasci il pacco davanti alla porta\" (non apre mai il cancello)",
    no_tts: "Nessun motore TTS: aggiungi un'integrazione TTS o imposta tts_engine nella card.",
    replies: [
      { key: "courier", name: "Fai entrare il corriere", icon: "mdi:package-variant", open_door: true },
      { key: "leave", name: "Lascia davanti alla porta", icon: "mdi:package-down" },
      { key: "coming", name: "Arrivo subito", icon: "mdi:run-fast" },
    ],
    tts_no_lang: "Il motore TTS {engine} non parla questa lingua ({lang}). Scegli un'altra lingua o imposta tts_engine.",
    connecting: "Connessione al videocitofono…",
    listen: "Audio del cancello",
    talking: "In conversazione",
    idle: "Pronto",
    mic_denied: "Accesso al microfono negato. Consenti il microfono per questa pagina / app (serve HTTPS).",
    no_https: "Il microfono funziona solo via HTTPS (o localhost).",
    not_setup: "Dahua VTO Talk non è configurato.",
    packets: "pacchetti",
    gaps: "buchi",
    boost: "amplificazione",
    ended: "Chiamata terminata",
    no_entity: "Entità telecamera non trovata",
    sent: "Inviato",
    loudest: "picco",
    silent: "⚠ il microfono ha dato silenzio – controlla il permesso del microfono o prova Safari",
    playback: "▶ Riascolta cosa è arrivato al cancello",
    no_recording: "Nessuna registrazione (aggiorna l'integrazione e riavvia HA)",
    diag_no_video: "🔊 nessun player video trovato nell'anteprima",
    tap_again: "Anteprima passata a WebRTC – tocca 🔊 ancora una volta per attivare l'audio",
    diag_audio: "traccia audio",
    diag_muted: "muto",
    diag_volume: "volume",
    diag_paused: "in pausa",
    diag_playing: "in riproduzione",
    yes: "sì",
    no: "no",
    history: "storico",
    history_title: "Storico squilli",
    history_empty: "Non ha ancora suonato nessuno.",
    history_hint: "Chi ha suonato e quando",
    today: "oggi",
    yesterday: "ieri",
    outcome: {
      missed: "Persa", answered: "Risposta", declined: "Rifiutata", auto: "Risposta automatica corriere",
      courier: "Corriere fatto entrare", leave: "Lascia davanti alla porta", coming: "Arrivo subito", open: "Cancello aperto",
    },
    by_phone: "dal telefono",
    photo: "Foto",
    photo_saved: "Salvata",
    photo_hint: "Salva una foto di chi è al cancello (tenuta nello storico squilli)",
    photos_more: "foto scattate durante la chiamata",
  },
  fr: {
    talk: "Parler",
    door: "Portail",
    answer: "Répondre",
    decline: "Refuser",
    hangup: "Raccrocher",
    mic_on: "Micro",
    mic_off: "Micro coupé",
    mic_muted: "Coupé",
    listen_short: "Son",
    sound_on: "Son activé",
    live: "en direct",
    muted_short: "coupé",
    ringing: "Quelqu'un est devant le portail",
    in_call: "Conversation",
    answered_elsewhere: "Répondu sur un autre écran",
    close: "Fermer",
    popup_on: "popup",
    popup_off: "sans popup",
    popup_hint: "Popup « Quelqu'un sonne » sur cet appareil (activé/désactivé)",
    popup_no_cam: "Pas d'aperçu dans le popup : ouvrez une fois la carte du portail avec une caméra et call_popup: true sur cet appareil.",
    stop: "Arrêter",
    hold: "Maintenir pour parler",
    open: "Ouvrir le portail",
    gate: "Ouvrir l'allée",
    courier_on: "Autopilote : activé",
    courier_off: "Autopilote : désactivé",
    courier_hint: "Autopilote livreur : répond à la sonnette par « veuillez laisser le colis devant la porte » (n'ouvre jamais le portail)",
    no_tts: "Aucun moteur TTS – ajoutez une intégration TTS ou définissez tts_engine dans la carte.",
    replies: [
      { key: "courier", name: "Faites entrer le livreur", icon: "mdi:package-variant", open_door: true },
      { key: "leave", name: "Laissez au portail", icon: "mdi:package-down" },
      { key: "coming", name: "J'arrive", icon: "mdi:run-fast" },
    ],
    tts_no_lang: "Le moteur TTS {engine} ne parle pas cette langue ({lang}). Choisissez une autre langue ou définissez tts_engine.",
    connecting: "Connexion au portail…",
    listen: "Audio du portail",
    talking: "Vous parlez",
    idle: "Prêt",
    mic_denied: "Accès au microphone refusé. Autorisez le micro pour cette page / application (HTTPS requis).",
    no_https: "Le microphone ne fonctionne qu'en HTTPS (ou localhost).",
    not_setup: "L'intégration Dahua VTO Talk n'est pas configurée.",
    packets: "paquets",
    gaps: "intervalles",
    boost: "amplification",
    ended: "Appel terminé",
    no_entity: "Entité caméra introuvable",
    sent: "Envoyé",
    loudest: "volume max",
    silent: "⚠ le microphone n'a capté que du silence – vérifiez l'autorisation micro ou essayez Safari",
    playback: "▶ Réécouter ce qui est parti au portail",
    no_recording: "Aucun enregistrement (mettez à jour l'intégration et redémarrez HA)",
    diag_no_video: "🔊 aucun lecteur vidéo trouvé dans l'aperçu",
    tap_again: "Aperçu basculé en WebRTC – touchez 🔊 encore une fois pour activer le son",
    diag_audio: "piste audio",
    diag_muted: "coupé",
    diag_volume: "volume",
    diag_paused: "en pause",
    diag_playing: "lecture",
    yes: "oui",
    no: "non",
    history: "historique",
    history_title: "Historique des sonneries",
    history_empty: "Personne n'a encore sonné.",
    history_hint: "Qui a sonné et quand",
    today: "aujourd'hui",
    yesterday: "hier",
    outcome: {
      missed: "Sans réponse", answered: "Répondu", declined: "Refusé", auto: "Autopilote livreur",
      courier: "Livreur entré", leave: "Laissé au portail", coming: "J'arrive", open: "Portail ouvert",
    },
    by_phone: "depuis le téléphone",
    photo: "Photo",
    photo_saved: "Enregistrée",
    photo_hint: "Enregistrer une photo de la personne au portail (conservée dans l'historique)",
    photos_more: "photos prises pendant l'appel",
  },
};

class DahuaVtoTalkCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._state = "idle";
    this._status = "";
    this._error = "";
    this._level = 0;
    this._stats = null;
    this._built = false;
  }

  static getConfigElement() {
    defineEditor();
    return document.createElement(EDITOR_TAG);
  }

  static getStubConfig(hass) {
    const cams = Object.keys(hass.states).filter((e) => e.startsWith("camera."));
    const main = cams.find((e) => /main|domofon|door|vto/i.test(e)) || cams[0];
    const open = Object.keys(hass.states).find((e) => e.startsWith("button.") && /open_door/i.test(e));
    const cfg = {};
    if (main) cfg.camera_entity = main;
    if (open) cfg.open_door_entity = open;
    return cfg;
  }

  setConfig(config) {
    this._config = { mode: "toggle", mute_while_talking: false, ...config };
    if (!config.popup) {
      // the popup on this device looks like the card that switched it on
      // (or, without call_popup, the last card shown here)
      const { popup, call_popup, ...keep } = config;
      if (config.call_popup === true || storageGet(POPUP_CONFIG + "_pinned") !== "1") {
        storageSet(POPUP_CONFIG, JSON.stringify(keep));
      }
      if (config.call_popup === true) storageSet(POPUP_CONFIG + "_pinned", "1");
    }
    this._built = false;
    if (this._hass) this._build();
  }

  get hass() {
    return this._hass;
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (!this._built) this._build();
    if (this._camera) {
      this._camera.hass = hass;
      if (this._config.camera_entity && !this._config.camera_card && "stateObj" in this._camera) {
        const obj = hass.states[this._config.camera_entity];
        if (obj && this._camera.stateObj !== obj) this._camera.stateObj = obj;
      }
    }
    if (first) this._render();
    if (this._listening || this._state === "talking") {
      clearTimeout(this._muteSyncTimer);
      this._muteSyncTimer = setTimeout(() => this._syncMute(), 400);
    }
    this._updateCourier();
    this._updateHistory();
    if (!this._config.popup && popupEnabled()) Ringer.maybePreview(ringSettings(hass, this._config));
    if (this._listening) {
      const db = this._previewGainDb();
      if (db !== this._lastBoostDb) {
        this._lastBoostDb = db;
        this._startBoost();
      }
    }
  }

  get _hasCam() {
    return !!(this._config && (this._config.camera_entity || this._config.camera_card));
  }

  getCardSize() {
    return this._hasCam ? 6 : 2;
  }

  get _t() {
    const lang = (this._hass && this._hass.language) || "en";
    return TEXT[String(lang).slice(0, 2)] || TEXT.en;
  }

  connectedCallback() {
    if (!this._onCall) {
      this._onCall = (ev) => this._callChanged(ev.detail);
    }
    window.addEventListener("dahua-vto-call", this._onCall);
    const known = CallWatcher.last;
    if (known) this._callChanged(known);
  }

  disconnectedCallback() {
    if (this._onCall) window.removeEventListener("dahua-vto-call", this._onCall);
    this._stopTalk();
    this._tickClock(false);
  }

  // ------------------------------------------------------------- calls

  _callChanged(info) {
    if (!info || (this._config && this._config.entry_id && info.entry_id !== this._config.entry_id)) return;
    this._call = info;
    if (info.state === "idle" && this._inCall) {
      this._endCall(); // hung up elsewhere / timed out
      return;
    }
    if (this._built) this._render();
  }

  _callAction(action) {
    try {
      const msg = Object.assign({ type: "dahua_vto_talk/call_action", action, client: CLIENT_ID },
        this._config.entry_id ? { entry_id: this._config.entry_id } : {});
      Promise.resolve(this._hass.callWS(msg)).catch(() => {});
    } catch (e) { /* the call still works locally */ }
  }

  _answer() {
    // everything that needs the tap (iOS) happens synchronously here
    Ringer.stop();
    this._inCall = true;
    this._micMuted = false;
    this._callStart = Date.now();
    this._startTalk();
    this._setListening(true);
    this._callAction("answer");
    this._preferWebRtc("tap").then((switched) => switched && this._afterSwitch());
    this._render();
  }

  _decline() {
    Ringer.stop();
    this._callAction("decline");
    this._closePopup();
  }

  _hangup() {
    this._callAction("hangup");
    this._endCall();
  }

  _endCall() {
    this._inCall = false;
    this._micMuted = false;
    if (this._state !== "idle") this._stopTalk();
    this._setListening(false);
    this._render();
    this._closePopup();
  }

  _toggleMic() {
    if (this._state === "idle") {
      this._micMuted = false;
      this._startTalk(); // the talk channel had ended: open it again
    } else {
      this._micMuted = !this._micMuted;
    }
    this._render();
  }

  _closePopup() {
    if (this._config && this._config.popup) {
      this.dispatchEvent(new window.CustomEvent("dahua-vto-popup-close", { bubbles: true, composed: true }));
    }
  }

  _tickClock(on) {
    if (on && !this._clock) this._clock = setInterval(() => this._render(), 1000);
    if (!on && this._clock) { clearInterval(this._clock); this._clock = null; }
  }

  // ---------------------------------------------------------------- UI

  async _build() {
    if (!this._config || !this._hass) return;
    this._built = true;
    const t = this._t;
    const c = this._config;
    const popup = !!c.popup;
    if (popup) this.setAttribute("popup", "");
    const icon = (name) => `<ha-icon icon="${name}"></ha-icon>`;
    const esc = (v) => String(v).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
    const ctl = (id, cls, ic, label, extra = "") =>
      `<button class="ctl ${cls}" id="${id}" ${extra}><span class="ic">${icon(ic)}</span><span class="lb" id="${id}lb">${label}</span></button>`;
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; }
        ha-card { overflow: hidden; position: relative; }
        .hist { position: absolute; inset: 0; z-index: 5; display: flex; flex-direction: column;
          background: var(--ha-card-background, var(--card-background-color, #1c1c1c)); }
        .hist[hidden] { display: none; }
        .hhead { display: flex; align-items: center; padding: 12px 12px 8px 16px; font-size: 16px; font-weight: 600; }
        .hhead span { flex: 1; }
        .hclose { border: 0; background: var(--secondary-background-color, #333); color: var(--primary-text-color);
          width: 34px; height: 34px; border-radius: 50%; cursor: pointer; display: grid; place-items: center; }
        .hbig { padding: 0 12px 8px; cursor: zoom-out; }
        .hbig[hidden] { display: none; }
        .hbig img { width: 100%; border-radius: 12px; display: block; background: #000; }
        .hlist { overflow-y: auto; padding: 0 8px 12px; flex: 1; }
        .hrow { display: flex; gap: 12px; align-items: center; padding: 8px; border-radius: 12px; }
        .hrow + .hrow { border-top: 1px solid var(--divider-color, rgba(255,255,255,.08)); }
        .hthumb { width: 96px; height: 60px; border-radius: 8px; background: #000 center/cover no-repeat; flex: 0 0 96px;
          border: 0; padding: 0; cursor: zoom-in; display: grid; place-items: center; color: #777; }
        .hthumb.none { cursor: default; background: var(--secondary-background-color, #333); }
        .htxt { flex: 1; min-width: 0; }
        .hphotos { display: flex; gap: 6px; margin-top: 6px; flex-wrap: wrap; }
        .hmini { width: 44px; height: 28px; border-radius: 6px; border: 0; padding: 0; cursor: zoom-in;
          background: #000 center/cover no-repeat; }
        .htime { font-size: 15px; font-weight: 600; }
        .hout { font-size: 13px; color: var(--secondary-text-color); display: flex; gap: 6px; align-items: center; margin-top: 2px; }
        .hout ha-icon { --mdc-icon-size: 16px; }
        .hout.ok ha-icon { color: var(--success-color, #43a047); }
        .hout.miss ha-icon { color: var(--warning-color, #f57c00); }
        .hout.no ha-icon { color: var(--error-color, #e53935); }
        .hout.auto ha-icon { color: var(--info-color, #039be5); }
        .hempty { padding: 24px 16px; color: var(--secondary-text-color); text-align: center; }
        .stage { position: relative; background: #000; }
        .cam { position: relative; background: #000; min-height: 40px; }
        .cam .msg { color: #fff; padding: 16px; font-size: 14px; }
        .cam ha-card { border-radius: 0; border: 0; box-shadow: none; }
        .top { position: absolute; top: 10px; left: 10px; right: 10px; display: flex; gap: 8px;
          align-items: center; pointer-events: none; z-index: 2; }
        .top .spacer { flex: 1; }
        .chip { pointer-events: auto; display: inline-flex; gap: 6px; align-items: center; border: 0;
          background: rgba(0, 0, 0, .55); color: #fff; border-radius: 999px; padding: 5px 11px; font: inherit;
          font-size: 13px; -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px); }
        .chip ha-icon { --mdc-icon-size: 16px; }
        button.chip { cursor: pointer; }
        .chip .dot { width: 8px; height: 8px; border-radius: 50%; background: #9e9e9e; }
        .chip.on .dot { background: #e53935; animation: pulse 1.4s infinite; }
        .ringbar { position: absolute; left: 0; right: 0; bottom: 0; padding: 22px 14px 10px; z-index: 2;
          background: linear-gradient(transparent, rgba(0, 0, 0, .8)); color: #fff; font-weight: 600;
          display: flex; gap: 8px; align-items: center; font-size: 15px; pointer-events: none; }
        .ringbar[hidden] { display: none; }
        .ringbar .bell { display: inline-flex; animation: shake 1s infinite; }
        .ringbar.call .bell { animation: none; }
        .replies { padding: 10px 14px 2px; }
        .rgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
        .reply { display: flex; align-items: center; justify-content: center; gap: 10px; min-height: 56px; padding: 12px 16px;
          border-radius: 16px; cursor: pointer; font: inherit; font-size: 16px; font-weight: 500; line-height: 1.2; text-align: left;
          color: var(--primary-text-color); background: var(--secondary-background-color, rgba(127,127,127,.12));
          border: 1px solid var(--divider-color, rgba(127,127,127,.25)); --mdc-icon-size: 24px; }
        .reply ha-icon { flex: none; color: var(--primary-color, #03a9f4); }
        .reply:active { transform: scale(.97); }
        .reply.busy { opacity: .55; pointer-events: none; }
        .reply.done { border-color: #2e7d32; box-shadow: 0 0 0 2px rgba(46,125,50,.35) inset; }
        .controls { display: flex; justify-content: center; gap: 12px; padding: 16px 12px 6px; flex-wrap: wrap; }
        .ctl { display: flex; flex-direction: column; align-items: center; gap: 6px; background: none; border: 0;
          color: var(--primary-text-color); cursor: pointer; font: inherit; font-size: 12px; min-width: 66px;
          -webkit-tap-highlight-color: transparent; user-select: none; -webkit-user-select: none;
          touch-action: manipulation; padding: 0; }
        .ctl[hidden] { display: none; }
        .ctl .ic { width: 60px; height: 60px; border-radius: 50%; display: flex; align-items: center;
          justify-content: center; background: var(--secondary-background-color, #3a3a3a);
          transition: transform .1s, background .2s; --mdc-icon-size: 28px; }
        .ctl:active .ic { transform: scale(.93); }
        .ctl.on .ic { background: var(--info-color, #039be5); color: #fff; }
        .ctl.courier.on .ic { background: #2e7d32; color: #fff; }
        .ctl.green .ic { background: #2e7d32; color: #fff; }
        .ctl.red .ic, .ctl.talking .ic, .ctl.muted .ic { background: #c62828; color: #fff; }
        .ctl.busy .ic { opacity: .65; }
        .ctl.big .ic { width: 72px; height: 72px; --mdc-icon-size: 32px; }
        .ctl.answer .ic { animation: ring 1.3s infinite; }
        .ctl.open .ic { background: var(--primary-color); color: var(--text-primary-color, #fff); }
        :host([popup]) .ctl .ic { width: 72px; height: 72px; --mdc-icon-size: 32px; }
        :host([popup]) .ctl { font-size: 14px; min-width: 84px; }
        .status { padding: 4px 16px 12px; font-size: 13px; color: var(--secondary-text-color); display: flex;
          gap: 8px; align-items: center; justify-content: center; text-align: center; }
        .status.err { color: var(--error-color, #c62828); }
        .meter { flex: 0 0 60px; height: 6px; background: var(--divider-color); border-radius: 3px; overflow: hidden; }
        .meter > div { height: 100%; width: 0; background: var(--success-color, #2e7d32); transition: width .1s; }
        .summary { padding: 0 16px 12px; font-size: 13px; color: var(--secondary-text-color); display: flex; gap: 8px;
          align-items: center; justify-content: center; flex-wrap: wrap; }
        .summary[hidden] { display: none; }
        .summary.warn { color: var(--warning-color, #f57c00); }
        .summary button { border: 0; border-radius: 16px; padding: 6px 12px; font-size: 13px; cursor: pointer;
          background: var(--secondary-background-color, #444); color: var(--primary-text-color); }
        @keyframes pulse { 0%, 100% { opacity: 1 } 50% { opacity: .3 } }
        @keyframes shake { 0%, 100% { transform: rotate(0) } 25% { transform: rotate(16deg) } 75% { transform: rotate(-16deg) } }
        @keyframes ring { 0% { box-shadow: 0 0 0 0 rgba(46, 125, 50, .7) } 100% { box-shadow: 0 0 0 18px rgba(46, 125, 50, 0) } }
      </style>
      <ha-card>
        <div class="stage">
          ${this._hasCam ? '<div class="cam" id="cam"></div>'
            : `<div class="cam" id="cam" style="min-height:120px">${popup ? `<div class="msg" style="padding-top:56px">${t.popup_no_cam}</div>` : ""}</div>`}
          <div class="top">
            <span class="chip">${icon("mdi:doorbell-video")}<span>${c.title || t.door}</span></span>
            <span class="chip" id="live"><span class="dot"></span><span id="livelb">${t.muted_short}</span></span>
            <span class="spacer"></span>
            ${!popup && this._historyEntity() ? `<button class="chip" id="histchip" title="${t.history_hint}">${icon("mdi:history")}<span>${t.history}</span></button>` : ""}
            ${popup ? `<button class="chip" id="close" title="${t.close}">${icon("mdi:close")}</button>`
                    : `<button class="chip" id="popupchip" title="${t.popup_hint}">${icon("mdi:bell-ring-outline")}<span id="popuplb"></span></button>`}
          </div>
          <div class="ringbar" id="ringbar" hidden><span class="bell">${icon("mdi:bell-ring")}</span><span id="ringtxt"></span></div>
        </div>
        <div class="controls" id="controls">
          ${ctl("answer", "green big answer", "mdi:phone", t.answer)}
          ${ctl("decline", "red", "mdi:phone-cancel", t.decline)}
          ${this._hasCam ? ctl("listen", "", "mdi:volume-off", t.listen_short, `title="${t.listen}"`) : ""}
          ${ctl("talk", "", "mdi:microphone", c.mode === "hold" ? t.hold : t.talk)}
          ${ctl("mute", "", "mdi:microphone", t.mic_on)}
          ${c.open_door_entity ? ctl("open", "open", "mdi:lock-open-variant", t.open) : ""}
          ${c.gate_entity ? ctl("gate", "open", "mdi:gate-open", c.gate_name ? esc(c.gate_name) : t.gate) : ""}
          ${this._courierEntity() ? ctl("courier", "courier", "mdi:package-variant-closed", t.courier_off, `title="${t.courier_hint}"`) : ""}
          ${c.snapshot_button !== false ? ctl("photo", "photo", "mdi:camera", t.photo, `title="${t.photo_hint}"`) : ""}
          ${ctl("hangup", "red big", "mdi:phone-hangup", t.hangup)}
        </div>
        ${this._replies().length ? `<div class="replies" id="replies">
          <div class="rgrid">${this._replies().map((r, i) =>
          `<button class="reply" data-reply="${i}">${icon(r.icon || (r.open_door ? "mdi:lock-open-variant" : "mdi:message-text-outline"))}<span>${esc(r.name || r.message || "")}</span></button>`).join("")}</div></div>` : ""}
        <div class="status" id="status"><div class="meter"><div id="lvl"></div></div><span id="stxt">${t.idle}</span></div>
        <div class="summary" id="summary" hidden><span id="sumtxt"></span><button id="playback">${t.playback}</button></div>
        <div class="hist" id="hist" hidden>
          <div class="hhead"><span>${t.history_title}</span><button class="hclose" id="histclose" title="${t.close}">${icon("mdi:close")}</button></div>
          <div class="hbig" id="histbig" hidden><img alt=""></div>
          <div class="hlist" id="histlist"></div>
        </div>
      </ha-card>`;
    const $ = (id) => this.shadowRoot.getElementById(id);
    const talk = $("talk");
    if (c.mode === "hold") {
      talk.addEventListener("pointerdown", (e) => { e.preventDefault(); this._startTalk(); });
      for (const ev of ["pointerup", "pointercancel", "pointerleave"]) {
        talk.addEventListener(ev, () => this._stopTalk());
      }
      talk.addEventListener("contextmenu", (e) => e.preventDefault());
    } else {
      talk.addEventListener("click", () => (this._state === "idle" ? this._startTalk() : this._stopTalk()));
    }
    const open = $("open");
    if (open) open.addEventListener("click", () => this._openDoor());
    const gate = $("gate");
    if (gate) gate.addEventListener("click", () => this._openDoor(this._config.gate_entity));
    const photo = $("photo");
    if (photo) photo.addEventListener("click", () => this._takePhoto(photo));
    const courier = $("courier");
    if (courier) {
      courier.addEventListener("click", () => {
        const id = this._courierEntity();
        if (id) this._hass.callService("switch", "toggle", { entity_id: id }).catch((e) => { this._error = String((e && e.message) || e); this._render(); });
      });
      this._updateCourier();
    }
    const replies = $("replies");
    if (replies) {
      replies.addEventListener("click", (e) => {
        const b = e.target.closest("[data-reply]");
        if (b) this._quickReply(Number(b.dataset.reply), b);
      });
    }
    const listen = $("listen");
    if (listen) {
      listen.addEventListener("click", () => {
        this._setListening(!this._listening);
        if (this._listening) {
          this._preferWebRtc("tap").then(async (switched) => {
            if (switched && (await this._afterSwitch())) return;
            setTimeout(() => this._checkPreviewAudio(), 1500);
          });
        }
      });
    }
    $("answer").addEventListener("click", () => this._answer());
    $("decline").addEventListener("click", () => this._decline());
    $("mute").addEventListener("click", () => this._toggleMic());
    $("hangup").addEventListener("click", () => this._hangup());
    const histchip = $("histchip");
    if (histchip) histchip.addEventListener("click", () => this._showHistory(true));
    const histclose = $("histclose");
    if (histclose) histclose.addEventListener("click", () => this._showHistory(false));
    const histlist = $("histlist");
    if (histlist) {
      histlist.addEventListener("click", (e) => {
        const b = e.target.closest("[data-img]");
        if (b && b.dataset.img) this._bigImage(b.dataset.img);
      });
    }
    const histbig = $("histbig");
    if (histbig) histbig.addEventListener("click", () => { histbig.hidden = true; });
    const close = $("close");
    if (close) close.addEventListener("click", () => (this._inCall ? this._hangup() : this._closePopup()));
    const chip = $("popupchip");
    if (chip) {
      chip.addEventListener("click", () => {
        const on = !popupEnabled();
        popupEnabled(on);
        if (on) {
          // the tap also unlocks sound on this tablet; play the ringtone once
          Ringer.unlock();
          Ringer.play(ringSettings(this._hass, this._config));
        }
        this._render();
      });
    }
    $("playback").addEventListener("click", () => this._playBack());
    this._render();
    await this._mountCamera();
  }

  async _mountCamera() {
    const entity = this._config.camera_entity;
    const holder = this.shadowRoot.getElementById("cam");
    if (!holder) return;
    if (this._config.camera_card) {
      // a user-chosen card (e.g. custom:webrtc-camera with a light sub stream)
      if (!holder._llRebuild) {
        // a custom card whose JS is not loaded yet comes back as an error card
        // that fires "ll-rebuild" once the element is defined: mount again then
        holder._llRebuild = true;
        holder.addEventListener("ll-rebuild", (ev) => {
          ev.stopPropagation();
          this._mountCamera();
        });
      }
      try {
        const type = String(this._config.camera_card.type || "");
        if (type.startsWith("custom:")) {
          await Promise.race([
            customElements.whenDefined(type.slice(7)),
            new Promise((r) => setTimeout(r, 5000)),
          ]);
        }
        const helpers = await window.loadCardHelpers();
        const el = await helpers.createCardElement(this._config.camera_card);
        el.hass = this._hass;
        holder.innerHTML = "";
        holder.appendChild(el);
        this._camera = el;
        this._preferWebRtcOnLoad();
      } catch (e) {
        holder.innerHTML = `<div class="msg">camera_card: ${String(e && e.message || e)}</div>`;
      }
      return;
    }
    if (!entity) return;
    if (!this._hass.states[entity]) {
      holder.innerHTML = `<div class="msg">${this._t.no_entity}: ${entity}</div>`;
      return;
    }
    try {
      // make sure the frontend has loaded its camera components
      if (!customElements.get("ha-camera-stream") && window.loadCardHelpers) {
        const helpers = await window.loadCardHelpers();
        const tmp = await helpers.createCardElement({ type: "picture-entity", entity, camera_view: "live" });
        tmp.hass = this._hass;
      }
      await Promise.race([customElements.whenDefined("ha-camera-stream"), new Promise((r) => setTimeout(r, 4000))]);
    } catch (e) { /* fall through */ }
    let el;
    if (customElements.get("ha-camera-stream")) {
      el = document.createElement("ha-camera-stream");
      el.hass = this._hass;
      el.stateObj = this._hass.states[entity];
      el.controls = true;
      // iOS (and Safari) refuse to autoplay video with sound: the picture
      // stays black. Start muted; the 🔊 button or "Talk" turns sound on.
      el.muted = true;
      el.allowExoPlayer = true;
      el.style.display = "block";
    } else if (window.loadCardHelpers) {
      const helpers = await window.loadCardHelpers();
      el = await helpers.createCardElement({ type: "picture-entity", entity, camera_view: "live", show_name: false, show_state: false });
      el.hass = this._hass;
    }
    if (el) {
      holder.innerHTML = "";
      holder.appendChild(el);
      this._camera = el;
    }
  }

  _render() {
    const root = this.shadowRoot;
    const t = this._t;
    const talk = root.getElementById("talk");
    const stxt = root.getElementById("stxt");
    const status = root.getElementById("status");
    const lvl = root.getElementById("lvl");
    if (!talk || !stxt) return;
    const $ = (id) => root.getElementById(id);
    const setIcon = (id, name) => {
      const el = root.querySelector(`#${id} ha-icon`);
      if (el && el.getAttribute("icon") !== name) el.setAttribute("icon", name);
    };
    const show = (id, on) => { const el = $(id); if (el) el.hidden = !on; };
    const call = this._call || {};
    const ringing = call.state === "ringing" && !this._inCall;
    const inCall = !!this._inCall;
    const elsewhere = call.state === "answered" && call.by && call.by !== CLIENT_ID && !inCall;
    show("answer", ringing);
    show("decline", ringing);
    show("talk", !ringing && !inCall);
    show("mute", inCall);
    show("hangup", inCall);
    show("photo", ringing || inCall);
    talk.classList.toggle("talking", this._state !== "idle");
    talk.classList.toggle("busy", this._state === "connecting");
    if (this._config.mode !== "hold") {
      $("talklb").textContent = this._state === "idle" ? t.talk : t.stop;
      setIcon("talk", this._state === "idle" ? "mdi:microphone" : "mdi:stop");
    }
    const listen = $("listen");
    if (listen) {
      listen.classList.toggle("on", !!this._listening);
      setIcon("listen", this._listening ? "mdi:volume-high" : "mdi:volume-off");
      $("listenlb").textContent = this._listening ? t.sound_on : t.listen_short;
    }
    const mute = $("mute");
    if (mute) {
      const off = this._micMuted || this._state === "idle";
      mute.classList.toggle("muted", !!this._micMuted);
      mute.classList.toggle("on", !off);
      setIcon("mute", off ? "mdi:microphone-off" : "mdi:microphone");
      $("mutelb").textContent = this._micMuted ? t.mic_muted : this._state === "idle" ? t.mic_off : t.mic_on;
    }
    const live = $("live");
    if (live) {
      live.classList.toggle("on", !!this._listening);
      $("livelb").textContent = this._listening ? t.live : t.muted_short;
    }
    const popuplb = $("popuplb");
    if (popuplb) popuplb.textContent = popupEnabled() ? t.popup_on : t.popup_off;
    const ringbar = $("ringbar");
    if (ringbar) {
      const since = inCall ? this._callStart : call.since ? Date.parse(call.since) : null;
      const secs = since ? Math.max(0, Math.round((Date.now() - since) / 1000)) : 0;
      const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
      ringbar.hidden = !(ringing || inCall || elsewhere);
      ringbar.classList.toggle("call", inCall || elsewhere);
      const bell = ringbar.querySelector("ha-icon");
      const want = inCall ? "mdi:phone-in-talk" : elsewhere ? "mdi:phone-check" : "mdi:bell-ring";
      if (bell && bell.getAttribute("icon") !== want) bell.setAttribute("icon", want);
      $("ringtxt").textContent = inCall ? `${t.in_call} · ${clock}` : elsewhere ? t.answered_elsewhere : `${t.ringing} · ${clock}`;
    }
    this._tickClock((ringing || inCall) && this.isConnected);
    let text = t.idle;
    if (this._error) text = this._error;
    else if (this._state === "connecting") text = t.connecting;
    else if (this._state === "talking") {
      text = `${t.talking}${this._codec ? " • " + this._codec : ""}`;
      if (this._stats) {
        text += ` • ${t.packets}: ${this._stats.packets_sent}`;
        if (this._stats.underruns) text += ` • ${t.gaps}: ${this._stats.underruns}`;
      }
    } else if (this._status) text = this._status;
    stxt.textContent = text;
    status.classList.toggle("err", !!this._error);
    const summary = root.getElementById("summary");
    if (summary) {
      const s = this._summary;
      summary.hidden = !s || this._state !== "idle";
      if (s) {
        const quiet = s.peak < 0.02;
        summary.classList.toggle("warn", quiet);
        root.getElementById("sumtxt").textContent =
          `${t.sent} ${s.seconds.toFixed(1)} s • ${t.loudest} ${Math.round(s.peak * 100)}%` + (quiet ? ` • ${t.silent}` : "");
      }
    }
    // square root so normal speech (peaks around 0.05-0.3) is clearly visible
    if (lvl) lvl.style.width = `${Math.min(100, Math.round(Math.sqrt(this._level) * 130))}%`;
  }

  // Safari (and Chrome) hide the device's local IP from WebRTC until the page
  // has been allowed to use the microphone. Away from that, WebRTC to go2rtc
  // often cannot connect, the WebRTC Camera card falls back to MSE, and on an
  // iPad MSE has no door sound. Asking for the microphone for a moment lifts
  // that, and the player is then reconnected so it can pick WebRTC.
  async _preferWebRtc(why) {
    if (this._config.prefer_webrtc === false || !this._config.camera_card) return false;
    const wc = this.shadowRoot.querySelector("webrtc-camera");
    if (!wc || typeof wc.onconnect !== "function" || typeof wc.ondisconnect !== "function") return false;
    if (wc.pcState === 1 || (wc.video && wc.video.srcObject)) return false; // already WebRTC
    if (typeof wc.mode === "string" && !wc.mode.includes("webrtc")) return false; // WebRTC not allowed
    if (this._rtcUnlock && why !== "tap") return false;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return false;
    try {
      const mic = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      mic.getTracks().forEach((tr) => tr.stop());
    } catch (e) {
      this._rtcUnlock = `mic: ${e && e.name}`;
      return false;
    }
    this._rtcUnlock = why;
    wc.ondisconnect();
    // the old websocket's close event must fire first (wsState is CLOSED then,
    // so the player ignores it); reconnecting earlier lets that event drop the
    // new connection
    await new Promise((r) => setTimeout(r, 600));
    if (!wc.ws && !wc.pc && wc.isConnected) wc.onconnect();
    return true;
  }

  // The new WebRTC picture starts after the tap, so browsers start it muted.
  // Unmuting needs another tap: say so instead of leaving silent "🔊".
  async _afterSwitch() {
    const wc = this.shadowRoot.querySelector("webrtc-camera");
    for (let i = 0; i < 25 && wc && !(wc.video && wc.video.srcObject); i++) {
      await new Promise((r) => setTimeout(r, 200));
    }
    await new Promise((r) => setTimeout(r, 300));
    const v = this._findVideos()[0];
    if (v && v.muted && this._listening) {
      this._listening = false;
      this._status = this._t.tap_again;
      this._render();
      return true;
    }
    return false;
  }

  async _preferWebRtcOnLoad() {
    // only when the microphone is already allowed: then no prompt appears
    if (this._config.prefer_webrtc === false || !this._config.camera_card) return;
    try {
      if (!navigator.permissions || !navigator.permissions.query) return;
      const st = await navigator.permissions.query({ name: "microphone" });
      if (st.state !== "granted") return;
    } catch (e) {
      return;
    }
    // give the player a moment: if WebRTC connects on its own, nothing to do
    await new Promise((r) => setTimeout(r, 2500));
    await this._preferWebRtc("load");
  }

  _findVideos() {
    const found = [];
    const walk = (node) => {
      if (!node) return;
      if (node.tagName === "VIDEO") found.push(node);
      const kids = node.shadowRoot ? [...node.shadowRoot.children, ...node.children] : node.children;
      for (const k of kids) walk(k);
    };
    walk(this.shadowRoot.getElementById("cam"));
    return found;
  }

  // One line telling whether the preview really has sound and is unmuted,
  // so "I hear nothing" can be narrowed down from a screenshot.
  _checkPreviewAudio() {
    const t = this._t;
    if (this._listening) this._startBoost();
    const v = this._findVideos()[0];
    if (!v) { this._status = t.diag_no_video; this._render(); return; }
    let track = null;
    if (v.srcObject && v.srcObject.getAudioTracks) {
      const a = v.srcObject.getAudioTracks();
      track = a.length > 0 && a.some((x) => x.readyState === "live");
    } else if (typeof v.webkitAudioDecodedByteCount === "number") {
      track = v.webkitAudioDecodedByteCount > 0;
    } else if (v.audioTracks) {
      track = v.audioTracks.length > 0;
    }
    const mode = v.srcObject ? "WebRTC" : v.src ? "MSE/HLS" : "?";
    const parts = [
      `${t.diag_audio}: ${track === null ? "?" : track ? t.yes : t.no}`,
      `${t.diag_muted}: ${v.muted ? t.yes : t.no}`,
      `${t.diag_volume}: ${Math.round((v.volume || 0) * 100)}%`,
      mode,
      v.paused ? t.diag_paused : t.diag_playing,
    ];
    if (this._boost) parts.push(`${t.boost} +${this._boost.db} dB`);
    else if (this._previewGainDb() > 0) parts.push(`${t.boost}: ${this._boostError || "-"}`);
    this._status = `🔊 ${parts.join(" • ")}`;
    const wc = this.shadowRoot.querySelector("webrtc-camera");
    const label = wc && wc.shadowRoot && wc.shadowRoot.querySelector(".mode");
    this._report("preview", {
      card: CARD_VERSION, ua: navigator.userAgent, page: typeof location !== "undefined" ? location.hostname : null,
      audio_track: track, muted: v.muted, volume: v.volume, mode, paused: v.paused,
      player: label ? label.textContent : null, ready_state: v.readyState,
      decoded_audio_bytes: typeof v.webkitAudioDecodedByteCount === "number" ? v.webkitAudioDecodedByteCount : null,
      camera: this._config.camera_card ? "camera_card" : "camera_entity",
      webrtc_unlock: this._rtcUnlock || null,
      boost_db: this._boost ? this._boost.db : 0,
      boost_error: this._boostError || null,
    });
    this._render();
  }

  _setListening(on) {
    this._listening = on;
    this._setVideosMuted(!on);
    if (on) this._startBoost();
    else this._stopBoost();
    this._render();
  }

  // ------------------------------------------------- preview sound boost
  // A <video> cannot play louder than 100 %. With a boost set, the door sound
  // of a WebRTC preview goes through Web Audio (gain + limiter) and the video
  // itself is muted. 0 dB (the default) leaves playback exactly as before; if
  // the browser does not let the Web Audio path run, the plain video stays on.

  _previewGainDb() {
    if (this._config.preview_gain_db != null) return Math.max(0, Number(this._config.preview_gain_db) || 0);
    const h = this._hass;
    if (!h || !h.entities) return 0;
    if (!this._pgEntity) {
      this._pgEntity = Object.keys(h.entities).find((id) => {
        const e = h.entities[id];
        return e && e.platform === "dahua_vto_talk" && e.translation_key === "preview_gain";
      }) || null;
    }
    const st = this._pgEntity && h.states[this._pgEntity];
    const v = st ? parseFloat(st.state) : 0;
    return Number.isFinite(v) && v > 0 ? v : 0;
  }

  _startBoost() {
    const db = this._previewGainDb();
    const v = this._findVideos()[0];
    const tracks = v && v.srcObject && v.srcObject.getAudioTracks ? v.srcObject.getAudioTracks() : [];
    if (!this._listening || db <= 0 || !tracks.length) {
      this._stopBoost();
      return false;
    }
    const level = Math.pow(10, db / 20);
    const b = this._boost;
    if (b && b.video === v && b.track === tracks[0]) {
      b.level = level;
      if (!this._mutedForTalk) b.gain.gain.value = level;
      return true;
    }
    this._stopBoost();
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      ctx.resume().catch(() => {});
      const src = ctx.createMediaStreamSource(new MediaStream([tracks[0]]));
      const gain = ctx.createGain();
      gain.gain.value = this._mutedForTalk ? 0 : level;
      const lim = ctx.createDynamicsCompressor();
      lim.threshold.value = -6;
      lim.knee.value = 6;
      lim.ratio.value = 12;
      lim.attack.value = 0.003;
      lim.release.value = 0.25;
      const an = ctx.createAnalyser();
      an.fftSize = 2048;
      src.connect(gain);
      gain.connect(lim);
      lim.connect(an);
      an.connect(ctx.destination);
      const boost = { ctx, src, gain, an, level, video: v, track: tracks[0], db };
      this._boost = boost;
      const engage = () => {
        if (this._boost !== boost) return;
        if (ctx.state === "running") {
          v.muted = true; // the boosted path plays the sound now
          boost.active = true;
        } else {
          this._boostError = `audio context ${ctx.state}`;
          this._stopBoost();
        }
      };
      if (ctx.state === "running") engage();
      else setTimeout(engage, 700);
      return true;
    } catch (e) {
      this._boostError = String((e && e.message) || e);
      this._stopBoost();
      return false;
    }
  }

  _stopBoost() {
    const b = this._boost;
    if (!b) return;
    this._boost = null;
    try { b.src.disconnect(); } catch (e) { /* ignore */ }
    b.ctx.close().catch(() => {});
    if (this._listening && !this._mutedForTalk && b.video) {
      b.video.muted = false;
      try { Promise.resolve(b.video.play()).catch(() => {}); } catch (e) { /* ignore */ }
    }
  }

  _setVideosMuted(muted) {
    if (this._boost) {
      // boosted: the video stays muted, the gain is the volume knob
      this._mutedForTalk = muted && this._listening;
      this._boost.gain.gain.value = muted ? 0 : this._boost.level;
      if (this._boost.active) return;
    }
    if (this._camera && "muted" in this._camera) this._camera.muted = muted;
    const walk = (node) => {
      if (!node) return;
      if (node.tagName === "VIDEO") {
        node.muted = muted;
        if (!muted && node.play) {
          try {
            Promise.resolve(node.play()).catch(() => {});
          } catch (e) {
            /* older browsers: play() may throw or return nothing */
          }
        }
      }
      const kids = node.shadowRoot ? [...node.shadowRoot.children, ...node.children] : node.children;
      for (const k of kids) walk(k);
    };
    walk(this.shadowRoot.getElementById("cam"));
  }

  // Door sound off only while you speak: the door station sends your own
  // voice back (its speaker into its mic), and that echo is what you hear.
  _duck(peak) {
    const now = performance.now();
    if (peak > DUCK_LEVEL) this._duckUntil = now + DUCK_HOLD_MS;
    const ducked = now < (this._duckUntil || 0);
    if (ducked === !!this._ducked) return;
    this._ducked = ducked;
    if (this._listening) this._setVideosMuted(ducked);
  }

  // A camera that refreshes (new token, a state change, Open gate) builds a
  // new <video>, which starts muted or unmuted on its own. Keep what is set.
  _syncMute() {
    if (this._boost && this._boost.active) return; // the boosted path holds the sound
    const talking = this._state === "talking";
    const muted = !this._listening
      || (talking && this._config.mute_while_talking === true)
      || (talking && this._config.mute_while_talking === "auto" && !!this._ducked);
    // unmuting needs a tap on this page first, or the browser pauses the video
    const ua = typeof navigator !== "undefined" && navigator.userActivation;
    if (!muted && ua && !ua.hasBeenActive) return;
    for (const v of this._findVideos()) {
      if (v.muted === muted) continue;
      v.muted = muted;
      if (!muted && v.play) {
        const back = () => { v.muted = true; try { Promise.resolve(v.play()).catch(() => {}); } catch (e) { /* ignore */ } };
        try { Promise.resolve(v.play()).catch(back); } catch (e) { back(); }
      }
    }
  }

  // -------------------------------------------------------------- talk

  async _startTalk() {
    if (this._state !== "idle") return;
    const t = this._t;
    this._error = "";
    this._status = "";
    this._summary = null;
    this._sentFrames = 0;
    this._sentSamples = 0;
    this._maxPeak = 0;
    this._zeroFrames = 0;
    this._rebuilt = false;
    this._diag = { card: CARD_VERSION, ua: navigator.userAgent, page: typeof location !== "undefined" ? location.hostname : null, started: new Date().toISOString() };
    this._state = "connecting";
    this._render();
    if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this._fail(t.no_https);
      return;
    }
    // an AudioContext started inside the tap unlocks audio on iOS
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const early = new Ctx();
    early.resume().catch(() => {});
    this._ctx = early;
    // the tap also unlocks the door audio (a user gesture, so iOS allows it)
    this._setListening(true);
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        video: false,
      });
    } catch (e) {
      this._fail(t.mic_denied + (e && e.name ? ` (${e.name})` : ""));
      return;
    }
    if (this._state !== "connecting") { stream.getTracks().forEach((tr) => tr.stop()); return; }
    this._stream = stream;
    const track = stream.getAudioTracks ? stream.getAudioTracks()[0] : null;
    if (track) {
      this._diag.track = {
        label: track.label, muted: track.muted, enabled: track.enabled, ready: track.readyState,
        settings: track.getSettings ? track.getSettings() : null,
      };
    }
    // iOS/WebKit: a context made before the microphone was opened can hand the
    // worklet pure silence. Make a fresh one now (allowed while capturing).
    try {
      const fresh = new Ctx();
      await Promise.race([fresh.resume(), new Promise((r) => setTimeout(r, 800))]);
      if (fresh.state === "running") {
        early.close().catch(() => {});
        this._ctx = fresh;
        this._diag.fresh_context = true;
      } else {
        this._diag.fresh_context = `not running (${fresh.state})`;
        fresh.close().catch(() => {});
      }
    } catch (e) {
      this._diag.fresh_context = `error: ${e && e.message}`;
    }
    if (this._state !== "connecting") return;
    try {
      this._unsub = await this._hass.connection.subscribeMessage(
        (msg) => this._onEvent(msg),
        Object.assign({ type: "dahua_vto_talk/talk" }, this._config.entry_id ? { entry_id: this._config.entry_id } : {})
      );
    } catch (e) {
      this._fail((e && (e.message || e.code)) || t.not_setup);
    }
  }

  async _onEvent(msg) {
    const t = this._t;
    if (msg.event === "ready") {
      this._handlerId = msg.handler_id;
      this._codec = msg.codec;
      try {
        await this._startCapture(msg.sample_rate);
      } catch (e) {
        this._fail(`Audio: ${e.message || e}`);
        return;
      }
      this._state = "talking";
      this._ducked = false;
      if (this._config.mute_while_talking === true) this._setVideosMuted(true);
    } else if (msg.event === "stats") {
      this._stats = msg;
    } else if (msg.event === "error") {
      this._fail(msg.message);
      return;
    } else if (msg.event === "ended") {
      this._status = `${t.ended}: ${msg.reason}`;
      this._stopTalk(true);
      return;
    }
    this._render();
  }

  async _startCapture(rate) {
    const ctx = this._ctx;
    if (ctx.state !== "running") {
      await Promise.race([ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, 800))]);
    }
    Object.assign(this._diag || {}, {
      ctx_rate: ctx.sampleRate, ctx_state: ctx.state, worklet: !!ctx.audioWorklet, target_rate: rate,
    });
    const source = ctx.createMediaStreamSource(this._stream);
    const send = (buf, peak) => {
      if (this._micMuted) {
        // muted: keep the stream going (no gaps at the door), but silent
        buf = new ArrayBuffer(buf.byteLength);
        peak = 0;
      }
      this._level = peak;
      if (this._config.mute_while_talking === "auto") this._duck(peak);
      const sock = this._hass.connection.socket;
      if (!sock || sock.readyState !== 1 || this._handlerId == null) return;
      const bytes = new Uint8Array(buf.byteLength + 1);
      bytes[0] = this._handlerId;
      bytes.set(new Uint8Array(buf), 1);
      sock.send(bytes);
      this._sentSamples += buf.byteLength / 2;
      this._sentRate = rate;
      this._sentFrames += 1;
      if (peak === 0) this._zeroFrames += 1;
      if (peak > this._maxPeak) this._maxPeak = peak;
      // 2 s of exact digital zeros: the capture chain is broken (a real mic
      // always has some noise). Rebuild it once with a fresh AudioContext.
      if (!this._rebuilt && !this._micMuted && this._sentFrames === 100 && this._maxPeak === 0) this._rebuildCapture(rate);
      if (!this._meterTick || performance.now() - this._meterTick > 100) {
        this._meterTick = performance.now();
        this._render();
      }
    };
    if (ctx.audioWorklet) {
      const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "application/javascript" }));
      await ctx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      const node = new AudioWorkletNode(ctx, "vto-pcm-sender", {
        numberOfInputs: 1,
        numberOfOutputs: 0,
        channelCount: 1,
        processorOptions: { targetRate: rate },
      });
      node.port.onmessage = (e) => send(e.data.pcm, e.data.peak);
      source.connect(node);
      this._node = node;
    } else {
      // very old browsers: ScriptProcessor + simple linear resampling
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      const ratio = ctx.sampleRate / rate;
      let tpos = 0;
      let prev = 0;
      proc.onaudioprocess = (e) => {
        const ch = e.inputBuffer.getChannelData(0);
        const out = [];
        let peak = 0;
        const x = [prev, ...ch];
        while (tpos < ch.length) {
          const i = Math.floor(tpos);
          const f = tpos - i;
          let v = x[i] + (x[i + 1] - x[i]) * f;
          v = Math.max(-1, Math.min(1, v));
          const s = v < 0 ? v * 0x8000 : v * 0x7fff;
          out.push(s);
          peak = Math.max(peak, Math.abs(s));
          tpos += ratio;
        }
        tpos -= ch.length;
        prev = ch[ch.length - 1];
        const pcm = Int16Array.from(out);
        send(pcm.buffer, peak / 32768);
      };
      source.connect(proc);
      proc.connect(ctx.destination);
      this._node = proc;
    }
  }

  async _rebuildCapture(rate) {
    this._rebuilt = true;
    if (this._diag) this._diag.rebuilt_after_silence = true;
    try {
      if (this._node) { this._node.disconnect(); if (this._node.port) this._node.port.onmessage = null; }
      if (this._ctx) this._ctx.close().catch(() => {});
      const Ctx = window.AudioContext || window.webkitAudioContext;
      this._ctx = new Ctx();
      await this._startCapture(rate);
    } catch (e) {
      if (this._diag) this._diag.rebuild_error = String(e && e.message || e);
    }
  }

  _report(kind, data) {
    try {
      const msg = Object.assign({ type: "dahua_vto_talk/client_report", kind, data },
        this._config && this._config.entry_id ? { entry_id: this._config.entry_id } : {});
      Promise.resolve(this._hass.callWS(msg)).catch(() => {});
    } catch (e) { /* reporting must never break the card */ }
  }

  _fail(message) {
    this._error = message;
    this._stopTalk(true);
  }

  _stopTalk(keepMessage) {
    if (this._diag) {
      const tr = this._stream && this._stream.getAudioTracks ? this._stream.getAudioTracks()[0] : null;
      const report = Object.assign({}, this._diag, {
        frames_sent: this._sentFrames || 0,
        zero_frames: this._zeroFrames || 0,
        seconds: Math.round(((this._sentSamples || 0) / (this._sentRate || 8000)) * 10) / 10,
        max_peak: Math.round((this._maxPeak || 0) * 1000) / 1000,
        codec: this._codec || null,
        ctx_state_end: this._ctx ? this._ctx.state : null,
        track_end: tr ? { muted: tr.muted, enabled: tr.enabled, ready: tr.readyState } : null,
        error: this._error || null,
        ended: new Date().toISOString(),
      });
      this._diag = null;
      this._report("talk", report);
    }
    if (this._unsub) {
      const u = this._unsub;
      this._unsub = null;
      Promise.resolve(u()).catch(() => {});
    }
    if (this._node) {
      try { this._node.disconnect(); } catch (e) { /* ignore */ }
      if (this._node.port) this._node.port.onmessage = null;
      this._node = null;
    }
    if (this._stream) {
      this._stream.getTracks().forEach((tr) => tr.stop());
      this._stream = null;
    }
    if (this._ctx) {
      this._ctx.close().catch(() => {});
      this._ctx = null;
    }
    if (this._config && this._config.mute_while_talking) this._setVideosMuted(!this._listening);
    if (this._sentSamples > 0) {
      this._summary = { seconds: this._sentSamples / (this._sentRate || 8000), peak: this._maxPeak };
    }
    this._sentSamples = 0;
    this._handlerId = null;
    this._stats = null;
    this._level = 0;
    if (!keepMessage) { this._error = ""; this._status = ""; }
    this._state = "idle";
    this._render();
  }

  async _playBack() {
    const t = this._t;
    const q = this._config.entry_id ? `?entry_id=${encodeURIComponent(this._config.entry_id)}` : "";
    const path = `/api/dahua_vto_talk/last_talk.wav${q}`;
    try {
      const res = this._hass.fetchWithAuth
        ? await this._hass.fetchWithAuth(path)
        : await fetch(path, { headers: { Authorization: `Bearer ${this._hass.auth.data.access_token}` } });
      if (!res.ok) throw new Error(t.no_recording);
      const url = URL.createObjectURL(await res.blob());
      if (this._audio) { try { this._audio.pause(); } catch (e) { /* ignore */ } }
      this._audio = new Audio(url);
      this._audio.onended = () => URL.revokeObjectURL(url);
      await this._audio.play();
    } catch (e) {
      this._error = (e && e.message) || t.no_recording;
      this._render();
    }
  }

  // hass.entities carries no config entry id: go through the device (several door stations)
  _ofThisEntry(reg) {
    const entry = this._config && this._config.entry_id;
    if (!entry) return true;
    if (reg.config_entry_id) return reg.config_entry_id === entry;
    const dev = reg.device_id && this._hass.devices && this._hass.devices[reg.device_id];
    return !dev || !Array.isArray(dev.config_entries) || dev.config_entries.includes(entry);
  }

  // the integration's "courier autopilot" switch for this door station (null = hide the toggle)
  _courierEntity() {
    if (!this._config || this._config.courier_auto === false || !this._hass) return null;
    const ents = this._hass.entities || {};
    return Object.keys(ents).find((e) => {
      const r = ents[e];
      return r && r.platform === "dahua_vto_talk" && r.translation_key === "courier_auto" && e.startsWith("switch.")
        && this._ofThisEntry(r);
    }) || null;
  }

  // the integration's "last ring" sensor (history in its attributes); null = no history button
  _historyEntity() {
    if (!this._config || this._config.history === false || !this._hass) return null;
    const ents = this._hass.entities || {};
    return Object.keys(ents).find((e) => {
      const r = ents[e];
      return r && r.platform === "dahua_vto_talk" && r.translation_key === "last_ring" && e.startsWith("sensor.")
        && this._ofThisEntry(r);
    }) || null;
  }

  _showHistory(on) {
    const el = this.shadowRoot && this.shadowRoot.getElementById("hist");
    if (!el) return;
    el.hidden = !on;
    this._historyOpen = on;
    this._historyShown = null;
    if (on) this._updateHistory();
    else this.shadowRoot.getElementById("histbig").hidden = true;
  }

  // /media/... needs a signed path for <img>; cached for the page's life
  _signed(path) {
    this._signCache = this._signCache || {};
    if (!this._signCache[path]) {
      this._signCache[path] = Promise.resolve(this._hass.callWS({ type: "auth/sign_path", path, expires: 86400 }))
        .then((r) => (r && r.path) || null).catch(() => null);
    }
    return this._signCache[path];
  }

  async _bigImage(path) {
    const big = this.shadowRoot.getElementById("histbig");
    const url = await this._signed(path);
    if (!url) return;
    big.querySelector("img").src = url;
    big.hidden = false;
    big.scrollIntoView && big.scrollIntoView({ block: "nearest" });
  }

  _updateHistory() {
    if (!this._historyOpen) return;
    const id = this._historyEntity();
    const st = id && this._hass.states[id];
    const list = this.shadowRoot && this.shadowRoot.getElementById("histlist");
    if (!list) return;
    const key = st ? `${st.last_updated}` : "none";
    if (this._historyShown === key) return;
    this._historyShown = key;
    const t = this._t;
    const rings = (st && Array.isArray(st.attributes.history)) ? st.attributes.history : [];
    if (!rings.length) {
      list.innerHTML = `<div class="hempty">${t.history_empty}</div>`;
      return;
    }
    const esc = (v) => String(v).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
    const look = {
      missed: ["miss", "mdi:phone-missed"], answered: ["ok", "mdi:phone-check"], declined: ["no", "mdi:phone-cancel"],
      auto: ["auto", "mdi:package-variant-closed-check"], courier: ["ok", "mdi:package-variant"],
      leave: ["ok", "mdi:package-down"], coming: ["ok", "mdi:run-fast"], open: ["ok", "mdi:lock-open-variant"],
    };
    const lang = this._hass.language || "en";
    const day = (d) => {
      const now = new Date();
      const y = new Date(now); y.setDate(now.getDate() - 1);
      if (d.toDateString() === now.toDateString()) return t.today;
      if (d.toDateString() === y.toDateString()) return t.yesterday;
      return d.toLocaleDateString(lang, { day: "numeric", month: "short" });
    };
    list.innerHTML = rings.map((r) => {
      const d = new Date(r.time);
      const [cls, ic] = look[r.outcome] || look.missed;
      const label = (t.outcome[r.outcome] || r.outcome) + (r.by === "phone" ? ` · ${t.by_phone}` : "");
      const thumb = r.image
        ? `<button class="hthumb" data-img="${esc(r.image)}" data-src="${esc(r.image)}"></button>`
        : `<span class="hthumb none"><ha-icon icon="mdi:image-off-outline"></ha-icon></span>`;
      const photos = Array.isArray(r.photos) ? r.photos.filter(Boolean) : [];
      const extra = photos.length
        ? `<div class="hphotos" title="${t.photos_more}">${photos.map((p) => `<button class="hmini" data-img="${esc(p)}" data-src="${esc(p)}"></button>`).join("")}</div>`
        : "";
      return `<div class="hrow">${thumb}<div class="htxt"><div class="htime">${day(d)}, ${d.toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" })}</div>`
        + `<div class="hout ${cls}"><ha-icon icon="${ic}"></ha-icon><span>${esc(label)}</span></div>${extra}</div></div>`;
    }).join("");
    for (const b of list.querySelectorAll("[data-src]")) {
      this._signed(b.dataset.src).then((url) => { if (url) b.style.backgroundImage = `url("${url}")`; });
    }
  }

  _updateCourier() {
    const el = this.shadowRoot && this.shadowRoot.getElementById("courier");
    const id = el && this._courierEntity();
    if (!id) return;
    const on = !!(this._hass.states[id] && this._hass.states[id].state === "on");
    if (el.classList.contains("on") === on && el.dataset.ready) return;
    el.dataset.ready = "1";
    el.classList.toggle("on", on);
    const lb = this.shadowRoot.getElementById("courierlb");
    if (lb) lb.textContent = on ? this._t.courier_on : this._t.courier_off;
    const ic = el.querySelector("ha-icon");
    if (ic) ic.setAttribute("icon", on ? "mdi:package-variant-closed-check" : "mdi:package-variant-closed");
  }

  // quick_replies: true -> the built-in buttons in the panel language; a list -> your own
  _replies() {
    const q = this._config.quick_replies;
    if (q === true) return this._t.replies.filter((r) => !r.open_door || this._config.open_door_entity);
    return Array.isArray(q) ? q.filter((r) => r && (r.message || r.media)) : [];
  }

  // card option > the integration's "Gate message language" select > panel language
  _replyLang() {
    if (this._config.reply_language) return String(this._config.reply_language).toLowerCase();
    const ents = (this._hass && this._hass.entities) || {};
    const id = Object.keys(ents).find((e) => {
      const r = ents[e];
      return r && r.platform === "dahua_vto_talk" && r.translation_key === "reply_language" && e.startsWith("select.")
        && this._ofThisEntry(r);
    });
    const st = id && this._hass.states[id];
    if (st && st.state && !["unknown", "unavailable"].includes(st.state)) return st.state;
    return String((this._hass && this._hass.language) || "pl").slice(0, 2);
  }

  // the text and its language for one reply, in the chosen language when there is one
  _replyText(r) {
    const lang = this._replyLang();
    if (r.key) {
      const l = REPLY_TEXT[lang] ? lang : "pl";
      return { text: REPLY_TEXT[l][r.key], language: l };
    }
    if (r.message && typeof r.message === "object") {
      const l = r.message[lang] != null ? lang : Object.keys(r.message)[0];
      return { text: r.message[l], language: l };
    }
    return { text: r.message, language: r.language || null };
  }

  // supported_languages of the TTS engine (null when HA does not tell)
  _engineLangs(engine) {
    this._engineCache = this._engineCache || {};
    if (!this._engineCache[engine]) {
      this._engineCache[engine] = this._hass.callWS({ type: "tts/engine/get", engine_id: engine })
        .then((r) => (r && r.provider && Array.isArray(r.provider.supported_languages) ? r.provider.supported_languages : null))
        .catch(() => null);
    }
    return this._engineCache[engine];
  }

  // "uk" -> the engine's own code for it ("uk", "uk-UA", "uk_UA"); null if it has none
  static _matchLang(wanted, supported) {
    const w = wanted.toLowerCase();
    return supported.find((l) => l.toLowerCase() === w)
      || supported.find((l) => l.toLowerCase().replace("_", "-").startsWith(w + "-")) || null;
  }

  _ttsEngine() {
    if (this._config.tts_engine) return this._config.tts_engine;
    const ids = Object.keys((this._hass && this._hass.states) || {}).filter((id) => id.startsWith("tts."));
    return ids.find((id) => id.includes("_pl")) || ids[0] || null;
  }

  async _quickReply(index, button) {
    const r = this._replies()[index];
    if (!r) return;
    let media = r.media;
    if (!media) {
      const engine = this._ttsEngine();
      if (!engine) { this._error = this._t.no_tts; this._render(); return; }
      const { text, language } = this._replyText(r);
      let code = language;
      if (language) {
        const langs = await this._engineLangs(engine);
        if (langs) {
          code = this.constructor._matchLang(language, langs);
          // the panel's own language: let the engine use its default voice
          if (!code && language === String(this._hass.language || "").slice(0, 2)) code = null;
          else if (!code) {
            this._error = this._t.tts_no_lang.replace("{engine}", engine).replace("{lang}", language.toUpperCase());
            this._render();
            return;
          }
        }
      }
      media = `media-source://tts/${engine}?message=${encodeURIComponent(text)}`
        + (code ? `&language=${encodeURIComponent(code)}` : "");
    }
    if (button) button.classList.add("busy");
    try {
      if (r.open_door) await this._openDoor();
      await this._hass.callService("dahua_vto_talk", "play_media", Object.assign(
        { media_content_id: media },
        this._config.entry_id ? { config_entry_id: this._config.entry_id } : {},
      ));
      if (button) { button.classList.add("done"); setTimeout(() => button.classList.remove("done"), 2000); }
    } catch (e) {
      this._error = `${r.name || ""}: ${(e && e.message) || e}`;
      this._render();
    } finally {
      if (button) button.classList.remove("busy");
    }
  }

  async _takePhoto(button) {
    if (!button || button.classList.contains("busy")) return;
    const label = this.shadowRoot.getElementById("photolb");
    button.classList.add("busy");
    try {
      await this._hass.callService("dahua_vto_talk", "snapshot", Object.assign(
        { by: "card" },
        this._config.entry_id ? { config_entry_id: this._config.entry_id } : {},
      ));
      button.classList.add("on");
      if (label) label.textContent = this._t.photo_saved;
      setTimeout(() => {
        button.classList.remove("on");
        if (label) label.textContent = this._t.photo;
      }, 2000);
    } catch (e) {
      this._error = `${this._t.photo}: ${(e && e.message) || e}`;
      this._render();
    } finally {
      button.classList.remove("busy");
    }
  }

  async _openDoor(entity = this._config.open_door_entity) {
    if (!entity) return;
    const domain = entity.split(".")[0];
    const service = { button: "press", lock: "unlock", script: "turn_on", switch: "turn_on" }[domain] || "turn_on";
    try {
      await this._hass.callService(domain, service, { entity_id: entity });
    } catch (e) {
      this._error = `${entity}: ${e.message || e}`;
      this._render();
    }
  }
}

// What the built-in quick replies say at the gate, per language (TTS language code).
const REPLY_TEXT = {
  pl: { label: "PL", courier: "Furtka otwarta. Proszę zostawić paczkę pod drzwiami. Dziękuję!",
        leave: "Proszę zostawić paczkę pod drzwiami. Dziękuję!", coming: "Dzień dobry, zaraz schodzę." },
  en: { label: "EN", courier: "The gate is open. Please leave the parcel at the door. Thank you!",
        leave: "Please leave the parcel at the door. Thank you!", coming: "Hello, I'll be right there." },
  de: { label: "DE", courier: "Das Tor ist offen. Bitte legen Sie das Paket vor die Tür. Danke!",
        leave: "Bitte legen Sie das Paket vor die Tür. Danke!", coming: "Guten Tag, ich komme sofort." },
  es: { label: "ES", courier: "La puerta está abierta. Por favor, deje el paquete en la puerta. ¡Gracias!",
        leave: "Por favor, deje el paquete en la puerta. ¡Gracias!", coming: "Hola, ya voy." },
  it: { label: "IT", courier: "Il cancello è aperto. Per favore lasci il pacco davanti alla porta. Grazie!",
        leave: "Per favore lasci il pacco davanti alla porta. Grazie!", coming: "Buongiorno, arrivo subito." },
  fr: { label: "FR", courier: "Le portail est ouvert. Veuillez laisser le colis devant la porte. Merci !",
        leave: "Veuillez laisser le colis devant la porte. Merci !", coming: "Bonjour, j'arrive tout de suite." },
};


// mute_while_talking: "auto" – how loud your voice must be to mute the door
// sound, and how long it stays muted after you stop
const DUCK_LEVEL = 0.06;
const DUCK_HOLD_MS = 700;


// ---------------------------------------------------------- visual editor
// The card's options as a form (HA's own ha-form), instead of YAML. Keys the
// form does not show (camera_card, an own quick_replies list, ...) are kept
// as they are; the code editor still shows everything.

const EDITOR_TAG = "dahua-vto-talk-card-editor";

const EDITOR_TEXT = {
  pl: {
    camera_entity: "Kamera domofonu",
    open_door_entity: "Czym otwierać furtkę",
    gate_entity: "Drugi przycisk otwierania (np. brama)",
    gate_name: "Nazwa drugiego przycisku",
    call_popup: "Okienko przy dzwonku wygląda jak ta karta",
    quick_replies: "Szybkie odpowiedzi (Wpuść kuriera, Zostaw pod drzwiami, Zaraz schodzę)",
    mode: "Przycisk mówienia",
    mute_while_talking: "Wyciszanie furtki, gdy mówisz",
    courier_auto: "Przełącznik autopilota kuriera",
    snapshot_button: "Przycisk Zdjęcie przy dzwonku",
    history: "Historia dzwonków",
    advanced: "Zaawansowane",
    entry_id: "Domofon (tylko przy kilku domofonach)",
    tts_engine: "Silnik mowy (TTS) dla szybkich odpowiedzi",
    reply_language: "Język komunikatów przy furtce",
    ringtone: "Dzwonek w okienku",
    ring_volume: "Głośność dzwonka (%)",
    preview_gain_db: "Wzmocnienie dźwięku podglądu (dB)",
    prefer_webrtc: "Przełączaj podgląd na WebRTC przy rozmowie",
    h_open_door_entity: "Przycisk, zamek, przełącznik albo skrypt, np. Open Door z integracji Dahua.",
    h_gate_entity: "Pokazuje się obok furtki tylko wtedy, gdy go ustawisz.",
    h_call_popup: "Włącz na karcie, z której ma brać wygląd okienko na tym urządzeniu.",
    h_mute_while_talking: "Auto: furtka cichnie tylko wtedy, gdy słychać Twój głos. Bez echa, a gościa dalej słychać.",
    h_quick_list: "Masz własną listę szybkich odpowiedzi – zmienisz ją w edytorze kodu.",
    h_camera_card: "Podgląd z innej karty (camera_card) ustawisz w edytorze kodu.",
    o_toggle: "Kliknij: start / stop",
    o_hold: "Przytrzymaj, żeby mówić",
    o_off: "Nie wyciszaj",
    o_on: "Wyciszaj przez całą rozmowę",
    o_auto: "Auto – tylko gdy mówisz (zalecane)",
    o_default: "Jak w integracji",
  },
  en: {
    camera_entity: "Door camera",
    open_door_entity: "What opens the gate",
    gate_entity: "Second open button (e.g. the driveway)",
    gate_name: "Name of the second button",
    call_popup: "The ring popup looks like this card",
    quick_replies: "Quick replies (Let the courier in, Leave at the door, Coming down)",
    mode: "Talk button",
    mute_while_talking: "Mute the gate while you talk",
    courier_auto: "Courier autopilot switch",
    snapshot_button: "Picture button while it rings",
    history: "Ring history",
    advanced: "Advanced",
    entry_id: "Door station (only with several)",
    tts_engine: "Speech engine (TTS) for quick replies",
    reply_language: "Gate message language",
    ringtone: "Popup ringtone",
    ring_volume: "Ringtone volume (%)",
    preview_gain_db: "Preview sound boost (dB)",
    prefer_webrtc: "Switch the preview to WebRTC when talking",
    h_open_door_entity: "A button, lock, switch or script, e.g. Open Door from the Dahua integration.",
    h_gate_entity: "Shown next to the gate button only when set.",
    h_call_popup: "Turn on in the card the popup on this device should look like.",
    h_mute_while_talking: "Auto: the gate is muted only while your voice is heard. No echo, and you still hear the visitor.",
    h_quick_list: "You have your own quick reply list – change it in the code editor.",
    h_camera_card: "A preview from another card (camera_card) is set in the code editor.",
    o_toggle: "Click: start / stop",
    o_hold: "Hold to talk",
    o_off: "Don't mute",
    o_on: "Mute for the whole talk",
    o_auto: "Auto – only while you speak (recommended)",
    o_default: "As in the integration",
  },
  it: {
    camera_entity: "Telecamera del citofono",
    open_door_entity: "Cosa apre il cancello",
    gate_entity: "Secondo pulsante di apertura (es. passo carraio)",
    gate_name: "Nome del secondo pulsante",
    call_popup: "Il popup di chiamata ha l'aspetto di questa card",
    quick_replies: "Risposte rapide (Fai entrare il corriere, Lascia davanti alla porta, Arrivo subito)",
    mode: "Pulsante per parlare",
    mute_while_talking: "Silenzia il cancello mentre parli",
    courier_auto: "Interruttore risposta automatica corriere",
    snapshot_button: "Pulsante Foto durante lo squillo",
    history: "Storico degli squilli",
    advanced: "Avanzate",
    entry_id: "Citofono (solo con più citofoni)",
    tts_engine: "Motore vocale (TTS) per le risposte rapide",
    reply_language: "Lingua dei messaggi al cancello",
    ringtone: "Suoneria del popup",
    ring_volume: "Volume della suoneria (%)",
    preview_gain_db: "Amplificazione audio anteprima (dB)",
    prefer_webrtc: "Passa l'anteprima a WebRTC quando parli",
    h_open_door_entity: "Un pulsante, una serratura, un interruttore o uno script, es. Open Door dall'integrazione Dahua.",
    h_gate_entity: "Appare accanto al cancello solo se impostato.",
    h_call_popup: "Attivalo nella card che il popup deve imitare su questo dispositivo.",
    h_mute_while_talking: "Auto: il cancello viene silenziato solo mentre si sente la tua voce. Niente eco, e senti ancora il visitatore.",
    h_quick_list: "Hai una tua lista di risposte rapide – modificala nell'editor di codice.",
    h_camera_card: "Un'anteprima da un'altra card (camera_card) si imposta nell'editor di codice.",
    o_toggle: "Clic: avvia / ferma",
    o_hold: "Tieni premuto per parlare",
    o_off: "Non silenziare",
    o_on: "Silenzia per tutta la conversazione",
    o_auto: "Auto – solo mentre parli (consigliato)",
    o_default: "Come nell'integrazione",
  },
  fr: {
    camera_entity: "Caméra du portail",
    open_door_entity: "Ce qui ouvre le portail",
    gate_entity: "Second bouton d'ouverture (ex. l'allée)",
    gate_name: "Nom du second bouton",
    call_popup: "La fenêtre d'appel reprend l'apparence de cette carte",
    quick_replies: "Réponses rapides (Faites entrer le livreur, Laissez au portail, J'arrive)",
    mode: "Bouton pour parler",
    mute_while_talking: "Couper le son du portail pendant que vous parlez",
    courier_auto: "Interrupteur autopilote livreur",
    snapshot_button: "Bouton Photo pendant la sonnerie",
    history: "Historique des sonneries",
    advanced: "Avancé",
    entry_id: "Poste de rue (uniquement avec plusieurs)",
    tts_engine: "Moteur vocal (TTS) pour les réponses rapides",
    reply_language: "Langue du message au portail",
    ringtone: "Sonnerie de la fenêtre d'appel",
    ring_volume: "Volume de la sonnerie (%)",
    preview_gain_db: "Amplification du son de l'aperçu (dB)",
    prefer_webrtc: "Basculer l'aperçu en WebRTC pendant la conversation",
    h_open_door_entity: "Un bouton, une serrure, un interrupteur ou un script, par ex. Open Door de l'intégration Dahua.",
    h_gate_entity: "Affiché à côté du bouton portail uniquement s'il est défini.",
    h_call_popup: "Activez-le sur la carte dont la fenêtre d'appel de cet appareil doit reprendre l'apparence.",
    h_mute_while_talking: "Auto : le portail est coupé uniquement quand votre voix est entendue. Sans écho, et vous entendez toujours le visiteur.",
    h_quick_list: "Vous avez votre propre liste de réponses rapides – modifiez-la dans l'éditeur de code.",
    h_camera_card: "Un aperçu d'une autre carte (camera_card) se règle dans l'éditeur de code.",
    o_toggle: "Clic : démarrer / arrêter",
    o_hold: "Maintenir pour parler",
    o_off: "Ne pas couper",
    o_on: "Couper pendant toute la conversation",
    o_auto: "Auto – uniquement quand vous parlez (recommandé)",
    o_default: "Comme dans l'intégration",
  },
};

// options that are on unless set to false: the form shows them on, and
// "on" is stored by leaving the key out (as before the editor existed)
const EDITOR_DEFAULT_ON = ["courier_auto", "snapshot_button", "history", "prefer_webrtc"];
const OPEN_DOMAINS = ["button", "input_button", "lock", "script", "switch"];

function editorSchema(config, tx) {
  const sel = (options) => ({ select: { mode: "dropdown", options } });
  const main = [
    { name: "camera_entity", selector: { entity: { domain: "camera" } } },
    { name: "open_door_entity", selector: { entity: { domain: OPEN_DOMAINS } } },
    { name: "gate_entity", selector: { entity: { domain: OPEN_DOMAINS } } },
  ];
  if (config.gate_entity) main.push({ name: "gate_name", selector: { text: {} } });
  main.push({ name: "call_popup", selector: { boolean: {} } });
  if (!Array.isArray(config.quick_replies)) main.push({ name: "quick_replies", selector: { boolean: {} } });
  main.push(
    { name: "mode", required: true, selector: sel([{ value: "toggle", label: tx.o_toggle }, { value: "hold", label: tx.o_hold }]) },
    { name: "mute_while_talking", required: true, selector: sel([
      { value: "off", label: tx.o_off }, { value: "on", label: tx.o_on }, { value: "auto", label: tx.o_auto },
    ]) },
    { name: "courier_auto", selector: { boolean: {} } },
    { name: "snapshot_button", selector: { boolean: {} } },
    { name: "history", selector: { boolean: {} } },
  );
  const langs = [{ value: "default", label: tx.o_default }, ...Object.keys(REPLY_TEXT).map((k) => ({ value: k, label: REPLY_TEXT[k].label }))];
  const tones = [{ value: "default", label: tx.o_default }, ...["dingdong", "bells", "marimba", "drop", "harp", "off"].map((v) => ({ value: v, label: v }))];
  return [
    ...main,
    {
      type: "expandable", name: "advanced", title: tx.advanced, flatten: true,
      schema: [
        { name: "entry_id", selector: { config_entry: { integration: "dahua_vto_talk" } } },
        { name: "tts_engine", selector: { entity: { domain: "tts" } } },
        { name: "reply_language", required: true, selector: sel(langs) },
        { name: "ringtone", required: true, selector: sel(tones) },
        { name: "prefer_webrtc", selector: { boolean: {} } },
      ],
    },
  ];
}

// card config -> what the form shows
function editorData(config) {
  const d = { ...config };
  d.mode = config.mode || "toggle";
  d.mute_while_talking = config.mute_while_talking === "auto" ? "auto" : config.mute_while_talking === true ? "on" : "off";
  for (const k of EDITOR_DEFAULT_ON) d[k] = config[k] !== false;
  d.call_popup = config.call_popup === true;
  if (!Array.isArray(config.quick_replies)) d.quick_replies = config.quick_replies === true;
  d.reply_language = config.reply_language || "default";
  d.ringtone = config.ringtone || "default";
  return d;
}

// what the form gives back -> card config (only what differs from the defaults)
function editorToConfig(old, value) {
  const c = { ...old };
  const set = (k, v, empty) => { if (v === undefined || v === null || v === "" || v === empty) delete c[k]; else c[k] = v; };
  for (const k of ["camera_entity", "open_door_entity", "gate_entity", "gate_name", "entry_id", "tts_engine", "reply_language", "ringtone"]) {
    if (!(k in value)) continue;
    const v = typeof value[k] === "string" ? value[k].trim() : value[k];
    set(k, (k === "reply_language" || k === "ringtone") && v === "default" ? "" : v);
  }
  if (!c.gate_entity) delete c.gate_name;
  if ("mode" in value) set("mode", value.mode, "toggle");
  if ("mute_while_talking" in value) {
    const m = value.mute_while_talking;
    if (m === "auto") c.mute_while_talking = "auto";
    else if (m === "on") c.mute_while_talking = true;
    else delete c.mute_while_talking;
  }
  for (const k of EDITOR_DEFAULT_ON) if (k in value) { if (value[k] === false) c[k] = false; else delete c[k]; }
  if ("call_popup" in value) { if (value.call_popup) c.call_popup = true; else delete c.call_popup; }
  if ("quick_replies" in value && !Array.isArray(old.quick_replies)) {
    if (value.quick_replies) c.quick_replies = true; else delete c.quick_replies;
  }
  return c;
}

class DahuaVtoTalkCardEditor extends HTMLElement {
  setConfig(config) {
    this._config = { ...(config || {}) };
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    if (this._form) this._form.hass = hass;
    else this._render();
  }

  get _tx() {
    const lang = String((this._hass && (this._hass.locale && this._hass.locale.language || this._hass.language)) || "en").slice(0, 2);
    return EDITOR_TEXT[lang] || EDITOR_TEXT.en;
  }

  _render() {
    if (!this._hass || !this._config) return;
    const tx = this._tx;
    if (!this._root) {
      this._root = this.attachShadow ? this.attachShadow({ mode: "open" }) : this;
      this._root.innerHTML = `<style>
        .note { color: var(--secondary-text-color); font-size: 13px; margin: 0 0 12px; }
        .warn { color: var(--secondary-text-color); font-size: 13px; padding: 8px 0; }
      </style><div id="notes"></div><div id="form"></div>`;
    }
    const notes = [];
    if (Array.isArray(this._config.quick_replies)) notes.push(tx.h_quick_list);
    if (this._config.camera_card) notes.push(tx.h_camera_card);
    this._root.getElementById("notes").innerHTML = notes.map((n) => `<p class="note">${n}</p>`).join("");
    const box = this._root.getElementById("form");
    if (!customElements.get("ha-form")) {
      box.innerHTML = `<div class="warn">Visual editor needs a newer Home Assistant. Use the code editor.</div>`;
      return;
    }
    if (!this._form) {
      this._form = document.createElement("ha-form");
      this._form.computeLabel = (s) => tx[s.name] || s.title || s.name;
      this._form.computeHelper = (s) => tx[`h_${s.name}`] || "";
      this._form.addEventListener("value-changed", (ev) => {
        ev.stopPropagation();
        this._config = editorToConfig(this._config, ev.detail.value || {});
        this._form.schema = editorSchema(this._config, this._tx);
        this._form.data = editorData(this._config);
        this.dispatchEvent(new CustomEvent("config-changed", { detail: { config: this._config }, bubbles: true, composed: true }));
      });
      box.appendChild(this._form);
    }
    this._form.hass = this._hass;
    this._form.schema = editorSchema(this._config, tx);
    this._form.data = editorData(this._config);
  }
}

function defineEditor() {
  try {
    if (!customElements.get(EDITOR_TAG)) customElements.define(EDITOR_TAG, class extends DahuaVtoTalkCardEditor {});
  } catch (e) { /* already defined in this registry */ }
}

const CARD_TAG = "dahua-vto-talk-card";

// This file is loaded very early (extra_module_url), sometimes before the
// frontend installs its scoped custom element registry polyfill, which then
// replaces window.customElements and forgets what was defined natively.
// Measured on frontend 20260128: the card was defined, yet Lovelace said
// "Custom element doesn't exist". So: define now, and define again (with a
// fresh subclass, a constructor can only be registered once) whenever the
// current registry does not know the tag.
function defineCard() {
  try {
    if (!customElements.get(CARD_TAG)) {
      customElements.define(CARD_TAG, class extends DahuaVtoTalkCard {});
      return true;
    }
  } catch (e) {
    /* already defined in this registry */
  }
  return false;
}

if (typeof customElements !== "undefined") {
  const first = defineCard();
  defineEditor();
  window.customCards = window.customCards || [];
  if (!window.customCards.some((c) => c.type === CARD_TAG)) {
    window.customCards.push({
      type: CARD_TAG,
      name: "Dahua VTO Talk",
      description: "Door camera with a talk button (two-way audio to a Dahua VTO).",
      preview: false,
    });
  }
  if (first) {
    console.info(`%c DAHUA-VTO-TALK-CARD %c ${CARD_VERSION} `, "background:#2e7d32;color:#fff", "background:#333;color:#fff");
  }
  let checks = 0;
  const recheck = () => {
    defineCard();
    if (++checks < 40) setTimeout(recheck, 250);
  };
  setTimeout(recheck, 0);
  customElements.whenDefined("home-assistant").then(defineCard, () => {});
}

// ------------------------------------------------------------- ringtones
// Five gentle tones, synthesised here (no sound files to ship). They play
// only on devices that ring (bell chip).

const RINGTONES = {
  // [start s, frequency Hz, length s, wave, partials [[ratio, level]...], pitch drop]
  dingdong: [[0, 659.25, 1.3, "sine", [[2, 0.18]]], [0.5, 523.25, 1.8, "sine", [[2, 0.18]]]],
  bells: [
    [0, 1760, 1.1, "sine", [[2.76, 0.3], [5.4, 0.12]]],
    [0.2, 1318.5, 1.1, "sine", [[2.76, 0.3], [5.4, 0.12]]],
    [0.4, 1568, 1.6, "sine", [[2.76, 0.3], [5.4, 0.12]]],
  ],
  marimba: [
    [0, 523.25, 0.55, "sine", [[4, 0.22]]],
    [0.15, 659.25, 0.55, "sine", [[4, 0.22]]],
    [0.3, 783.99, 0.55, "sine", [[4, 0.22]]],
    [0.45, 1046.5, 0.9, "sine", [[4, 0.22]]],
  ],
  drop: [
    [0, 1100, 0.35, "sine", [], 0.5],
    [0.32, 900, 0.35, "sine", [], 0.5],
    [0.7, 1250, 0.45, "sine", [], 0.5],
  ],
  harp: [
    [0, 392, 1.6, "triangle", []],
    [0.12, 493.88, 1.6, "triangle", []],
    [0.24, 587.33, 1.6, "triangle", []],
    [0.36, 783.99, 1.6, "triangle", []],
    [0.48, 987.77, 2.0, "triangle", []],
  ],
};

function ringSettings(hass, cfg) {
  cfg = cfg || {};
  const find = (domain, key) => {
    if (!hass || !hass.entities) return null;
    const id = Object.keys(hass.entities).find((e) => {
      const r = hass.entities[e];
      return r && r.platform === "dahua_vto_talk" && r.translation_key === key && e.startsWith(domain + ".");
    });
    return id && hass.states[id] ? hass.states[id].state : null;
  };
  const tone = cfg.ringtone || find("select", "ringtone") || "dingdong";
  let volume = cfg.ring_volume != null ? Number(cfg.ring_volume) : parseFloat(find("number", "ring_volume"));
  if (!Number.isFinite(volume)) volume = 60;
  return { tone: RINGTONES[tone] || tone === "off" ? tone : "dingdong", volume: Math.max(0, Math.min(100, volume)) };
}

// Tones are rendered to a WAV once and played with an <audio> element: media
// elements play in iOS silent mode (Web Audio does not) and the Home
// Assistant app lets them start without a tap; in a browser the first touch
// on the page unlocks the element for later rings.
function renderTone(tone, volume, gapSeconds) {
  const notes = RINGTONES[tone];
  const rate = 22050;
  const len = notes.reduce((m, n) => Math.max(m, n[0] + n[2]), 0);
  const total = Math.ceil((len + gapSeconds) * rate);
  const mix = new Float32Array(total);
  for (const [at, f, dur, wave, partials = [], drop = 0] of notes) {
    for (const [ratio, level] of [[1, 1], ...partials]) {
      const decay = ratio === 1 ? dur : dur * 0.5;
      const start = Math.floor(at * rate);
      const n = Math.floor(decay * rate);
      const k = Math.log(10000) / n; // to -80 dB at the end
      let phase = 0;
      for (let i = 0; i < n && start + i < total; i++) {
        const t = i / rate;
        let freq = f * ratio;
        if (drop) freq *= Math.pow(drop, Math.min(1, t / (dur * 0.4)));
        phase += (2 * Math.PI * freq) / rate;
        const p = phase % (2 * Math.PI);
        const v = wave === "triangle" ? (2 / Math.PI) * Math.asin(Math.sin(p)) : Math.sin(p);
        const env = Math.min(1, i / (0.012 * rate)) * Math.exp(-k * i);
        mix[start + i] += v * env * level * 0.5;
      }
    }
  }
  let peak = 0;
  for (const v of mix) peak = Math.max(peak, Math.abs(v));
  const gain = peak > 0 ? (0.9 / peak) * Math.pow(volume / 100, 1.5) : 0;
  const buf = new ArrayBuffer(44 + total * 2);
  const dv = new DataView(buf);
  const str = (o, x) => { for (let i = 0; i < x.length; i++) dv.setUint8(o + i, x.charCodeAt(i)); };
  str(0, "RIFF"); dv.setUint32(4, 36 + total * 2, true); str(8, "WAVE"); str(12, "fmt ");
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true); dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true); str(36, "data"); dv.setUint32(40, total * 2, true);
  for (let i = 0; i < total; i++) dv.setInt16(44 + i * 2, Math.max(-1, Math.min(1, mix[i] * gain)) * 32767, true);
  return { blob: new Blob([buf], { type: "audio/wav" }), seconds: len };
}

const Ringer = {
  el: null,
  cache: {},
  ringing: false,
  unlocked: false,
  stopTimer: null,
  last: null,

  element() {
    if (!this.el) {
      this.el = new Audio();
      this.el.preload = "auto";
      this.el.setAttribute("playsinline", "");
    }
    return this.el;
  },

  url(tone, volume, loop) {
    const key = `${tone}/${volume}/${loop ? 1 : 0}`;
    if (!this.cache[key]) {
      const { blob, seconds } = renderTone(tone, volume, loop ? 2.5 : 0.2);
      this.cache[key] = { url: URL.createObjectURL(blob), seconds };
    }
    return this.cache[key];
  },

  // a touch on a device that rings: play a few ms of silence so the element
  // may start on its own later (iOS / browsers that block autoplay)
  unlock() {
    if (this.unlocked) return;
    try {
      const el = this.element();
      if (!this.ringing) el.src = this.url("dingdong", 0, false).url;
      Promise.resolve(el.play())
        .then(() => { this.unlocked = true; if (!this.ringing) el.pause(); })
        .catch(() => {});
    } catch (e) { /* no sound support */ }
  },

  // one pass (preview / chip) or a loop while ringing; returns its seconds
  play(settings, loop = false) {
    try {
      const { tone, volume } = settings;
      if (!RINGTONES[tone] || volume <= 0) return 0;
      const el = this.element();
      const { url, seconds } = this.url(tone, volume, loop);
      el.loop = loop;
      if (el.src !== url) el.src = url;
      try { el.currentTime = 0; } catch (e) { /* not loaded yet */ }
      Promise.resolve(el.play()).then(() => { this.unlocked = true; this.blocked = false; }, () => { this.blocked = true; });
      return seconds;
    } catch (e) {
      return 0; // no sound is better than a broken popup
    }
  },

  // ring until stopped (answered, declined, closed) or 90 s
  start(getSettings) {
    this.stop();
    this.ringing = true;
    this.play(getSettings(), true);
    this.stopTimer = setTimeout(() => this.stop(), 90000);
  },

  stop() {
    this.ringing = false;
    clearTimeout(this.stopTimer);
    this.stopTimer = null;
    if (this.el) {
      try { this.el.pause(); this.el.loop = false; } catch (e) { /* gone */ }
    }
  },

  // the ringtone or its volume was changed in Home Assistant: let the
  // ringing device play it once, so you hear what you picked
  maybePreview(settings) {
    const key = `${settings.tone}/${settings.volume}`;
    if (this.last !== null && this.last !== key && !this.ringing) this.play(settings);
    this.last = key;
  },
};

if (typeof document !== "undefined") {
  // the first touch on a device that rings unlocks its sound for the ringtone
  document.addEventListener("pointerdown", () => { if (popupEnabled()) Ringer.unlock(); }, { capture: true, passive: true });
}

// ------------------------------------------------------------ call popup
// Loaded on every Home Assistant page (the integration adds this file as an
// extra module), so a ringing door shows up over whatever dashboard is open.
const CallWatcher = {
  last: null,
  started: false,
  overlay: null,
  card: null,
  timer: null,

  start() {
    if (this.started || typeof window === "undefined" || !window.hassConnection) return;
    this.started = true;
    Promise.resolve(window.hassConnection)
      .then(({ conn }) => {
        this.conn = conn;
        this.subscribe(0);
        // after a Home Assistant restart / lost Wi-Fi: subscribe again (a
        // wall panel stays open for days and must keep hearing the doorbell)
        conn.addEventListener("ready", () => setTimeout(() => this.subscribe(0), 2000));
      })
      .catch(() => { this.started = false; });
  },

  async subscribe(attempt) {
    if (this.unsub) {
      const old = this.unsub;
      this.unsub = null;
      try { await old(); } catch (e) { /* the old connection is gone */ }
    }
    try {
      this.unsub = await this.conn.subscribeMessage(
        (info) => this.onInfo(info),
        { type: "dahua_vto_talk/subscribe_calls", version: CARD_VERSION, client: CLIENT_ID },
        { resubscribe: false },
      );
      this.subscribed = true;
    } catch (e) {
      // the integration may still be starting: try again, a bit slower each time
      this.subscribed = false;
      if (attempt < 30) setTimeout(() => this.subscribe(attempt + 1), Math.min(30000, 2000 * (attempt + 1)));
    }
  },

  onInfo(info) {
    this.last = info;
    window.dispatchEvent(new window.CustomEvent("dahua-vto-call", { detail: info }));
    if (info.state === "ringing") this.open(info);
    else {
      Ringer.stop();
      if (info.state === "idle" || (info.state === "answered" && info.by !== CLIENT_ID)) this.close(false);
    }
  },

  hass() {
    const ha = document.querySelector("home-assistant");
    return ha && ha.hass;
  },

  open(info) {
    if (this.overlay || !popupEnabled()) return;
    const hass = this.hass();
    const Card = customElements.get(CARD_TAG);
    if (!hass || !Card) return;
    let cfg = {};
    try { cfg = JSON.parse(storageGet(POPUP_CONFIG) || "{}") || {}; } catch (e) { cfg = {}; }
    const overlay = document.createElement("div");
    overlay.className = "dahua-vto-popup";
    overlay.setAttribute("style", [
      "position:fixed", "inset:0", "z-index:2147483000", "display:flex", "align-items:center",
      "justify-content:center", "background:rgba(0,0,0,.55)", "-webkit-backdrop-filter:blur(8px)",
      "backdrop-filter:blur(8px)", "padding:16px", "box-sizing:border-box",
    ].join(";"));
    const box = document.createElement("div");
    box.setAttribute("style", "width:min(760px,100%);max-height:100%;overflow:auto;border-radius:20px;box-shadow:0 12px 48px rgba(0,0,0,.5)");
    const card = document.createElement(CARD_TAG);
    card.setConfig(Object.assign({}, cfg, { popup: true, entry_id: cfg.entry_id || info.entry_id }));
    card.hass = hass;
    box.appendChild(card);
    overlay.appendChild(box);
    overlay.addEventListener("click", (ev) => {
      // a tap next to the card hides the popup (the call keeps ringing elsewhere)
      if (ev.target === overlay && !card._inCall) this.close(true);
    });
    card.addEventListener("dahua-vto-popup-close", () => this.close(true));
    document.body.appendChild(overlay);
    this.overlay = overlay;
    this.card = card;
    this.timer = setInterval(() => {
      const h = this.hass();
      if (h && card.hass !== h) card.hass = h;
    }, 1000);
    Ringer.start(() => ringSettings(this.hass(), cfg));
  },

  close(force) {
    Ringer.stop();
    if (!this.overlay) return;
    if (!force && this.card && this.card._inCall) return; // my own call stays open
    clearInterval(this.timer);
    this.timer = null;
    this.overlay.remove();
    this.overlay = null;
    this.card = null;
  },
};

if (typeof window !== "undefined") {
  window.__dahuaVtoCallWatcher = CallWatcher; // for tests and debugging
  window.__dahuaVtoRinger = Ringer;
  CallWatcher.start();
}

// exported for tests (node)
if (typeof module !== "undefined") {
  module.exports = { WORKLET_SOURCE };
}
