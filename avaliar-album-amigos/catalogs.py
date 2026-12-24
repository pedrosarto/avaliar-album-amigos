"""Busca de metadados. Os clientes escolhem IDs, nunca URLs para o servidor acessar."""
from __future__ import annotations

import asyncio
import os
import re
import time
import unicodedata
from functools import partial
from itertools import zip_longest
from urllib.parse import parse_qs, quote, urlsplit

import httpx

from music_api import get_itunes_album, get_spotify_entity, search_albums

PROVIDERS = {"apple": "Apple Music", "spotify": "Spotify", "youtube": "YouTube"}
APPLE_ID = re.compile(r"([a-z]{2})-([0-9]{1,18})")
YT_ID = re.compile(r"[A-Za-z0-9_-]{5,120}")
SP_ID = re.compile(r"[A-Za-z0-9]{22}")


def parse_link(raw):
    value = raw.strip()
    if re.fullmatch(r"spotify:(album|playlist):[A-Za-z0-9]{22}", value):
        _, kind, key = value.split(":")
        return "spotify", f"{kind}-{key}"
    url = urlsplit(value if "://" in value else "https://" + value)
    host = url.hostname or ""
    if url.scheme not in ("https", "http"):
        raise ValueError("Use um link público do Spotify, Apple Music ou YouTube.")
    path = url.path.strip("/")
    if host in ("open.spotify.com", "play.spotify.com"):
        match = re.fullmatch(r"(?:(?:intl-[a-z-]+|embed)/)?(album|playlist)/([A-Za-z0-9]{22})", path)
        if match:
            return "spotify", "-".join(match.groups())
    if host in ("music.apple.com", "itunes.apple.com"):
        match = re.fullmatch(r"(?:([a-zA-Z]{2})/)?album/(?:[^/]+/)?(?:id)?([0-9]{1,18})", path)
        if match:
            return "apple", f"{(match[1] or 'br').lower()}-{match[2]}"
        raise ValueError("No Apple Music, copie o link de um álbum.")
    if host in ("youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"):
        query = parse_qs(url.query)
        playlist = query.get("list", [""])[0]
        if YT_ID.fullmatch(playlist):
            return "youtube", "list-" + playlist
        if path.startswith("browse/MPRE") and YT_ID.fullmatch(path[7:]):
            return "youtube", "album-" + path[7:]
        video = path if host == "youtu.be" else query.get("v", [""])[0]
        if len(video) == 11 and YT_ID.fullmatch(video):
            return "youtube", "video-" + video
    raise ValueError("Link inválido. Cole um álbum do Apple Music, álbum ou playlist do Spotify ou link do YouTube.")


def _artists(item):
    return ", ".join(a["name"] for a in item.get("artists") or [] if a.get("name"))


def _yt_info(item):
    thumbs = item.get("thumbnails") or []
    return dict(title=item.get("title") or "Sem título", source="youtube",
                artist=_artists(item) or (item.get("author") or {}).get("name") or "YouTube",
                cover=thumbs[-1]["url"] if thumbs else "", year=item.get("year") or "")


def _youtube(key=None, query=None):
    import requests
    from ytmusicapi import YTMusic

    with requests.Session() as session:
        session.request = partial(session.request, timeout=6)
        client = YTMusic(requests_session=session, language="pt", location="BR")
        if query:
            rows = client.search(query, filter="albums", limit=10)
            return [dict(_yt_info(r), id="album-" + r["browseId"]) for r in rows[:10]
                    if (r.get("browseId") or "").startswith("MPRE")]
        kind, _, ident = key.partition("-")
        if kind not in ("album", "list") or not YT_ID.fullmatch(ident):
            raise ValueError("Identificador do YouTube inválido.")
        if kind == "list" and ident.startswith("OLAK5uy"):
            album_id = client.get_album_browse_id(ident)
            if album_id:
                kind, ident = "album", album_id
        row = client.get_album(ident) if kind == "album" else client.get_playlist(ident, limit=100)
        info = _yt_info(row)
        tracks = []
        for track in row.get("tracks", [])[:100]:
            if not track.get("videoId") or not track.get("title"):
                continue
            index = len(tracks) + 1
            tracks.append(dict(id=f"t_{index}", number=index, title=track["title"],
                               artist=_artists(track) or info["artist"], youtube_id=track["videoId"],
                               duration_ms=int(track.get("duration_seconds") or 0) * 1000))
        return dict(info, id="youtube:" + key, kind="album" if kind == "album" else "playlist", tracks=tracks)


async def _youtube_video(ident):
    if len(ident) != 11 or not YT_ID.fullmatch(ident):
        raise ValueError("Identificador do vídeo inválido.")
    async with httpx.AsyncClient(timeout=7) as client:
        response = await client.get("https://www.youtube.com/oembed", params={
            "url": f"https://www.youtube.com/watch?v={ident}", "format": "json"})
        row = response.raise_for_status().json()
    track = dict(id="t_1", number=1, title=row["title"], artist=row["author_name"],
                 youtube_id=ident, duration_ms=0)
    return dict(id="youtube:video-" + ident, kind="video", source="youtube", title=track["title"],
                artist=track["artist"], cover=row.get("thumbnail_url", ""), tracks=[track])


_sp_token = ""
_sp_expires = 0.0


async def _spotify_search(query):
    global _sp_token, _sp_expires
    app_id, secret = os.getenv("SPOTIFY_CLIENT_ID"), os.getenv("SPOTIFY_CLIENT_SECRET")
    async with httpx.AsyncClient(timeout=6) as client:
        if time.monotonic() >= _sp_expires:
            auth = await client.post("https://accounts.spotify.com/api/token",
                                     auth=(app_id, secret), data={"grant_type": "client_credentials"})
            data = auth.raise_for_status().json()
            _sp_token = data["access_token"]
            _sp_expires = time.monotonic() + int(data["expires_in"]) - 60
        response = await client.get("https://api.spotify.com/v1/search",
                                    headers={"Authorization": "Bearer " + _sp_token},
                                    params={"q": query, "type": "album", "market": "BR", "limit": 10})
        rows = response.raise_for_status().json()["albums"]["items"]
    return [dict(source="spotify", id="album-" + row["id"], title=row["name"],
                 artist=_artists(row), year=(row.get("release_date") or "")[:4],
                 cover=(row.get("images") or [{}])[0].get("url", "")) for row in rows if row]


async def _apple_catalog(resource, **params):
    token = os.getenv("APPLE_MUSIC_DEVELOPER_TOKEN")
    async with httpx.AsyncClient(timeout=5) as client:
        response = await client.get("https://api.music.apple.com/v1/catalog/" + resource,
                                    headers={"Authorization": "Bearer " + token}, params=params)
        return response.raise_for_status().json()


def _apple_info(row, country):
    data = row["attributes"]
    cover = (data.get("artwork") or {}).get("url", "").replace("{w}", "600").replace("{h}", "600")
    return dict(source="apple", id=country + "-" + row["id"], title=data["name"],
                artist=data["artistName"], year=(data.get("releaseDate") or "")[:4],
                track_count=data.get("trackCount", 0), cover=cover)


async def _apple_search(query):
    if os.getenv("APPLE_MUSIC_DEVELOPER_TOKEN"):
        try:
            payload = await _apple_catalog("br/search", term=query, types="albums", limit=10)
            rows = payload["results"].get("albums", {}).get("data", [])
            if rows:
                return [_apple_info(r, "br") for r in rows]
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            pass
    # O catálogo público usa o mesmo collectionId dos links do Apple Music.
    rows = await search_albums(query, limit=10, provider="apple")
    return [dict(row, id="br-" + row["id"], source="apple") for row in rows]


async def _apple_album(country, ident):
    if os.getenv("APPLE_MUSIC_DEVELOPER_TOKEN"):
        try:
            path = f"{country}/albums/{ident}"
            row = (await _apple_catalog(path, include="tracks"))["data"][0]
            page = row["relationships"]["tracks"]
            songs = list(page["data"])
            while page.get("next") and len(songs) < 100:
                page = await _apple_catalog(path + "/tracks", offset=len(songs), limit=100)
                if not page["data"]:
                    break
                songs.extend(page["data"])
            tracks = []
            for song in songs[:100]:
                data = song.get("attributes")
                if not data or song.get("type") != "songs":
                    continue
                n = len(tracks) + 1
                tracks.append(dict(id=f"t_{n}", number=n, title=data["name"],
                                   artist=data["artistName"], duration_ms=data.get("durationInMillis", 0),
                                   apple_track_id=song["id"]))
            if tracks:
                return dict(_apple_info(row, country), id=f"apple:{country}-{ident}", kind="album", tracks=tracks)
        except (httpx.HTTPError, ValueError, KeyError, TypeError, IndexError):
            pass
    album = await get_itunes_album(ident, country=country)
    album.update(id=f"apple:{country}-{ident}", source="apple")
    for track in album["tracks"]:
        track.pop("preview_url", None)
    return album


async def search(query, provider):
    async def fetch(name):
        if name == "apple":
            return await _apple_search(query)
        if name == "spotify":
            if not os.getenv("SPOTIFY_CLIENT_ID") or not os.getenv("SPOTIFY_CLIENT_SECRET"):
                return "Busca por nome no Spotify não configurada. Cole o link do álbum ou da playlist."
            return await _spotify_search(query)
        return await asyncio.to_thread(_youtube, query=query)

    sources = list(PROVIDERS) if provider == "all" else [provider]
    answers = await asyncio.gather(*(asyncio.wait_for(fetch(s), 9) for s in sources),
                                   return_exceptions=True)
    warnings, groups = {}, []
    for name, answer in zip(sources, answers):
        if isinstance(answer, list):
            groups.append(answer)
        else:
            warnings[name] = answer if isinstance(answer, str) else f"{PROVIDERS[name]} indisponível no momento."
    results = [row for batch in zip_longest(*groups) for row in batch if row]
    if provider == "all" and not results:
        try:
            results = await asyncio.wait_for(search_albums(query, provider="deezer"), 5)
        except (httpx.HTTPError, TimeoutError, ValueError):
            pass
    return {"results": results, "warnings": warnings}


def _normalize(text):
    text = unicodedata.normalize("NFKD", text.casefold())
    return "".join(c for c in text if c.isalnum())


async def match_apple(album):
    if album.get("kind") != "album":
        return
    source, _, key = album["id"].partition(":")
    if source in ("apple", "itunes"):
        album["apple_key"] = key if source == "apple" else "br-" + key
        return
    try:
        rows = await asyncio.wait_for(_apple_search(f"{album['title']} {album['artist']}"), 3)
        matches = [r for r in rows
                   if _normalize(r["title"]) == _normalize(album["title"])
                   and _normalize(r["artist"]) == _normalize(album["artist"])
                   and (not r["track_count"] or r["track_count"] == len(album["tracks"]))
                   and (not album.get("year") or not r["year"] or str(album["year"]) == r["year"])]
        if len(matches) == 1:
            album["apple_key"] = matches[0]["id"]
    except (httpx.HTTPError, TimeoutError, ValueError, KeyError, TypeError):
        pass  # A identificação da capa nunca impede a votação.


async def load(source, key):
    if source == "apple" and (match := APPLE_ID.fullmatch(key)):
        album = await _apple_album(match[1], match[2])
    elif source == "spotify":
        kind, _, ident = key.partition("-")
        if kind not in ("album", "playlist") or not SP_ID.fullmatch(ident):
            raise ValueError("Identificador do Spotify inválido.")
        album = await get_spotify_entity(f"https://open.spotify.com/{kind}/{ident}")
    elif source == "youtube" and key.startswith("video-"):
        album = await _youtube_video(key[6:])
    elif source == "youtube":
        album = await asyncio.to_thread(_youtube, key=key)
    else:
        raise ValueError("Fonte ou identificador inválido.")
    if not album.get("tracks"):
        raise ValueError("Nenhuma faixa pública encontrada.")
    if not album.get("spotify_search_url"):
        album["spotify_search_url"] = "https://open.spotify.com/search/" + quote(album["title"] + " " + album["artist"])
    return album


async def motion_art(key):
    """Consulta apenas o vídeo editorial quadrado, quando licenciado e disponível."""
    match = APPLE_ID.fullmatch(key)
    token = os.getenv("APPLE_MUSIC_DEVELOPER_TOKEN")
    if not match or not token or os.getenv("APPLE_MOTION_ENABLED") != "1":
        return None
    country, album_id = match.groups()
    payload = await _apple_catalog(f"{country}/albums/{album_id}", extend="editorialVideo")
    rows = payload.get("data") or []
    if not rows or str(rows[0].get("id")) != album_id:
        return None
    editorial = rows[0]["attributes"].get("editorialVideo") or {}
    asset = editorial.get("motionSquareVideo1x1") or {}
    video = asset.get("video")
    if not isinstance(video, str):
        return None
    parsed = urlsplit(video)
    if (parsed.scheme != "https" or parsed.username or not parsed.hostname
            or not parsed.hostname.endswith((".mzstatic.com", ".itunes.apple.com", ".music.apple.com"))):
        return None
    return {"url": video, "hls": not parsed.path.lower().endswith((".mp4", ".m4v"))}
