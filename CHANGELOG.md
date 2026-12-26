# Zmiany

## Unreleased
- **Odebrana rozmowa nie blokuje już kolejnych dzwonków.** Gdy rozmowę odebrano
  na stronie, którą potem zamknięto (albo aplikację przełączono na inny adres,
  np. z HTTP na HTTPS), nikt nie naciskał „Rozłącz”. Rozmowa wisiała wtedy jako
  odebrana do 15 minut, a każdy kolejny dzwonek był pomijany: bez okienka i bez
  powiadomień. Teraz integracja widzi, że strona, która odebrała, rozłączyła się
  z HA, i jeśli nie wróci w ciągu 30 s, sama kończy rozmowę.

**English:** an answered call no longer swallows later rings. If the page that
answered goes away without "Hang up" (closed, or the app switched to another
address), the call ends once that page has been disconnected for 30 s, instead
of staying "answered" for 15 minutes with no popup or notification for new
rings.

## 0.4.12
- **Edytor wizualny karty:** kartę ustawiasz w formularzu zamiast w YAML.
  Kamera, furtka, brama, okienko, szybkie odpowiedzi, wyciszanie, przyciski,
  język i dzwonek – wybierane z list i przełącznikami, z podglądem karty obok.
  To, czego formularz nie pokazuje (własna lista odpowiedzi, `camera_card`
  itd.), zostaje nietknięte, więc istniejące karty YAML działają jak dotąd.
- **`mute_while_talking: auto`:** furtka cichnie tylko wtedy, gdy słychać Twój
  głos, i wraca zaraz po nim. Bez echa, a gościa dalej słychać. `true` i
  `false` działają jak dotąd.
- Odświeżony podgląd kamery (nowy token, „Otwórz furtkę” w trakcie rozmowy)
  zachowuje ustawione wyciszenie, więc echo nie wraca i dźwięk nie znika.
- „Cancel call” jest wciskany raz na rozmowę. Wcześniej był wciskany przy
  każdym ponownym otwarciu kanału mówienia (mikrofon, szybka odpowiedź), a
  domofon to odrzucał i zapychał dziennik ostrzeżeniami.
- **Język włoski** w integracji, karcie, powiadomieniach i komunikatach przy
  furtce (PR #7 od DaviRebo, dzięki!).

**English:** a visual card editor (no YAML needed; options it does not show
are kept); `mute_while_talking: auto` (mutes the gate only while your voice
is heard: no echo, and you still hear the visitor); a refreshed camera keeps
the mute you set; Cancel call is pressed once per call instead of every time
the talk channel opens again; Italian translation (PR #7 by DaviRebo, thanks!).
Reported in issue #5.

## 0.4.11
- **Głośne dzwonienie:** nowa opcja (domyślnie wyłączona). Powiadomienie o
  dzwonku dzwoni mimo wyciszenia i trybu Nie przeszkadzać: na iPhonie jako
  powiadomienie krytyczne, na Androidzie dźwiękiem alarmu (kanał
  `alarm_stream`), i wisi do odebrania. Pomysł i propozycja zmian z issue #8,
  dzięki!

**English:** new "Loud ring (through silent mode)" option, off by default: the
ring notification is a critical alert on iPhone and uses the alarm stream on
Android, so it rings through silent mode and Do Not Disturb. Idea and patch
from issue #8, thanks!

## 0.4.10
- **Drugi przycisk otwierania w karcie i okienku**, np. brama wjazdowa obok
  furtki: `gate_entity` (przycisk, zamek, przełącznik albo skrypt) i opcjonalnie
  `gate_name`. Pokazuje się tylko, gdy jest ustawiony, więc istniejące karty
  wyglądają tak samo.

**English:** an optional second open button in the card and popup (e.g. the
driveway gate next to the pedestrian gate): `gate_entity`, optional
`gate_name`. Shown only when set.

## 0.4.9
- **Przycisk „Zdjęcie” w okienku i karcie** (kiedy dzwoni i w trakcie
  rozmowy): zapisuje zdjęcie z kamery domofonu, np. gościa albo kuriera z
  paczką. Trafia do tego dzwonka w historii (miniatury pod dzwonkiem, do 10
  na dzwonek) i do folderu multimediów. Działa też przy wyłączonych
  automatycznych zdjęciach. Ukrycie: `snapshot_button: false`.
- Nowa akcja `dahua_vto_talk.snapshot` (zwraca adres zdjęcia) i zdarzenie
  `dahua_vto_talk_snapshot` – do automatyzacji, np. wysyłki na Telegram.
- **Odbieranie z powiadomienia:** nowa opcja „Widok otwierany po kliknięciu
  powiadomienia” (np. `lovelace/domofon`). Kliknięcie otwiera kartę z
  okienkiem i można od razu odebrać. Puste = jak dotąd.
- Bez zmian dla istniejących instalacji: nowa opcja jest pusta, a przycisk
  pokazuje się tylko przy dzwonku i rozmowie.

**English:** a **Picture** button in the popup and the card while it rings and
during a call (kept with the ring in the history; hide with
`snapshot_button: false`), the `dahua_vto_talk.snapshot` action and
`dahua_vto_talk_snapshot` event, and a "Dashboard opened by tapping the
notification" option, so a tap on the phone notification opens the card and
you can answer. Requested in issue #5 and on Facebook.

## 0.4.8
- **Domofony z „Auto Redirect to HTTPS”** (np. VTO2211G-WP na 4.700/4.8xx):
  integracja sama idzie za przekierowaniem z portu 80 na HTTPS i zapamiętuje
  nowy adres. Dla HTTPS używa połączenia zgodnego ze starym TLS tych
  domofonów (bez sprawdzania certyfikatu, stare wersje i szyfry dozwolone –
  tylko do domofonu w sieci lokalnej). Wcześniej: błąd
  `SSLV3_ALERT_HANDSHAKE_FAILURE`, kodek nie był pilnowany. Zgłoszone z
  gotową poprawką w issue #3 – dzięki!
- Port HTTP 443 oznacza teraz HTTPS.
- Domofony bez przekierowania: bez zmian.

**English:** follow the door station's redirect to HTTPS ("Auto Redirect to
HTTPS") and talk to its old TLS stack; port 443 means HTTPS. Reported with a
patch in issue #3.

## 0.4.7
- **Naprawione „domofon odrzucił logowanie do API HTTP”** przy dobrym haśle.
  Dahua daje jednorazowy numer logowania (nonce): drugie zapytanie na tym
  samym numerze dostaje 401 z `stale=TRUE` („weź nowy numer”). Od 0.4.1
  integracja brała to za złe hasło. Skutki: nie dało się dodać nowszych
  domofonów (VTO2111D-P-S3, VTO2211G-WP-S2), a na działających (VTO2202F)
  pilnowanie kodeka przestawało działać, gdy trzeba było go zmienić.
  Teraz `stale=TRUE` to zawsze ponowienie z nowym numerem.
- Kto dodał domofon z „Bez API HTTP” przez ten błąd, może to odznaczyć w
  „Skonfiguruj ponownie”.

**English:** fixed "the door station refused the HTTP API login" with the
right password: a `stale=TRUE` answer (single-use nonce) is now retried with
the new nonce instead of being taken as a wrong password (bug since 0.4.1).

## 0.4.6
- **Cofnięta zmiana z 0.4.5.** Nowy zapis nagłówka logowania HTTP psuł
  logowanie do starszych domofonów (VTO2202F na 4.511 odpowiadał
  `stale=TRUE`), więc integracja nie mogła pilnować kodeka. Wraca zapis z
  0.4.4, który działał. Rozmowa nie była dotknięta.
- Przy odrzuconym logowaniu HTTP log pokazuje teraz szczegóły: co integracja
  wysłała i co domofon odpowiedział (bez hasła i podpisu) – do diagnozy
  firmware 4.7 / 4.8.

**English:** reverted the 0.4.5 Digest header layout, which broke HTTP login
on older firmware (4.511); more detail in the log when a login is refused.

## 0.4.5
- **Logowanie do API HTTP na firmware 4.7 / 4.8 naprawione.** Nowsze
  domofony (VTO2111D-P-S3 na 4.700, VTO2211G-WP-S2 na 4.800) odrzucały
  logowanie integracji samym 401, choć hasło było dobre, a curl wchodził.
  Różnica była tylko w zapisie nagłówka Digest. Integracja zapisuje go teraz
  dokładnie tak jak curl (bez spacji, `qop="auth"` w cudzysłowie, 32-znakowy
  cnonce). Logowanie RTSP bez zmian; starsze firmware przyjmują oba zapisy.
- Kto dodał domofon z opcją „Bez API HTTP” tylko z tego powodu, może ją
  wyłączyć w „Skonfiguruj ponownie”.

**English:** fixed HTTP API login on firmware 4.7/4.8 (bare 401 despite the
right password): the Digest header is now written exactly like curl's.

## 0.4.4
- **Kilka formatów na ścieżce mówienia:** gdy domofon wypisuje na kanale
  rozmowy kilka formatów naraz (np. AAC na pierwszym miejscu, dalej G.711),
  integracja wybiera ten, który umie wysłać (PCMA, potem PCMU, potem L16),
  zamiast brać zawsze pierwszy. Domofony z jednym formatem – bez zmian.
- Gdy domofon przyjmuje tylko format, którego integracja nie umie wysłać,
  błąd wypisuje wszystkie proponowane formaty.

**English:** when the talk line lists several formats (AAC first, G.711
further down), pick one the integration can send; clearer error otherwise.

## 0.4.3
- **„Bez API HTTP (tylko rozmowa)”** – nowa, opcjonalna opcja przy dodawaniu i
  w „Skonfiguruj ponownie”, domyślnie wyłączona. Dla domofonów, które
  odrzucają logowanie do API HTTP, choć rozmowa działa (np. niektóre na
  firmware 4.800). Integracja nie wysyła wtedy do domofonu ani jednego
  zapytania HTTP: rozmowa, okienko, szybkie odpowiedzi i automat działają,
  a kodek ustawia się raz ręcznie na stronie domofonu (G.711A, 8000 Hz).
  Bez zdjęć w historii dzwonków. Istniejące instalacje działają bez zmian.
- Jaśniejszy komunikat, gdy domofon odrzuci logowanie do API HTTP: co
  sprawdzić (tryb autoryzacji, MD5, CGI) i jak dodać bez API.

**English:** optional "Without the HTTP API (talking only)" setting for door
stations that refuse the HTTP API login while talking works; clearer hint
when the HTTP login is refused. Off by default, existing setups unchanged.

## 0.4.2
- **Osobny login do rozmowy (użytkownik ONVIF)** – dwa nowe, opcjonalne pola
  przy dodawaniu i w „Skonfiguruj ponownie”. Dla domofonów, które trzymają
  osobną listę „Użytkownicy ONVIF” z innym hasłem (np. VTO2211G-WP-S2 na
  4.800): wyżej konto ze strony www (ustawienia, kodek), tu konto ONVIF
  (rozmowa). Puste pola = jak dotąd, jeden login do wszystkiego – istniejące
  instalacje działają bez zmian.
- Osobny komunikat, gdy domofon odrzuci właśnie login ONVIF.

**English:** optional separate ONVIF login for the talk channel, for door
stations with a separate ONVIF user list (e.g. firmware 4.800). Empty = one
login as before; existing setups are unchanged.

## 0.4.1
- **Logowanie do API HTTP na nowszym firmware (VTO 4.800):** domofon może
  proponować MD5 i SHA-256, a przyjmować tylko jedno, i na odrzucone logowanie
  odpowiadać samym 401. Integracja próbuje teraz kolejnej metody i zapamiętuje
  tę, która przeszła. Objaw: RTSP działa, a HTTP kończy się 401 z
  „challenges offered: []”.
- Log przy odrzuconym logowaniu pokazuje, co domofon proponuje (realm,
  algorytm, qop) i co integracja próbowała – bez haseł i nonce.

**English:** HTTP API login on newer firmware (VTO 4.800) that offers MD5 and
SHA-256 but takes only one: the integration tries the next one and remembers
it. Clearer log when the login is refused.

## 0.4.0
- **Powiadomienie na telefon z przyciskami**: przy dzwonku telefony z aplikacją
  HA dostają zdjęcie z furtki i przyciski „Wpuść kuriera”, „Zostaw pod
  drzwiami”, „Zaraz schodzę”, „Otwórz furtkę”. Odpowiedź leci w głośniku
  domofonu z HA. Ustawiasz w opcjach integracji; przełącznik „Powiadomienia o
  dzwonku na telefon” wyłącza je np. na noc.
- **Historia dzwonków**: każdy dzwonek ze zdjęciem z domofonu i tym, co się
  stało. Przycisk „historia” w karcie, czujnik „Ostatni dzwonek”, zdjęcia w
  folderze multimediów (ostatnie 50). Akcja `dahua_vto_talk.clear_history`.
- **Dzwonek na głośnikach**: „Ktoś dzwoni do furtki.” na wybranych
  `media_player` (jako ogłoszenie, gdzie się da). Przełącznik „Dzwonek na
  głośnikach”.
- Nowa akcja `dahua_vto_talk.reply` (courier / leave / coming / open).
- Przycisk „Automat” pokazuje się też w okienku „Ktoś dzwoni”; przy kilku
  domofonach okienko bierze język komunikatów z właściwego domofonu.
- README po angielsku (`README.md`) i po polsku (`README.pl.md`), ze zrzutami
  ekranu i kolażem w ciemnym motywie. Urządzenie w instalacjach nie po polsku
  nazywa się „Door station – talk”.
- Wszystko nowe jest wyłączone, dopóki nie ustawisz tego w opcjach (poza
  historią, która tylko zapisuje dzwonki i zdjęcia).

**English:** phone notification with a picture and reply buttons, ring history
with pictures (card button, "Last ring" sensor), doorbell announcement on
speakers, `dahua_vto_talk.reply` and `dahua_vto_talk.clear_history` actions,
the Autopilot button in the popup, English README with screenshots.

## 0.3.7
- **Przycisk „Automat” w karcie**: okrągły przycisk obok „Otwórz furtkę” włącza
  i wyłącza automat dla kuriera (zielony = włączony), także w okienku
  „Ktoś dzwoni”. Pokazuje się sam, gdy integracja ma ten przełącznik;
  `courier_auto: false` w karcie go chowa.

## 0.3.6
- **Szybkie odpowiedzi w karcie** (`quick_replies`): przyciski, które odtwarzają
  komunikat TTS albo plik w głośniku domofonu, także w okienku „Ktoś dzwoni”.
  `quick_replies: true` daje gotowe „Wpuść kuriera” (otwiera furtkę i prosi o
  zostawienie paczki), „Zostaw pod drzwiami” i „Zaraz schodzę”; można też podać
  własną listę. Silnik TTS karta wybiera sama albo z `tts_engine`. Pomysł
  użytkownika z grupy HA Polska.
- **Język komunikatów w integracji**: nowa encja „Język komunikatów przy furtce”
  (polski, angielski, niemiecki, hiszpański) – do wyciągnięcia na techniczny
  dashboard; karta nie ma wyboru języka. Karta sprawdza, czy silnik TTS zna
  wybrany język; jeśli nie, furtka się nie otwiera i karta mówi dlaczego.
  Własne komunikaty mogą mieć tekst w kilku językach; `reply_language` w karcie
  nadpisuje wybór dla jednej karty.
- Duże przyciski komunikatów, wygodne na tablecie.
- **Automat dla kuriera**: nowy przełącznik – gdy włączony, integracja sama
  odpowiada na dzwonek komunikatem „proszę zostawić paczkę pod drzwiami”
  (w języku z encji języka), bez otwartej karty. Do włączania automatyzacją,
  np. gdy integracja paczek wie o dostawie. Nigdy nie otwiera furtki; milczy,
  jeśli ktoś zdążył odebrać.
- Bez `quick_replies` karta wygląda i działa jak dotąd.

## 0.3.5
- **Karta po aktualizacji ładuje się na nowo**: numer wersji w `const.py`
  utknął na 0.3.0, więc adres karty (`?v=`) się nie zmieniał i przeglądarki
  trzymały starą kartę z pamięci, a urządzenie w HA pokazywało wersję 0.3.0.
  Teraz wszystkie trzy numery (manifest, karta, `const.py`) są równe, a test
  tego pilnuje. Zgłosił użytkownik z grupy HA Polska – dzięki!

## 0.3.4
- **Logowanie HTTP na nowszym oprogramowaniu** (np. VTO2211G-WP-S2, fw 4.800):
  gdy RTSP przyjmuje login, a API HTTP go odrzuca, integracja pokazuje osobny
  komunikat z podpowiedzią (sprawdź, czy API HTTP/CGI jest włączone dla tego
  użytkownika) zamiast ogólnego „zły login lub hasło”. W logu widać, jakie
  metody logowania proponuje API HTTP domofonu.

## 0.3.3
- **„DESCRIBE answered 404” przy mówieniu**: na VTO2111D-P-S2 domofon odpowiada
  404, gdy kanał mówienia trzyma już ktoś inny. Najczęściej to podgląd w karcie
  przez `camera_entity` – wbudowany WebRTC w HA (go2rtc) domyślnie zajmuje kanał
  zwrotny. Karta pokazuje teraz zrozumiały komunikat „Kanał mówienia jest zajęty”
  z podpowiedzią, a w logu widać każdą odmowę domofonu. Rozwiązanie: w karcie
  `camera_card` z WebRTC Camera i strumieniem z `#backchannel=0`.

## 0.3.2
- **Osobni użytkownicy ONVIF**: kanał rozmowy łączy się adresem z
  `proto=Onvif`, a niektóre domofony (np. VTO2202F z firmware 4.500)
  sprawdzają wtedy osobną listę użytkowników ONVIF. Gdy zwykły adres RTSP
  przyjmuje login, a ten z ONVIF nie, integracja pokazuje teraz jasny
  komunikat: dodaj na domofonie użytkownika ONVIF z tym samym loginem i
  hasłem. Wcześniej był tylko błąd „Domofon odrzucił login lub hasło”.

## 0.3.1
- **Nowsze domofony (np. VTO2211G-WP-S2)**: logowanie Digest z SHA-256
  (RFC 7616). Gdy domofon proponuje kilka metod, integracja wybiera MD5,
  a jeśli go nie ma – SHA-256. Wcześniej takie domofony kończyły się
  błędem „Domofon odrzucił login lub hasło” mimo poprawnych danych.
- W logu HA widać teraz, który krok odrzucił logowanie (RTSP czy HTTP)
  i jakie metody logowania zaproponował domofon (bez hasła).

## 0.3.0
- **Dzwonek na tablecie**: 5 łagodnych melodii (Ding-dong, Dzwoneczki, Marimba,
  Krople, Harfa) + Wyłączony; wybór w HA („Melodia dzwonka”) i suwak
  „Głośność dzwonka”. Gra w pętli, aż odbierzesz / odrzucisz / zamkniesz.
  Zmiana melodii w HA odegra ją raz na tablecie. Melodie są generowane w
  karcie (bez plików) i grane jak zwykłe audio (na iPadzie także w trybie
  cichym). W przeglądarce pierwsze dotknięcie ekranu odblokowuje dźwięk.
- **Dzwoni tylko tam, gdzie chcesz**: okienko i dzwonek włącza wyłącznie
  dzwoneczek na karcie, stuknięty na danym urządzeniu (nowe ustawienie, wszystko
  zaczyna wyłączone). `call_popup: true` ustala już tylko wygląd okienka.
- Karty sprzed 0.3.0 (które dzwoniły wszędzie) nie dostają już sygnału
  dzwonienia – ucichną same, a po odświeżeniu dostaną nową wersję.

## 0.2.2
- Okienko wyskakuje bez odświeżania strony: wcześniej po przeładowaniu
  integracji (np. zmiana „Encji dzwonka”) albo restarcie HA otwarta strona
  przestawała słyszeć dzwonek. Teraz subskrypcja przeżywa przeładowania, a po
  restarcie HA strona podłącza się sama (z ponawianiem, aż integracja wstanie).
  Sprawdzone w przeglądarce: świeża strona, po przeładowaniu integracji i po
  restarcie HA – okienko za każdym razem, strona ani razu nieodświeżona.
- Okienko bez skonfigurowanej kamery mówi, co zrobić, zamiast pustego paska.

## 0.2.1
- Okienko „Ktoś dzwoni” tylko na wybranych urządzeniach (domyślnie nigdzie):
  włącza je karta z `call_popup: true` (np. na dashboardzie panelu ściennego
  iPada) albo dzwoneczek na karcie. Telefony i inne tablety nie dzwonią.
  Okienko wygląda jak karta z `call_popup: true`.

## 0.2.0
- **Okienko „Ktoś dzwoni”** na każdym otwartym ekranie HA (bez browser_mod):
  Odbierz (mikrofon + dźwięk z furtki jednym stuknięciem), wyciszenie mikrofonu,
  Otwórz furtkę, Rozłącz (wycisza podgląd i zamyka okienko), Odrzuć. Gdy ktoś
  odbierze na jednym ekranie, na innych okienko znika. Wyzwalanie: „Encja
  dzwonka” w opcjach albo usługa `dahua_vto_talk.ring`; `dahua_vto_talk.dismiss`
  zamyka. Okienko można wyłączyć na danym urządzeniu (dzwoneczek na karcie).
- Czujnik „Połączenie” (brak / dzwoni / odebrane).
- Nowy wygląd karty: okrągłe przyciski z ikonami, status „na żywo / wyciszony”
  na podglądzie, licznik czasu rozmowy; dźwięk z furtki domyślnie wyłączony.
- Wyciszony mikrofon w rozmowie wysyła ciszę (bez dziur w dźwięku na furtce).
- Licencja MIT.

## 0.1.11
- Suwak „Wzmocnienie dźwięku podglądu” (0–24 dB, domyślnie 0): głośniejszy
  dźwięk z furtki w karcie (Web Audio + ogranicznik). Przy 0 dB odtwarzanie
  jest dokładnie takie jak wcześniej; jeśli przeglądarka nie pozwoli na
  wzmocnienie, karta sama wraca do zwykłego dźwięku. Działa dla podglądu
  WebRTC (RTC); w trybie MSE gra bez wzmocnienia. Można też ustawić w karcie:
  `preview_gain_db: 12`.

## 0.1.10
- Mówienie przez internet nie jest już poszarpane: bufor 300 ms zbiera dźwięk
  przed startem i po każdym przestoju sieci, zamiast wysyłać go co do ramki.
  Test z typowym „szarpanym” łączem (przestoje 150–250 ms): wcześniej 2 przerwy
  na głośniku (196 ms), teraz 0. Koszt: ok. 0,3 s opóźnienia.
- Licznik przerw: na karcie w trakcie mówienia („przerwy: N”) i w czujniku
  „Raport z karty: mówienie” (`underruns`, `gap_ms`).

## 0.1.9
- Suwak „Wzmocnienie mówienia” (0–24 dB, domyślnie 0): głośniej odtwarza Twój
  głos na domofonie, z miękkim ogranicznikiem (bez charczenia). Mowa z iPada
  jest ok. 15–20 dB cichsza niż ton testowy. Można zmieniać w trakcie rozmowy.

## 0.1.8
- Podgląd z WebRTC Camera sam przechodzi na WebRTC (RTC) zamiast MSE: Safari na
  iPadzie (i Chrome) ukrywa adres urządzenia przed WebRTC, dopóki strona nie
  użyje mikrofonu, więc poza domem WebRTC się nie łączył. Gdy aplikacja ma już
  zgodę na mikrofon, karta przełącza podgląd od razu po otwarciu; w przeciwnym
  razie po stuknięciu 🔊 (wtedy może poprosić o drugie stuknięcie, żeby włączyć
  dźwięk). Wyłączenie: `prefer_webrtc: false`.
- Testy w przeglądarce z symulacją iPada poza domem (oba przypadki).

## 0.1.7
- Mówienie na iOS: po otwarciu mikrofonu karta tworzy świeży AudioContext
  (WebKit potrafi podawać ciszę z kontekstu utworzonego wcześniej), a gdy przez
  2 s przychodzą same zera, sama odbudowuje przechwytywanie dźwięku.
- Czujniki „Raport z karty: mówienie” i „Raport z karty: podgląd”: gdzie ginie
  dźwięk (przeglądarka → HA → domofon), z atrybutami do diagnostyki.
- README: dźwięk podglądu w Safari poza domem (MSE nie odtwarza FLAC) –
  strumień go2rtc z dodatkowym AAC. Sprawdzone w przeglądarce (symulacja Safari).

## 0.1.6
- Po stuknięciu 🔊 karta pokazuje diagnostykę dźwięku podglądu: czy jest
  ścieżka dźwięku, czy wideo jest wyciszone, głośność, tryb (WebRTC/MSE)
  i czy gra.

## 0.1.5
- Nowy czujnik „Dźwięk podstrumienia (podgląd)”: pokazuje, czy podstrumień
  domofonu naprawdę ma dźwięk i w jakim formacie (np. `PCMA/8000` albo `none`).
- Podgląd z `camera_card` (np. WebRTC Camera) pojawia się także wtedy, gdy jego
  karta wczyta się później niż nasza (wcześniej trzeba było przeładować stronę).
- Przycisk „Odsłuchaj” nie pokazuje się, zanim cokolwiek powiesz.
- Nowy test w prawdziwej przeglądarce: dźwięk z podglądu WebRTC po kliknięciu 🔊
  (go2rtc + WebRTC Camera + Home Assistant + Chrome).

## 0.1.4
- Własna ikona integracji (widoczna w HA 2026.3+ na liście integracji i w HACS).
- Numeracja wersji na GitHubie: każda nowa wersja dostaje tag i wydanie (release),
  HACS pokazuje numer zamiast kodu zmiany.

## 0.1.3
- Dźwięk podstrumienia (subtype=1) ustawiany na G.711A 8 kHz, żeby podgląd
  WebRTC/go2rtc miał dźwięk (opcja, domyślnie włączona).
- Po mówieniu karta pokazuje, ile sekund wysłano i jak głośno, ostrzega przy
  ciszy z mikrofonu i ma przycisk „▶ Odsłuchaj, co poszło do furtki”.

## 0.1.2
- Opcja `camera_card`: dowolna karta kamery w miejscu podglądu (np. lekki
  podstrumień przez WebRTC Camera), czytelny komunikat przy złej encji kamery.

## 0.1.1
- Podgląd kamery startuje wyciszony (iOS nie odtwarza automatycznie wideo z dźwiękiem).

## 0.1.0
- Pierwsza wersja: mówienie przez kanał zwrotny RTSP/ONVIF, pilnowanie kodeka
  G.711A, karta Lovelace, ton testowy, usługi, diagnostyka.
