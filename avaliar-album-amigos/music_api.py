"""Integrações sem chave de API para buscar álbuns, playlists e faixas (iTunes, Deezer e Spotify Embed)."""

from __future__ import annotations

import json
import re
from typing import Any
from urllib.parse import quote_plus

import httpx

HTTP_TIMEOUT = 12.0
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


def _upgrade_itunes_cover(url: str | None) -> str:
    if not url:
        return ""
    return re.sub(r"/\d+x\d+bb\.", "/600x600bb.", url)


def _extract_year(date_str: str | None) -> str:
    if not date_str:
        return ""
    m = re.match(r"(\d{4})", str(date_str))
    return m.group(1) if m else ""


def parse_spotify_url(raw: str) -> tuple[str, str] | None:
    """Extrai (kind, id) de links/URIs do Spotify (album ou playlist)."""
    text = (raw or "").strip()
    if not text:
        return None
    m = re.search(r"spotify\.com/(?:intl-[a-z]{2}/)?(album|playlist)/([A-Za-z0-9]+)", text)
    if m:
        return m.group(1), m.group(2)
    m = re.search(r"spotify:(album|playlist):([A-Za-z0-9]+)", text)
    if m:
        return m.group(1), m.group(2)
    return None


async def search_albums(query: str, limit: int = 12) -> list[dict[str, Any]]:
    """Busca álbuns por nome ou artista usando iTunes Search API com fallback para Deezer."""
    q = query.strip()
    if not q:
        return []

    async with httpx.AsyncClient(timeout=HTTP_TIMEOUT, headers={"User-Agent": USER_AGENT}) as client:
        # 1. Tenta iTunes (catálogo enorme no BR + prévias de áudio)
        try:
            resp = await client.get(
                "https://itunes.apple.com/search",
                params={"term": q, "entity": "album", "limit": limit, "country": "BR"},
            )
            if resp.status_code == 200:
                data = resp.json()
                results = []
                for item in data.get("results", []):
                    cid = item.get("collectionId")
                    if not cid:
                        continue
                    results.append(
                        {
                            "id": str(cid),
                            "source": "itunes",
                            "title": item.get("collectionName", "Álbum"),
                            "artist": item.get("artistName", "Artista"),
                            "cover": _upgrade_itunes_cover(item.get("artworkUrl100")),
                            "year": _extract_year(item.get("releaseDate")),
                            "track_count": item.get("trackCount", 0),
                            "genre": item.get("primaryGenreName", ""),
                        }
                    )
                if results:
                    return results
        except Exception:
            pass

        # 2. Fallback: Deezer API pública
        try:
            resp = await client.get(
                "https://api.deezer.com/search/album",
                params={"q": q, "limit": limit},
            )
            if resp.status_code == 200:
                data = resp.json()
                results = []
                for item in data.get("data", []):
                    aid = item.get("id")
                    if not aid:
                        continue
                    results.append(
                        {
                            "id": str(aid),
                            "source": "deezer",
                            "title": item.get("title", "Álbum"),
                            "artist": (item.get("artist") or {}).get("name", "Artista"),
                            "cover": item.get("cover_xl")
                            or item.get("cover_big")
                            or item.get("cover_medium")
                            or "",
                            "year": "",
                            "track_count": item.get("nb_tracks", 0),
                            "genre": "",
                        }
                    )
                return results
        except Exception:
            pass

    return []


async def get_itunes_album(collection_id: str) -> dict[str, Any]:
    """Busca metadados completos e lista de faixas de um álbum no iTunes."""
    async with httpx.AsyncClient(timeout=HTTP_TIMEOUT, headers={"User-Agent": USER_AGENT}) as client:
        resp = await client.get(
            "https://itunes.apple.com/lookup",
            params={"id": collection_id, "entity": "song", "country": "BR"},
        )
        resp.raise_for_status()
        rows = resp.json().get("results", [])

    if not rows:
        raise ValueError("Álbum não encontrado no catálogo.")

    album_row = next((r for r in rows if r.get("wrapperType") == "collection"), rows[0])
    track_rows = [r for r in rows if r.get("wrapperType") == "track" and r.get("kind") == "song"]
    track_rows.sort(key=lambda t: (t.get("discNumber", 1), t.get("trackNumber", 0)))

    cover = _upgrade_itunes_cover(album_row.get("artworkUrl100"))
    album_artist = album_row.get("artistName", "Artista")
    album_title = album_row.get("collectionName", "Álbum")

    tracks = []
    for idx, t in enumerate(track_rows, start=1):
        tracks.append(
            {
                "id": f"t_{idx}",
                "number": idx,
                "title": t.get("trackName", f"Faixa {idx}"),
                "artist": t.get("artistName") or album_artist,
                "duration_ms": int(t.get("trackTimeMillis") or 0),
                "preview_url": t.get("previewUrl") or "",
                "spotify_uri": "",
                "spotify_id": "",
                "is_cover": False,
            }
        )

    if not tracks:
        raise ValueError("Nenhuma faixa encontrada para este álbum.")

    return {
        "id": f"itunes:{collection_id}",
        "source": "itunes",
        "kind": "album",
        "title": album_title,
        "artist": album_artist,
        "cover": cover,
        "year": _extract_year(album_row.get("releaseDate")),
        "spotify_url": "",
        "spotify_search_url": f"https://open.spotify.com/search/{quote_plus(f'{album_title} {album_artist}')}/albums",
        "tracks": tracks,
    }


async def get_deezer_album(album_id: str) -> dict[str, Any]:
    """Busca metadados completos e lista de faixas de um álbum no Deezer."""
    async with httpx.AsyncClient(timeout=HTTP_TIMEOUT, headers={"User-Agent": USER_AGENT}) as client:
        resp = await client.get(f"https://api.deezer.com/album/{album_id}")
        resp.raise_for_status()
        data = resp.json()

    if "error" in data:
        raise ValueError("Álbum não encontrado no Deezer.")

    album_artist = (data.get("artist") or {}).get("name", "Artista")
    album_title = data.get("title", "Álbum")
    cover = data.get("cover_xl") or data.get("cover_big") or data.get("cover_medium") or ""

    tracks = []
    for idx, t in enumerate((data.get("tracks") or {}).get("data", []), start=1):
        tracks.append(
            {
                "id": f"t_{idx}",
                "number": idx,
                "title": t.get("title", f"Faixa {idx}"),
                "artist": (t.get("artist") or {}).get("name") or album_artist,
                "duration_ms": int(t.get("duration") or 0) * 1000,
                "preview_url": t.get("preview") or "",
                "spotify_uri": "",
                "spotify_id": "",
                "is_cover": False,
            }
        )

    if not tracks:
        raise ValueError("Nenhuma faixa encontrada para este álbum.")

    return {
        "id": f"deezer:{album_id}",
        "source": "deezer",
        "kind": "album",
        "title": album_title,
        "artist": album_artist,
        "cover": cover,
        "year": _extract_year(data.get("release_date")),
        "spotify_url": "",
        "spotify_search_url": f"https://open.spotify.com/search/{quote_plus(f'{album_title} {album_artist}')}/albums",
        "tracks": tracks,
    }


async def get_spotify_entity(raw_url: str) -> dict[str, Any]:
    """Carrega um álbum ou playlist do Spotify via página pública de Embed (__NEXT_DATA__)."""
    parsed = parse_spotify_url(raw_url)
    if not parsed:
        raise ValueError(
            "Link inválido. Cole um link de álbum ou playlist do Spotify (ex: https://open.spotify.com/album/...)."
        )

    kind, entity_id = parsed
    embed_url = f"https://open.spotify.com/embed/{kind}/{entity_id}"

    async with httpx.AsyncClient(
        timeout=HTTP_TIMEOUT,
        follow_redirects=True,
        headers={"User-Agent": USER_AGENT, "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8"},
    ) as client:
        resp = await client.get(embed_url)
        if resp.status_code != 200:
            raise ValueError("Não foi possível acessar esse link do Spotify. Verifique se o álbum/playlist é público.")
        html = resp.text

    m = re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', html, re.DOTALL)
    if not m:
        raise ValueError("Não foi possível ler as faixas desse link do Spotify.")

    payload = json.loads(m.group(1))
    entity = (
        payload.get("props", {})
        .get("pageProps", {})
        .get("state", {})
        .get("data", {})
        .get("entity", {})
    )

    track_list = entity.get("trackList") or []
    if not entity or not track_list:
        raise ValueError("Álbum ou playlist vazio ou privado no Spotify.")

    # Escolhe a imagem de maior resolução
    images = (entity.get("visualIdentity") or {}).get("image") or []
    if not images:
        images = (entity.get("coverArt") or {}).get("sources") or []
    cover = ""
    if images:
        best = max(images, key=lambda img: int(img.get("maxWidth") or img.get("width") or 0))
        cover = best.get("url", "")

    title = entity.get("name") or entity.get("title") or ("Playlist" if kind == "playlist" else "Álbum")
    artist = entity.get("subtitle") or ("Spotify Playlist" if kind == "playlist" else "Artista")
    release_iso = (entity.get("releaseDate") or {}).get("isoString", "")

    tracks = []
    for idx, item in enumerate(track_list, start=1):
        uri = item.get("uri") or ""
        sp_id = uri.split(":")[-1] if ":" in uri else ""
        preview = (item.get("audioPreview") or {}).get("url") or ""
        tracks.append(
            {
                "id": f"t_{idx}",
                "number": idx,
                "title": item.get("title") or f"Faixa {idx}",
                "artist": item.get("subtitle") or artist,
                "duration_ms": int(item.get("duration") or 0),
                "preview_url": preview,
                "spotify_uri": uri,
                "spotify_id": sp_id,
                "is_cover": False,
            }
        )

    return {
        "id": f"spotify:{kind}:{entity_id}",
        "source": "spotify",
        "kind": kind,
        "title": title,
        "artist": artist,
        "cover": cover,
        "year": _extract_year(release_iso),
        "spotify_url": f"https://open.spotify.com/{kind}/{entity_id}",
        "spotify_search_url": f"https://open.spotify.com/{kind}/{entity_id}",
        "tracks": tracks,
    }


def merge_spotify_into_album(base_album: dict[str, Any], spotify_album: dict[str, Any]) -> dict[str, Any]:
    """Combina URIs do Spotify num álbum encontrado via iTunes/Deezer mantendo prévias de fallback."""
    merged = dict(base_album)
    merged["spotify_url"] = spotify_album.get("spotify_url", "")
    if spotify_album.get("cover") and not merged.get("cover"):
        merged["cover"] = spotify_album["cover"]

    sp_tracks = spotify_album.get("tracks", [])
    base_tracks = merged.get("tracks", [])

    # Se o Spotify retornou faixas, usamos as faixas do Spotify como referência (mais fiéis ao player)
    # e aproveitamos preview_url do catálogo base caso alguma faixa do Spotify não tenha prévia.
    def _norm(s: str) -> str:
        return re.sub(r"[^a-z0-9]+", "", s.lower())

    base_by_name = {_norm(t["title"]): t for t in base_tracks}
    new_tracks = []
    for idx, st in enumerate(sp_tracks):
        t = dict(st)
        if not t.get("preview_url"):
            match = base_by_name.get(_norm(t["title"]))
            if not match and idx < len(base_tracks):
                match = base_tracks[idx]
            if match and match.get("preview_url"):
                t["preview_url"] = match["preview_url"]
        new_tracks.append(t)

    if new_tracks:
        merged["tracks"] = new_tracks
    return merged


_LYRICS_CACHE: dict[str, dict[str, Any]] = {}


def _clean_track_title(title: str) -> str:
    cleaned = re.sub(
        r"\s*[\(\[][^\)\]]*(?:feat\.?|ft\.?|with |remaster|version|radio edit|live|deluxe|bonus|explicit)[^\)\]]*[\)\]]",
        "",
        title,
        flags=re.I,
    )
    cleaned = re.sub(r"\s*-\s*(?:\d{4}\s*)?(?:remaster|live|radio edit|single version|bonus).*$", "", cleaned, flags=re.I)
    return cleaned.strip() or title.strip()


def _clean_artist_name(artist: str) -> str:
    # Spotify Embed às vezes separa múltiplos artistas por ", " ou "\xa0· " ou " • "
    first = re.split(r"[,&·•]| feat\.?| ft\.?| x ", artist.replace("\xa0", " "), maxsplit=1, flags=re.I)[0]
    return first.strip() or artist.strip()


async def _lrclib_get_json(client: httpx.AsyncClient, url: str, params: dict[str, Any]) -> Any:
    import asyncio

    for attempt in range(3):
        try:
            resp = await client.get(url, params=params)
            if resp.status_code == 200:
                return resp.json()
            if resp.status_code == 429 or resp.status_code >= 500:
                await asyncio.sleep(0.8 * (attempt + 1))
                continue
            return None
        except Exception:
            await asyncio.sleep(0.5)
    return None


def _parse_lrc(lrc_text: str) -> list[dict[str, Any]]:
    lines: list[dict[str, Any]] = []
    ts_re = re.compile(r"\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]")
    for raw in lrc_text.splitlines():
        matches = list(ts_re.finditer(raw))
        if not matches:
            continue
        lyric_text = ts_re.sub("", raw).strip()
        if not lyric_text:
            continue
        for m in matches:
            mins = int(m.group(1))
            secs = int(m.group(2))
            frac = m.group(3) or "0"
            if len(frac) == 1:
                ms = int(frac) * 100
            elif len(frac) == 2:
                ms = int(frac) * 10
            else:
                ms = int(frac[:3])
            time_ms = (mins * 60 + secs) * 1000 + ms
            lines.append({"time_ms": time_ms, "text": lyric_text, "tr": ""})
    lines.sort(key=lambda x: x["time_ms"])
    return lines


async def _translate_lines_to_pt(
    client: httpx.AsyncClient, texts: list[str]
) -> tuple[list[str], str]:
    """Traduz uma lista de versos para português mantendo alinhamento linha a linha."""
    if not texts:
        return [], ""

    # Deduplica textos repetidos (ex: refrão) para traduzir muito mais rápido!
    unique_texts: list[str] = []
    seen: dict[str, int] = {}
    for t in texts:
        if t not in seen:
            seen[t] = len(unique_texts)
            unique_texts.append(t)

    detected_lang = ""
    translated_unique = list(unique_texts)

    # Traduz em lotes de até ~2800 caracteres para respeitar limite de URL/payload
    chunk_size = 25
    sep = "\n"
    for start in range(0, len(unique_texts), chunk_size):
        batch = unique_texts[start : start + chunk_size]
        joined = sep.join(batch)
        try:
            resp = await client.post(
                "https://translate.googleapis.com/translate_a/single",
                params={"client": "gtx", "sl": "auto", "tl": "pt", "dt": "t"},
                data={"q": joined},
            )
            if resp.status_code != 200:
                continue
            data = resp.json()
            if not detected_lang and len(data) > 2 and isinstance(data[2], str):
                detected_lang = data[2].lower()
            if detected_lang.startswith("pt"):
                return list(texts), detected_lang

            full_tr = "".join(seg[0] for seg in (data[0] or []) if seg and seg[0])
            tr_parts = [p.strip() for p in full_tr.splitlines()]
            if len(tr_parts) == len(batch):
                for offset, tr_line in enumerate(tr_parts):
                    translated_unique[start + offset] = tr_line
            else:
                # Fallback seguro se a tradução juntou/quebrou alguma linha: traduz sub-lotes menores
                for offset, single in enumerate(batch):
                    try:
                        r2 = await client.get(
                            "https://translate.googleapis.com/translate_a/single",
                            params={"client": "gtx", "sl": "auto", "tl": "pt", "dt": "t", "q": single},
                        )
                        if r2.status_code == 200:
                            d2 = r2.json()
                            translated_unique[start + offset] = "".join(
                                seg[0] for seg in (d2[0] or []) if seg and seg[0]
                            ).strip() or single
                    except Exception:
                        pass
        except Exception:
            continue

    mapped = [translated_unique[seen[t]] for t in texts]
    return mapped, detected_lang


async def get_track_lyrics(
    artist: str,
    title: str,
    album: str = "",
    duration_ms: int = 0,
) -> dict[str, Any]:
    """Busca letra sincronizada (LRCLIB + fallback) e tradução para português com cache em memória."""
    cache_key = f"{artist.strip().lower()}::{title.strip().lower()}"
    if cache_key in _LYRICS_CACHE:
        return _LYRICS_CACHE[cache_key]

    clean_title = _clean_track_title(title)
    main_artist = _clean_artist_name(artist)
    dur_sec = round(duration_ms / 1000) if duration_ms and duration_ms > 0 else None

    def _pick_best(candidates: list[dict[str, Any]]) -> dict[str, Any] | None:
        if not isinstance(candidates, list) or not candidates:
            return None
        synced_cands = [c for c in candidates if c.get("syncedLyrics")]
        pool = synced_cands or [c for c in candidates if c.get("plainLyrics")]
        if not pool:
            return None
        if dur_sec:
            pool.sort(key=lambda c: abs((c.get("duration") or dur_sec) - dur_sec))
        return pool[0]

    rec: dict[str, Any] | None = None

    async with httpx.AsyncClient(timeout=HTTP_TIMEOUT, headers={"User-Agent": USER_AGENT}) as client:
        # 1. Busca exata no LRCLIB
        params: dict[str, Any] = {"artist_name": main_artist, "track_name": clean_title}
        if album:
            params["album_name"] = album
        if dur_sec:
            params["duration"] = dur_sec
        rec = await _lrclib_get_json(client, "https://lrclib.net/api/get", params)

        # 2. Fallback: pesquisa por faixa + artista no LRCLIB
        if not rec:
            cands = await _lrclib_get_json(
                client,
                "https://lrclib.net/api/search",
                {"track_name": clean_title, "artist_name": main_artist},
            )
            rec = _pick_best(cands or [])

        # 3. Fallback: pesquisa livre (q=...) no LRCLIB (pega títulos com feat./acentos diferentes)
        if not rec:
            cands = await _lrclib_get_json(
                client,
                "https://lrclib.net/api/search",
                {"q": f"{clean_title} {main_artist}"},
            )
            rec = _pick_best(cands or [])

        # 4. Fallback final: lyrics.ovh (letra simples sem timestamp)
        if not rec:
            try:
                ovh = await client.get(
                    f"https://api.lyrics.ovh/v1/{quote_plus(main_artist)}/{quote_plus(clean_title)}",
                    timeout=6.0,
                )
                if ovh.status_code == 200:
                    lyr_txt = (ovh.json() or {}).get("lyrics", "").strip()
                    if lyr_txt:
                        rec = {"plainLyrics": lyr_txt}
            except Exception:
                pass

        if not rec:
            return {
                "found": False,
                "instrumental": False,
                "synced": False,
                "lang": "",
                "already_pt": False,
                "lines": [],
            }

        if rec.get("instrumental"):
            result = {
                "found": True,
                "instrumental": True,
                "synced": False,
                "lang": "",
                "already_pt": False,
                "lines": [],
            }
            _LYRICS_CACHE[cache_key] = result
            return result

        synced_raw = rec.get("syncedLyrics") or ""
        plain_raw = rec.get("plainLyrics") or ""

        lines: list[dict[str, Any]] = []
        synced = False
        if synced_raw:
            lines = _parse_lrc(synced_raw)
            synced = bool(lines)

        if not lines and plain_raw:
            lines = [
                {"time_ms": None, "text": ln.strip(), "tr": ""}
                for ln in plain_raw.splitlines()
                if ln.strip()
            ]

        if not lines:
            return {
                "found": False,
                "instrumental": False,
                "synced": False,
                "lang": "",
                "already_pt": False,
                "lines": [],
            }

        orig_texts = [ln["text"] for ln in lines]
        tr_texts, lang = await _translate_lines_to_pt(client, orig_texts)
        already_pt = lang.startswith("pt")
        for idx, tr_val in enumerate(tr_texts):
            lines[idx]["tr"] = "" if already_pt else tr_val

        result = {
            "found": True,
            "instrumental": False,
            "synced": synced,
            "lang": lang,
            "already_pt": already_pt,
            "lines": lines,
        }
        _LYRICS_CACHE[cache_key] = result
        return result

