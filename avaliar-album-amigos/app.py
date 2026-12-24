"""Backend FastAPI + WebSockets para Avaliação de Álbuns em Grupo com Código de Sala."""

from __future__ import annotations

import os
import random
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

import catalogs
from music_api import (
    get_deezer_album,
    get_itunes_album,
    get_spotify_entity,
    get_track_lyrics,
    merge_spotify_into_album,
)

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"

ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
ROOM_TTL_SECONDS = 12 * 3600  # Limpa salas abandonadas após 12h
MAX_PARTICIPANTS = 20
MAX_TRACKS = 100

AVATAR_COLORS = [
    "#f97316",
    "#ec4899",
    "#8b5cf6",
    "#06b6d4",
    "#10b981",
    "#eab308",
    "#ef4444",
    "#3b82f6",
    "#14b8a6",
    "#a855f7",
]

AVATAR_EMOJIS = ["🎧", "🎸", "🥁", "🎹", "🎤", "💿", "🔥", "⚡", "🌙", "🦊", "👾", "🪩"]


@dataclass
class Participant:
    id: str
    name: str
    emoji: str
    color: str
    is_host: bool = False
    online: bool = True
    joined_at: float = field(default_factory=time.time)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "emoji": self.emoji,
            "color": self.color,
            "is_host": self.is_host,
            "online": self.online,
        }


@dataclass
class Room:
    code: str
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)
    phase: str = "setup"  # "setup" | "playing" | "results"
    host_id: str = ""
    participants: dict[str, Participant] = field(default_factory=dict)
    connections: dict[str, WebSocket] = field(default_factory=dict)
    preview_album: dict[str, Any] | None = None
    include_cover_vote: bool = True
    album: dict[str, Any] | None = None
    items: list[dict[str, Any]] = field(default_factory=list)
    current_index: int = 0
    # votes[item_id][participant_id] = {"score": float, "reaction": str, "updated_at": float}
    votes: dict[str, dict[str, dict[str, Any]]] = field(default_factory=dict)
    history: list[dict[str, Any]] = field(default_factory=list)

    def touch(self) -> None:
        self.updated_at = time.time()

    def build_summary(self) -> dict[str, Any] | None:
        if not self.album or not self.items:
            return None

        music_items = [it for it in self.items if not it.get("is_cover")]
        cover_item = next((it for it in self.items if it.get("is_cover")), None)

        track_stats: list[dict[str, Any]] = []
        participant_totals: dict[str, list[float]] = {pid: [] for pid in self.participants}

        for item in music_items:
            item_votes = self.votes.get(item["id"], {})
            scores_list: list[dict[str, Any]] = []
            for pid, v in item_votes.items():
                p = self.participants.get(pid)
                if not p:
                    continue
                sc = float(v["score"])
                scores_list.append(
                    {
                        "participant_id": pid,
                        "name": p.name,
                        "emoji": p.emoji,
                        "color": p.color,
                        "score": round(sc, 1),
                        "reaction": v.get("reaction", ""),
                    }
                )
                participant_totals.setdefault(pid, []).append(sc)

            avg = round(sum(s["score"] for s in scores_list) / len(scores_list), 2) if scores_list else None
            spread = None
            highest = None
            lowest = None
            if len(scores_list) >= 2:
                sorted_sc = sorted(scores_list, key=lambda x: x["score"])
                lowest = sorted_sc[0]
                highest = sorted_sc[-1]
                spread = round(highest["score"] - lowest["score"], 2)

            track_stats.append(
                {
                    "id": item["id"],
                    "number": item["number"],
                    "title": item["title"],
                    "artist": item["artist"],
                    "avg": avg,
                    "vote_count": len(scores_list),
                    "scores": scores_list,
                    "spread": spread,
                    "highest": highest,
                    "lowest": lowest,
                }
            )

        rated_tracks = [t for t in track_stats if t["avg"] is not None]
        overall_avg = (
            round(sum(t["avg"] for t in rated_tracks) / len(rated_tracks), 2) if rated_tracks else None
        )

        best_track = max(rated_tracks, key=lambda t: t["avg"]) if rated_tracks else None
        worst_track = min(rated_tracks, key=lambda t: t["avg"]) if rated_tracks else None

        spread_tracks = [t for t in rated_tracks if t["spread"] is not None]
        most_divisive = max(spread_tracks, key=lambda t: t["spread"]) if spread_tracks else None
        most_consensus = min(spread_tracks, key=lambda t: t["spread"]) if spread_tracks else None

        cover_summary = None
        if cover_item:
            cv_votes = self.votes.get(cover_item["id"], {})
            cv_scores = [float(v["score"]) for pid, v in cv_votes.items() if pid in self.participants]
            if cv_scores:
                cover_summary = {
                    "avg": round(sum(cv_scores) / len(cv_scores), 2),
                    "vote_count": len(cv_scores),
                }

        participant_averages: list[dict[str, Any]] = []
        for pid, p in self.participants.items():
            vals = participant_totals.get(pid, [])
            if vals:
                participant_averages.append(
                    {
                        "id": pid,
                        "name": p.name,
                        "emoji": p.emoji,
                        "color": p.color,
                        "avg": round(sum(vals) / len(vals), 2),
                        "rated_count": len(vals),
                    }
                )
        participant_averages.sort(key=lambda x: x["avg"], reverse=True)

        most_generous = participant_averages[0] if len(participant_averages) >= 2 else None
        most_critical = participant_averages[-1] if len(participant_averages) >= 2 else None

        return {
            "overall_avg": overall_avg,
            "rated_tracks_count": len(rated_tracks),
            "total_tracks_count": len(music_items),
            "cover": cover_summary,
            "best_track": best_track,
            "worst_track": worst_track,
            "most_divisive": most_divisive,
            "most_consensus": most_consensus,
            "most_generous": most_generous,
            "most_critical": most_critical,
            "participant_averages": participant_averages,
            "tracks": track_stats,
        }

    def serialize(self) -> dict[str, Any]:
        host_online = bool(self.host_id and self.host_id in self.participants and self.participants[self.host_id].online)
        return {
            "code": self.code,
            "phase": self.phase,
            "host_id": self.host_id,
            "host_online": host_online,
            "include_cover_vote": self.include_cover_vote,
            "participants": [
                p.to_dict() for p in sorted(self.participants.values(), key=lambda x: x.joined_at)
            ],
            "preview_album": self.preview_album,
            "album": self.album,
            "items": self.items,
            "current_index": self.current_index,
            "votes": self.votes,
            "summary": self.build_summary() if self.phase == "results" else None,
            "history": self.history,
        }


rooms: dict[str, Room] = {}


def cleanup_stale_rooms() -> None:
    now = time.time()
    stale = [
        code
        for code, room in rooms.items()
        if not room.connections and (now - room.updated_at) > ROOM_TTL_SECONDS
    ]
    for code in stale:
        rooms.pop(code, None)


def generate_room_code() -> str:
    for _ in range(100):
        code = "".join(random.choices(ROOM_CODE_ALPHABET, k=4))
        if code not in rooms:
            return code
    return "".join(random.choices(ROOM_CODE_ALPHABET, k=5))


async def broadcast_state(room: Room, toast: str | None = None) -> None:
    payload: dict[str, Any] = {"type": "state", "room": room.serialize()}
    if toast:
        payload["toast"] = toast

    dead_ids: list[str] = []
    for pid, ws in list(room.connections.items()):
        try:
            await ws.send_json(payload)
        except Exception:
            dead_ids.append(pid)

    for pid in dead_ids:
        room.connections.pop(pid, None)
        if pid in room.participants:
            room.participants[pid].online = False


app = FastAPI(title="Avaliar Álbum com Amigos", version="1.0.0")
# CORS: permite que o site no Vercel chame a API. Defina ALLOWED_ORIGINS no Render
# com a URL do site, ex.: https://meu-site.vercel.app (várias separadas por vírgula).
_origins = [o.strip().rstrip("/") for o in os.environ.get("ALLOWED_ORIGINS", "*").split(",") if o.strip()]
app.add_middleware(
    CORSMiddleware,
    allow_origins=_origins,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


class CreateRoomRequest(BaseModel):
    client_id: str = Field(..., min_length=4, max_length=64)
    name: str = Field(..., min_length=1, max_length=24)
    emoji: str = Field(default="🎧", max_length=8)


@app.get("/")
async def serve_index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/api/health")
async def health_check() -> dict[str, Any]:
    cleanup_stale_rooms()
    return {"status": "ok", "active_rooms": len(rooms)}


@app.post("/api/rooms")
async def create_room(body: CreateRoomRequest) -> dict[str, Any]:
    cleanup_stale_rooms()
    code = generate_room_code()
    room = Room(code=code, host_id=body.client_id)
    rooms[code] = room
    return {"code": code}


@app.get("/api/rooms/{code}")
async def check_room(code: str) -> dict[str, Any]:
    norm = code.strip().upper()
    room = rooms.get(norm)
    if not room:
        raise HTTPException(status_code=404, detail="Sala não encontrada. Confira o código e tente novamente.")
    online_count = sum(1 for p in room.participants.values() if p.online)
    return {
        "code": room.code,
        "phase": room.phase,
        "online_count": online_count,
        "album_title": (room.album or room.preview_album or {}).get("title"),
    }


@app.get("/api/music/search")
async def api_search_albums(q: str = Query(..., min_length=1, max_length=120),
                            provider: str = "all") -> dict[str, Any]:
    if not q.strip() or provider not in ("all", *catalogs.PROVIDERS):
        raise HTTPException(400, "Informe um nome e uma fonte de busca válida.")
    return await catalogs.search(q.strip(), provider)


@app.get("/api/music/link")
async def api_link(url: str = Query(..., min_length=5, max_length=2048)):
    try:
        source, key = catalogs.parse_link(url)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    return await api_get_album(source, key)


@app.get("/api/music/artwork/{key}")
async def api_artwork(key: str):
    try:
        return {"motion": await catalogs.motion_art(key)}
    except Exception:
        # A arte em movimento é opcional e o token nunca sai do servidor.
        return {"motion": None}


@app.get("/api/music/album/{source}/{album_id}")
async def api_get_album(source: str, album_id: str) -> dict[str, Any]:
    try:
        if source == "itunes" and album_id.isdecimal():
            album = await get_itunes_album(album_id)
        elif source == "deezer" and album_id.isdecimal():
            album = await get_deezer_album(album_id)
        else:
            album = await catalogs.load(source, album_id)
        await catalogs.match_apple(album)
        album["tracks"] = album["tracks"][:MAX_TRACKS]
        return {"album": album}
    except ValueError as exc:
        raise HTTPException(400, "Confira o link ou selecione outro álbum público.") from exc
    except Exception as exc:
        raise HTTPException(502, "Não foi possível carregar as faixas. Tente outra fonte.") from exc


@app.get("/api/music/spotify")
async def api_get_spotify(url: str = Query(..., min_length=10, max_length=400)) -> dict[str, Any]:
    try:
        entity = await get_spotify_entity(url)
        await catalogs.match_apple(entity)
        entity["tracks"] = entity["tracks"][:MAX_TRACKS]
        return {"album": entity}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=502, detail="Não foi possível conectar ao Spotify agora. Tente novamente."
        ) from exc


class EnrichSpotifyRequest(BaseModel):
    album: dict[str, Any]
    spotify_url: str


@app.post("/api/music/spotify/enrich")
async def api_enrich_spotify(body: EnrichSpotifyRequest) -> dict[str, Any]:
    try:
        sp = await get_spotify_entity(body.spotify_url)
        sp["tracks"] = sp["tracks"][:MAX_TRACKS]
        merged = merge_spotify_into_album(body.album, sp)
        return {"album": merged}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail="Não foi possível vincular o link do Spotify.") from exc


@app.get("/api/music/lyrics")
async def api_get_lyrics(
    artist: str = Query(..., min_length=1, max_length=160),
    title: str = Query(..., min_length=1, max_length=160),
    album: str = Query(default="", max_length=160),
    duration_ms: int = Query(default=0, ge=0),
) -> dict[str, Any]:
    return await get_track_lyrics(artist=artist, title=title, album=album, duration_ms=duration_ms)


def _build_session_items(album: dict[str, Any], include_cover: bool) -> list[dict[str, Any]]:
    items = [dict(t) for t in album.get("tracks", [])[:MAX_TRACKS]]
    if include_cover:
        items.append(
            {
                "id": "cover",
                "number": len(items) + 1,
                "title": "Capa do Álbum",
                "artist": f"{album.get('title', '')} · {album.get('artist', '')}",
                "duration_ms": 0,
                "preview_url": "",
                "spotify_uri": "",
                "spotify_id": "",
                "is_cover": True,
            }
        )
    return items


@app.websocket("/ws/{code}")
async def room_websocket(websocket: WebSocket, code: str) -> None:
    norm = code.strip().upper()
    room = rooms.get(norm)
    if not room:
        await websocket.accept()
        await websocket.send_json({"type": "error", "message": "Sala não encontrada ou expirada."})
        await websocket.close(code=4004)
        return

    await websocket.accept()
    client_id: str | None = None

    try:
        while True:
            msg = await websocket.receive_json()
            action = msg.get("type")

            if action == "join":
                cid = str(msg.get("client_id", "")).strip()[:64]
                raw_name = str(msg.get("name", "")).strip()[:24]
                emoji = str(msg.get("emoji", "🎧")).strip()[:8] or "🎧"
                if not cid or not raw_name:
                    await websocket.send_json({"type": "error", "message": "Informe seu apelido para entrar."})
                    continue

                if cid not in room.participants and len(room.participants) >= MAX_PARTICIPANTS:
                    await websocket.send_json(
                        {"type": "error", "message": "A sala atingiu o limite máximo de participantes."}
                    )
                    continue

                client_id = cid
                if cid in room.participants:
                    p = room.participants[cid]
                    p.name = raw_name
                    p.emoji = emoji
                    p.online = True
                    toast_msg = f"{p.name} reconectou"
                else:
                    is_host = (not room.host_id) or (room.host_id == cid)
                    if is_host:
                        room.host_id = cid
                    color = AVATAR_COLORS[len(room.participants) % len(AVATAR_COLORS)]
                    p = Participant(
                        id=cid,
                        name=raw_name,
                        emoji=emoji,
                        color=color,
                        is_host=is_host,
                        online=True,
                    )
                    room.participants[cid] = p
                    toast_msg = f"{p.emoji} {p.name} entrou na sala"

                # Fecha conexão anterior do mesmo client_id se houver
                old_ws = room.connections.get(cid)
                if old_ws and old_ws is not websocket:
                    try:
                        await old_ws.close()
                    except Exception:
                        pass
                room.connections[cid] = websocket
                room.touch()
                await broadcast_state(room, toast=toast_msg)
                continue

            if not client_id or client_id not in room.participants:
                await websocket.send_json({"type": "error", "message": "Conecte-se à sala primeiro."})
                continue

            is_host = room.host_id == client_id

            if action == "claim_host":
                host_online = bool(
                    room.host_id
                    and room.host_id in room.participants
                    and room.participants[room.host_id].online
                )
                if not host_online:
                    for p in room.participants.values():
                        p.is_host = p.id == client_id
                    room.host_id = client_id
                    room.touch()
                    await broadcast_state(
                        room, toast=f"👑 {room.participants[client_id].name} assumiu como anfitrião"
                    )
                continue

            if action == "preview_album":
                if not is_host:
                    continue
                album_data = msg.get("album")
                room.preview_album = album_data if isinstance(album_data, dict) else None
                if "include_cover_vote" in msg:
                    room.include_cover_vote = bool(msg["include_cover_vote"])
                room.touch()
                await broadcast_state(room)
                continue

            if action == "toggle_cover_vote":
                if not is_host:
                    continue
                room.include_cover_vote = bool(msg.get("include_cover_vote", True))
                room.touch()
                await broadcast_state(room)
                continue

            if action == "start_session":
                if not is_host:
                    continue
                album_data = msg.get("album") or room.preview_album
                if not isinstance(album_data, dict) or not album_data.get("tracks"):
                    await websocket.send_json({"type": "error", "message": "Escolha um álbum antes de começar."})
                    continue
                include_cover = bool(msg.get("include_cover_vote", room.include_cover_vote))
                room.include_cover_vote = include_cover
                room.album = album_data
                room.preview_album = album_data
                room.items = _build_session_items(album_data, include_cover)
                room.current_index = 0
                room.votes = {}
                room.phase = "playing"
                room.touch()
                await broadcast_state(room, toast=f"💿 Começou: {album_data.get('title', 'Álbum')}")
                continue

            if action == "set_track":
                if not is_host or room.phase != "playing":
                    continue
                idx = int(msg.get("index", 0))
                if 0 <= idx < len(room.items):
                    room.current_index = idx
                    room.touch()
                    await broadcast_state(room)
                continue

            if action == "vote":
                if room.phase != "playing":
                    continue
                item_id = str(msg.get("item_id", "")).strip()
                valid_ids = {it["id"] for it in room.items}
                if item_id not in valid_ids:
                    continue
                try:
                    raw_score = float(msg.get("score"))
                except (TypeError, ValueError):
                    continue
                score = round(max(0.0, min(10.0, raw_score)), 1)
                reaction = str(msg.get("reaction", "")).strip()[:60]
                room.votes.setdefault(item_id, {})[client_id] = {
                    "score": score,
                    "reaction": reaction,
                    "updated_at": time.time(),
                }
                room.touch()
                await broadcast_state(room)
                continue

            if action == "clear_vote":
                if room.phase != "playing":
                    continue
                item_id = str(msg.get("item_id", "")).strip()
                if item_id in room.votes:
                    room.votes[item_id].pop(client_id, None)
                    room.touch()
                    await broadcast_state(room)
                continue

            if action == "finish_session":
                if not is_host or room.phase != "playing":
                    continue
                room.phase = "results"
                summary = room.build_summary()
                if room.album and summary and summary.get("overall_avg") is not None:
                    entry = {
                        "id": f"{room.album.get('id', '')}_{int(time.time())}",
                        "title": room.album.get("title", "Álbum"),
                        "artist": room.album.get("artist", ""),
                        "cover": room.album.get("cover", ""),
                        "overall_avg": summary["overall_avg"],
                        "cover_avg": (summary.get("cover") or {}).get("avg"),
                        "voters_count": len(summary.get("participant_averages", [])),
                        "finished_at": int(time.time()),
                    }
                    # Evita duplicar se encerrar o mesmo álbum imediatamente
                    room.history = [h for h in room.history if h["title"] != entry["title"] or h["artist"] != entry["artist"]]
                    room.history.insert(0, entry)
                    room.history.sort(key=lambda h: h["overall_avg"], reverse=True)
                room.touch()
                await broadcast_state(room, toast="🏆 Avaliação encerrada! Confira o resultado")
                continue

            if action == "back_to_playing":
                if not is_host or room.phase != "results":
                    continue
                room.phase = "playing"
                room.touch()
                await broadcast_state(room, toast="Voltamos para as faixas")
                continue

            if action == "reset_to_setup":
                if not is_host:
                    continue
                room.phase = "setup"
                room.album = None
                room.preview_album = None
                room.items = []
                room.current_index = 0
                room.votes = {}
                room.touch()
                await broadcast_state(room, toast="Escolhendo o próximo álbum...")
                continue

            if action == "kick_participant":
                if not is_host:
                    continue
                target_id = str(msg.get("target_id", ""))
                if target_id and target_id != client_id and target_id in room.participants:
                    removed = room.participants.pop(target_id)
                    ws_target = room.connections.pop(target_id, None)
                    if ws_target:
                        try:
                            await ws_target.send_json({"type": "kicked", "message": "Você foi removido da sala."})
                            await ws_target.close()
                        except Exception:
                            pass
                    room.touch()
                    await broadcast_state(room, toast=f"{removed.name} saiu da sala")
                continue

            if action == "ping":
                await websocket.send_json({"type": "pong"})

    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        if client_id and room.connections.get(client_id) is websocket:
            room.connections.pop(client_id, None)
            if client_id in room.participants:
                room.participants[client_id].online = False
                room.touch()
                await broadcast_state(room, toast=f"{room.participants[client_id].name} ficou offline")


if __name__ == "__main__":
    import uvicorn

    port = int(os.environ.get("PORT", "8000"))
    is_local = os.environ.get("RENDER") is None and os.environ.get("RAILWAY_ENVIRONMENT") is None
    uvicorn.run("app:app", host="0.0.0.0", port=port, reload=is_local)
