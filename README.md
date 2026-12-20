# PK Dramas (YouTube) - addon for Nuvio / Stremio

A stream-only addon. Keep AIOMetadata for catalogues; when you open a **Pakistani** series, this
addon finds the episode on the official YouTube channels (Hum TV, ARY Digital, Geo, Green, Express,
A-Plus, TV One...) and returns it as a YouTube stream, like YouStream does. Non-Pakistani titles
get no streams from it.

## How it works
1. Nuvio asks for streams of `tt1234567:1:5` (or `tmdb:ID:1:5`) - both are handled.
2. TMDB confirms origin country = PK (or Urdu with no country) and supplies the title(s).
3. YouTube: one playlist search (100 quota units, cached 30 days) -> the playlist's videos
   (1 unit per 50, cached 3h) -> episode picked by number in the title, duration >= 15 min,
   teasers/promos/OSTs rejected. If no playlist matches, falls back to one video search.
4. Returns an in-app `ytId` stream plus an "open in YouTube app" link.

## Run it
You need an HTTPS URL for Nuvio. Any Node 18+ host works:

    npm start                # local, port 7000
    docker build -t pk-drama . && docker run -p 7000:7000 -v pkdata:/data pk-drama

Render / Koyeb / Railway / a VPS behind Caddy all work: start command `node server.js`,
no dependencies to install. Set `DATA_DIR` to a persistent folder to keep the cache across restarts.

## Install
1. Free keys: YouTube Data API v3 (Google Cloud) and TMDB API key.
2. Open `https://YOUR-HOST/`, paste both keys, press **Create install link**.
3. Nuvio: Settings -> Addons -> Add Addon -> paste the link.
Keys exist only inside your link; the server stores nothing about you.

## Using it with AIOMetadata
- Catalogues: make TMDB discover catalogues in AIOMetadata filtered to origin country Pakistan so
  your home rows only show Pakistani dramas.
- It does not matter whether AIOMetadata hands Nuvio IMDb or TMDB ids; both work here.
- Test in a browser: `https://YOUR-HOST/<token>/stream/series/<imdb-id>:1:1.json`

## Limits to know
- Matching relies on YouTube titles containing "Episode N". Odd naming = no match for that title.
- Very short show names (one common word) can match the wrong playlist.
- Season 2+ is matched by "Season N" in the title, else by absolute episode number.
- Some uploads block embedding; those get only the "YouTube app" link.
- Only official-channel names in the list are trusted; add more in the setup page.
