# 🪐 Orbit

Explore a 3D satellite globe of cameras you can watch, click one to see it live, turn any phone into your own camera, and share it with people you choose. Everything runs in the browser.

| Page | What it does |
|---|---|
| **Map** (`/`) | A satellite globe of every camera you can watch, coloured by status: 🟢 live video, 🟡 snapshot, 🔴 offline (filter any of them). Real-time day/night shadow, ☀️/🌙 and local time for each camera, ⭐ favourites, 📍 near me, 🔗 share links that open a camera directly, random camera, tour mode, live satellites. Your own cameras have a pulsing white ring. |
| **Be a camera** (`/camera`) | Turns any phone, tablet or laptop with a camera into a live camera. Gives you a private share link. |
| **Watch** (`/watch`) | Watch one or many cameras in a grid. Saves your cameras in this browser. Reconnects on its own when a camera comes back online. |
| **Public cams** (`/public`) | A dashboard of publicly published streams: YouTube live, HLS (`.m3u8`), snapshot webcams, or embeddable players. |

## No outside code needed

All libraries (MapLibre, hls.js, satellite.js) are bundled in `public/vendor/` (unchanged npm releases, licences in `public/vendor/LICENSES.txt`), so Orbit works even where CDNs like jsDelivr are blocked, and the security policy only allows Orbit's own scripts.

On the first start with a Windy key, the map shows all other cameras within seconds and adds the Windy webcams in the background (a few minutes, because of Windy's rate limit); after that they're cached for 6 hours.

## Easiest: double-click to run on your laptop

1. Install **Node.js** (LTS) from https://nodejs.org, once.
2. Unzip Orbit. Optional: open `orbit-settings.txt` and paste your Windy key after `WINDY_API_KEY=` for India and ~35 more countries. Keep that file private.
3. Double-click **`Start Orbit (Windows).bat`** or **`Start Orbit (Mac).command`**. Your browser opens at http://localhost:3000. Close the black window to stop.

On a Mac, the first time, right-click the `.command` file → **Open** → **Open** (macOS asks because it was downloaded).

## Run it

```bash
npm install
```

```bash
npm start
```

Open http://localhost:3000. To try it, open **Be a camera** in one tab, tick **Show on map**, and open the share link in another tab. Then go to the map.

## Where the map's cameras come from

- **Public cameras:** about 12,800 live traffic and road-weather cameras from official open-data feeds. None need an API key. The server fetches them all and refreshes the list every 15 minutes:

  | Where | Source | Cameras | What you see |
  |---|---|---|---|
  | 🇺🇸 California | Caltrans (`cwwp2.dot.ca.gov`) | ~3,400 | Snapshot; live video on ~2,200 |
  | 🇺🇸 New York City | NYC DOT (`webcams.nyctmc.org`) | ~975 | Snapshot every few seconds |
  | 🇫🇮 Finland | Fintraffic Digitraffic (`tie.digitraffic.fi`) | ~800 | Snapshot, often 2–3 directions per camera |
  | 🇬🇧 London | Transport for London (`api.tfl.gov.uk`) | ~790 | Snapshot plus a short recent video clip |
  | 🇸🇬 Singapore | LTA via data.gov.sg | varies | Snapshot |
  | 🇨🇦 British Columbia | DriveBC (`www.drivebc.ca`) | ~1,050 | Snapshot |
  | 🇭🇰 Hong Kong | Transport Department (`static.data.gov.hk`) | ~1,000 | Snapshot |
  | 🇳🇿 New Zealand | NZTA Waka Kotahi (`trafficnz.info`) | ~250 | Snapshot |
  | 🇨🇦 Ottawa | City of Ottawa (`traffic.ottawa.ca`) | ~430 | Snapshot |
  | 🇦🇺 New South Wales | Live Traffic NSW (`livetraffic.com`) | ~250 | Snapshot |
  | 🇺🇸 Ohio, Colorado, Indiana, Alabama, Alaska, Kentucky, Arizona, Georgia | State DOTs via [OpenTrafficCamMap](https://github.com/AidanWelch/OpenTrafficCamMap) (MIT) | ~3,800 | Snapshot or live video |

  | 🌍 India, Japan, Brazil, France, South Africa + ~30 more | [Windy Webcams](https://api.windy.com/webcams) (needs a free key) | up to 400 per country | Snapshot + today's timelapse |

  **Windy (optional, worldwide):** get a free Webcams API key at https://api.windy.com/keys and set `WINDY_API_KEY`. Choose countries with `WINDY_COUNTRIES` (two-letter codes, e.g. `IN,JP,BR`) and how many per country with `WINDY_PER_COUNTRY` (default 400). Free-tier picture links expire after 10 minutes, so Orbit fetches a fresh one each time a camera is opened. Windy's terms require visible credit, which each Windy camera shows.

  **Monuments 🏛️:** with a Windy key, Orbit also searches Windy's building, square and city webcams worldwide and marks the ones that show a monument (castles, cathedrals, temples, palaces, famous bridges and towers, in several languages). A few famous ones from traffic cameras are marked too (e.g. Golden Gate Bridge). They appear as temple icons that are never hidden in clusters, with their ring in the status colour, plus a 🏛️ Monuments button that flies to a random one.

  **Famous landmarks 🌟:** `data/landmarks.json` lists ~70 world landmarks with coordinates (add your own). Orbit asks Windy for webcams near each one, prefers a webcam whose title names it, and otherwise shows the closest one labelled "X km from". The 🏛️ Monuments button lists them. Landmarks with no webcam nearby (e.g. Taj Mahal, Pyramids of Giza) are simply skipped. Windy requests are throttled to its ~300/minute limit and its results are saved in `.cache/` for 6 hours.

  **Cinematic views 🎬:** Windy webcams in the mountain, beach, coast, lake, river, forest or landscape categories (and not traffic or indoor) get a film-frame icon and a "Cinematic view" badge. ✈️ Tour flies only through cinematic views, preferring places where it's daytime right now.

  **Live webcams worldwide 🟢:** about 1 in 6 Windy webcams has a live stream. On the free plan Windy links to the camera owner's own streaming service, so Orbit opens each stream page and keeps it only if it's a secure (https) streaming service that allows being embedded (feratel, ipcamlive, viewsurf, ivideon, YouTube, https HLS). Anything pointing straight at a camera device (raw IP addresses, `/cgi-bin`, MJPEG, plain http) is skipped. These cameras are green and get a ▶ Watch live button. Results are saved in `.cache/` for a day.

  If one source is down, the others still load. Any public cam you add with a latitude and longitude (on the Public cams page, or by clicking an empty spot on the map) also appears, and you can add entries with `lat`/`lng` to `public/public-cams.json` for everyone. To add another feed, write a small loader in `server.js` and add it to `PUBLIC_SOURCES`.
- **Your cameras:** cameras saved in this browser (ones you started or opened a share link for). They appear on the map only while they're live **and** the camera owner ticked **Show on map**. A camera's location is only given to people who have its access key.

The satellite imagery and place labels are from Esri's World Imagery service. Check [Esri's terms](https://www.esri.com/en-us/legal/terms/full-master-agreement) before heavy or commercial use.


## More on the globe

- **📱 Install as an app:** on a phone, use the browser's "Add to Home Screen" / "Install app" (needs HTTPS, e.g. once it's online). It gets its own icon and opens full screen.
- **👀 Hover previews:** with a mouse, point at any camera for a quick picture before clicking.
- **📺 Camera wall:** press 📌 Pin to wall in up to 9 camera panels, then 📺 Wall to watch them side by side.
- **✈️ Live planes:** from the [OpenSky Network](https://opensky-network.org) (free, anonymous: Orbit refreshes every 15 minutes and moves each plane along its heading in between). OpenSky blocks some cloud servers; it works from home connections and many hosts.
- **🌧️ Weather radar:** latest rain radar from [RainViewer](https://www.rainviewer.com/api.html), refreshed every 10 minutes.
- **🌋 Earthquakes:** magnitude 2.5+ from the last 24 hours, from the [USGS](https://earthquake.usgs.gov/earthquakes/feed/); quakes from the last 6 hours ripple. Click one for details and the nearest camera.
- **🌅 Sunrise tour:** flies to cameras where the sun is rising right now.
- **🟢 Only working streams are green:** shortly after starting, Orbit tests every live stream (playlist loads and other sites are allowed to play it). Dead streams turn red, or yellow when the camera also has a snapshot. Video-only cameras are checked first (about a minute), then snapshots (4 a second). Results are saved in `.cache/` so colours are right after a restart. Turn it off with `IMAGE_CHECK=0`.
- **⚡ Lighter on phones:** fewer effects and slower background updates on small or slower devices; text files are gzip-compressed.

## Satellite cameras 🛰️📷

The **🛰️ Satellite cams** button (and "📷 See what it sees" on those satellites' panels) shows what cameras in space are seeing:

- **DSCOVR EPIC (NASA):** the whole sunlit Earth from 1.5 million km, played as a turning-Earth animation from the latest day's photos.
- **GOES-East / GOES-West (NOAA):** full-Earth photos from 35,786 km, a new one every 10 minutes.
- **International Space Station:** NASA's live YouTube stream, when NASA is broadcasting (spacewalks, dockings, Earth views). Otherwise see [nasa.gov/live](https://www.nasa.gov/live).
- **🗺️ Satellite photo of Earth** layer: yesterday's global true-colour mosaic from NOAA-20 (NASA GIBS), real clouds included.

## ISRO 🇮🇳

The **🇮🇳 ISRO** button (Indian Space Research Organisation) has three tabs:

- **📷 INSAT camera:** live images from ISRO's INSAT-3DS weather satellite, published by the India Meteorological Department about every 30 minutes: full Earth (visible and infrared), India close-ups, water vapour and storm clouds.
- **🛰️ ISRO satellites:** ~70 ISRO satellites tracked live in saffron on the globe, grouped by mission: INSAT weather, NavIC (India's GPS), Cartosat mapping, RISAT radar, ocean and farm satellites, AstroSat/XPoSat telescopes, GSAT communications. Click one to fly to it; INSAT ones have "📷 See what it sees".
- **🚀 Live launches:** ISRO's live YouTube broadcasts ("ISRO Official" channel) when ISRO is streaming.

## Space live 🌌

The **🌌 Space live** button opens real, automatically updated space pictures:

- **🎬 Videos:** NASA SDO time-lapse movies of the Sun over the last ~48 hours (loops, eruptions, sunspots), ESA/NASA SOHO movies of solar storms, 6-hour Earth time-lapses built from GOES-East/West photos (one frame every 10 minutes), 24-hour aurora animations, and NASA's live YouTube broadcasts. Movies load small (phone-friendly) with an HD option.
- **☀️ Sun:** five views from NASA's Solar Dynamics Observatory (golden glow, hot corona, flares, visible surface with sunspots, chromosphere), new photos about every 15 minutes.
- **🌞 Corona:** ESA/NASA SOHO coronagraphs that block the Sun to show its outer atmosphere and solar storms.
- **🌌 Aurora:** NOAA's live northern and southern lights forecasts.
- **🔴 Mars:** the newest raw photos from NASA's Perseverance rover.
- **✨ Picture of the day:** NASA's Astronomy Picture of the Day (uses NASA's demo key; set `NASA_API_KEY` for your own free key from api.nasa.gov). Hidden when NASA's service isn't answering.

## Satellites 🛰️

The globe also shows **live satellites**, moving in real time. Click one to see its altitude, speed and its orbit for the next ~90 minutes, and press **Follow** to ride along. The **🛰️ ISS** button flies you to the International Space Station. Starlink's swarm of thousands can be switched on separately.

How it works: the server downloads public orbit data (TLEs) from [CelesTrak](https://celestrak.org) every 6 hours, for space stations, the brightest satellites, weather, GPS, science and Starlink. The browser then calculates where each one is every second with [satellite.js](https://github.com/shashwatak/satellite-js). If CelesTrak can't be reached, a smaller list comes from a backup public API (tle.ivanstanojevic.me).

## Put Orbit online with Google Cloud Run (public, you get full access)

1. Go to https://console.cloud.google.com, sign in with your Google account, create a project and add billing. Small personal use normally stays inside Cloud Run's free tier, but check Google's current pricing.
2. Open **Cloud Shell** (the `>_` button at the top right). Upload `orbit.zip` (⋮ menu → Upload), then run:

```bash
unzip orbit.zip && cd orbit && chmod +x orbit-cloud.sh
```

```bash
gcloud config set project YOUR_PROJECT_ID
```

```bash
./orbit-cloud.sh deploy
```

It prints your website address and **your owner code**. Anyone can open the site. Click **Sign in** at the top right and enter your code for full access.

To give someone else full access too (each person gets their own code), or take it away:

```bash
./orbit-cloud.sh add sam
```

```bash
./orbit-cloud.sh remove sam
```

```bash
./orbit-cloud.sh list
```

### Who can do what

- **Everyone:** the globe, all public cameras, satellites, search, tour, and watching a private camera *if you sent them its link*. The site can show up in Google search.
- **Full access (you, plus anyone you add):** **Be a camera**, i.e. streaming a phone through your server. Visitors who open `/camera` are asked to sign in, and the server refuses to start a camera without a signed-in owner.
- `ORBIT_MEMBERS` holds the `name:code` pairs with full access. Signing in sets a secure 30-day cookie signed with `ORBIT_SECRET`. Removing a code signs that person out immediately. If `ORBIT_MEMBERS` is empty (e.g. on your laptop), everything is open.
- To get it found on Google, add your site address in [Google Search Console](https://search.google.com/search-console) and submit `/sitemap.xml`.

## Using it from anywhere in the world

Browsers only allow camera access on **HTTPS** (or `localhost`), so to use phones and other devices you need to put the app on a public HTTPS address. Two easy options:

- **Quick test:** run a tunnel such as `cloudflared tunnel --url http://localhost:3000` or `ngrok http 3000` and open the `https://` URL it prints.
- **Permanent:** deploy to any Node host that supports WebSockets (Render, Railway, Fly.io, a VPS…). Start command: `npm start`.

### TURN server (for viewers on strict networks)

Video goes **directly** from camera to viewer (WebRTC peer-to-peer). That works on most home networks, but some mobile carriers and office networks block direct connections. If a viewer sees *"Couldn't reach the camera directly"*, add a TURN relay (e.g. a self-hosted [coturn](https://github.com/coturn/coturn) or a hosted TURN service):

| Variable | Meaning |
|---|---|
| `PORT` | HTTP port (default `3000`) |
| `TURN_URL` | e.g. `turn:turn.example.com:3478` |
| `TURN_USERNAME`, `TURN_CREDENTIAL` | TURN login |
| `STUN_URL` | Override the default STUN server |
| `MAX_VIEWERS` | Max simultaneous viewers per camera (default `8`) |

## Privacy and security

- A camera streams **only while its page is open and shows ● LIVE**. Nothing runs in the background.
- Each camera has a random ID and a 16-character access key. Only someone with both can watch.
- The key travels in the link's `#fragment`, which browsers never send to the server. The watch page removes it from the address bar after opening.
- **New access key** on the camera page instantly cuts off everyone using old links. You can also remove individual viewers.
- **Show on map** is off by default. When it's on, the camera's location (rounded to about 10 m) is shared only with people who have the access key, never shown to the public.
- The server never sees or stores video. It only relays connection setup messages, and keeps nothing on disk.
- Repeated wrong keys from one IP are locked out for 10 minutes.

**Only use this with cameras you own or have permission to view.** The map never searches for or shows other people's private cameras. The public cams page is for streams their owners publish on purpose (city, park, broadcaster cams). Accessing other people's cameras without permission is illegal.

### Hardening (tested with real attack requests)

- **No crash on bad requests:** malformed URLs, null bytes and path traversal get 400/403/404 instead of taking the server down; a last-resort handler keeps it running.
- **Strict security headers:** Content-Security-Policy (no inline or third-party scripts beyond the two pinned CDNs), clickjacking protection, Permissions-Policy, COOP, and HSTS over HTTPS.
- **Tamper-proof libraries:** every CDN script and stylesheet carries a Subresource Integrity hash, so a modified file is refused by the browser.
- **Cross-site protection:** sign-in and live-camera WebSockets only accept requests from Orbit's own pages.
- **Rate limits:** wrong codes lock an address out for 10 minutes; picture lookups (120/min) and API calls (60/min) are limited per address; at most 20 live connections per address and ~50 messages a second each.
- **Windy quota protection:** picture lookups only work for cameras Orbit actually lists.
- **Real visitor address:** `X-Forwarded-For` is trusted only with `TRUST_PROXY=1` (set automatically on Render and Cloud Run), so attackers can't fake addresses to dodge the lockout.
- **SSRF protection:** whenever the server fetches a web address that came from outside data (stream checks, picture checks, live-stream pages), it must be https and must not lead to a private, loopback, link-local or cloud-metadata address, including disguised IPv6/IPv4 forms; redirects are re-checked hop by hop.
- **Embedded players are sandboxed:** they can play video but can't navigate Orbit, reach its page, or submit forms. On the map only Windy and known streaming services (feratel, ipcamlive, viewsurf, ivideon, YouTube…) may be embedded; live embeds from any other provider are dropped on the server.
- **Safe links only:** every web address put into the page must be http(s); `javascript:` and similar links become blank.
- **Distributed guessing:** besides the per-address lockout, 100 failed sign-ins in 10 minutes from anywhere pauses sign-in for everyone.
- **Only GET/HEAD** (plus POST for signing in) are accepted; the sign-in cookie uses the `__Host-` prefix over https; compressed files are cached so repeated requests can't tie up the CPU.
- **Secrets stay out of the browser:** API keys live only on the server (`orbit-settings.txt` or environment variables). Never share or commit that file with a real key in it.

## Adding public cams

Use the form on the Public cams page (saved in your browser), or edit `public/public-cams.json` to change the defaults for everyone:

```json
[
  { "name": "My city cam", "type": "youtube", "url": "https://www.youtube.com/watch?v=VIDEO_ID" },
  { "name": "Harbor",      "type": "hls",     "url": "https://example.com/stream.m3u8" },
  { "name": "Ski slope",   "type": "image",   "url": "https://example.com/cam.jpg", "refresh": 15 }
]
```

For YouTube, a channel ID (starts with `UC`) always shows that channel's current live stream, even after it restarts. A video link stops working when that broadcast ends. Some streams block being embedded on other sites; those won't play here.

## Not included (yet)

- **IP / CCTV cameras (RTSP).** Browsers can't play RTSP directly. Run a bridge such as [go2rtc](https://github.com/AlexxIT/go2rtc) or [MediaMTX](https://github.com/bluenviron/mediamtx) next to the camera to turn it into an HLS or WebRTC stream, then add that link on the Public cams page (or keep it private behind your own network).
- Recording, motion alerts, and user accounts.
