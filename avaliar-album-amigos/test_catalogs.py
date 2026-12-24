import os
import unittest
from unittest.mock import AsyncMock, patch

import httpx

import catalogs


class CatalogTests(unittest.IsolatedAsyncioTestCase):
    def test_links(self):
        for url, result in {
            "https://music.apple.com/us/album/name/1234?i=1235": ("apple", "us-1234"),
            "https://music.apple.com/br/album/1234": ("apple", "br-1234"),
            "https://open.spotify.com/intl-pt/album/" + "a" * 22: ("spotify", "album-" + "a" * 22),
            "https://music.youtube.com/playlist?list=OLAK5uy_demo": ("youtube", "list-OLAK5uy_demo"),
            "https://youtu.be/ABCDEFGHIJK": ("youtube", "video-ABCDEFGHIJK"),
            "https://www.youtube.com/watch?v=ABCDEFGHIJK&list=PL1234": ("youtube", "list-PL1234"),
        }.items():
            self.assertEqual(catalogs.parse_link(url), result)
        for url in ["https://music.apple.com.other.org/us/album/a/123", "https://example.com", "file:///foo"]:
            with self.assertRaises(ValueError):
                catalogs.parse_link(url)

    @patch.dict(os.environ, {"SPOTIFY_CLIENT_ID": "mock", "SPOTIFY_CLIENT_SECRET": "mock"})
    async def test_search_partial_failure(self):
        with patch.object(catalogs, "_apple_search", return_value=[{"id": "br-1"}]), \
             patch.object(catalogs, "_spotify_search", side_effect=TimeoutError), \
             patch.object(catalogs, "_youtube", return_value=[{"id": "album-MPRE1"}]):
            data = await catalogs.search("Garoa", "all")
        self.assertEqual(list(data["warnings"]), ["spotify"])
        self.assertEqual([r["id"] for r in data["results"]], ["br-1", "album-MPRE1"])

    async def test_match_only_unique_edition(self):
        row = dict(title="Sao", artist="Luar", year="2026", track_count=1, id="br-1")
        album = dict(id="youtube:album-MPRE1", kind="album", title="São", artist="Luar",
                     year="2026", tracks=[{}])
        for rows in [[row, row], [dict(row, year="2025")], [dict(row, artist="Outro")]]:
            with patch.object(catalogs, "_apple_search", return_value=rows):
                await catalogs.match_apple(album)
                self.assertNotIn("apple_key", album)
        with patch.object(catalogs, "_apple_search", return_value=[row]):
            await catalogs.match_apple(album)
            self.assertEqual(album["apple_key"], "br-1")

    async def test_editorial_video(self):
        with patch.dict(os.environ, {"APPLE_MUSIC_DEVELOPER_TOKEN": "mock", "APPLE_MOTION_ENABLED": "1"}):
            for url in ("https://video.itunes.apple.com/asset.m3u8",
                        "https://a.mzstatic.com/square.mp4", "https://example.org/untrusted.mp4", None):
                data = {"id": "42", "attributes": {"editorialVideo": {"motionSquareVideo1x1": {"video": url}}}}
                response = httpx.Response(200, json={"data": [data]}, request=httpx.Request("GET", "https://api.music.apple.com"))
                with patch.object(httpx.AsyncClient, "get", AsyncMock(return_value=response)):
                    asset = await catalogs.motion_art("br-42")
                if not url or "example.org" in url:
                    self.assertIsNone(asset)
                else:
                    self.assertEqual(asset, {"url": url, "hls": url.endswith("m3u8")})
        with patch.dict(os.environ, {"APPLE_MOTION_ENABLED": "0"}):
            self.assertIsNone(await catalogs.motion_art("br-42"))

    @patch.dict(os.environ, {"APPLE_MUSIC_DEVELOPER_TOKEN": ""})
    async def test_apple_lookup_metadata(self):
        rows = [{"wrapperType": "collection", "collectionName": "Garoa"},
                {"wrapperType": "track", "kind": "song", "trackName": "Lua", "trackId": 17}]
        response = httpx.Response(200, json={"results": rows}, request=httpx.Request("GET", "https://itunes.apple.com"))
        with patch.object(httpx.AsyncClient, "get", AsyncMock(return_value=response)) as get:
            album = await catalogs.load("apple", "us-42")
            self.assertEqual(get.call_args.kwargs["params"]["country"], "US")
            self.assertEqual(album["tracks"][0]["apple_track_id"], "17")
            await catalogs.match_apple(album)
            self.assertEqual(album["apple_key"], "us-42")

    @patch.dict(os.environ, {"APPLE_MUSIC_DEVELOPER_TOKEN": "mock"})
    async def test_music_catalog_search_and_selection(self):
        song = {"id": "34", "type": "songs", "attributes": {"name": "Sol", "artistName": "Lua"}}
        album = {"id": "43", "attributes": {"name": "Dia", "artistName": "Lua"},
                 "relationships": {"tracks": {"data": [song]}}}
        with patch.object(catalogs, "_apple_catalog", side_effect=[
            {"results": {"albums": {"data": [album]}}}, {"data": [album]}
        ]):
            items = await catalogs.search("Dia", "apple")
            entry = items["results"][0]
            result = await catalogs.load(entry["source"], entry["id"])
            self.assertEqual(result["id"], "apple:br-43")
            self.assertEqual(result["tracks"][0]["apple_track_id"], "34")

    @patch.dict(os.environ, {"SPOTIFY_CLIENT_ID": "mock", "SPOTIFY_CLIENT_SECRET": "mock"})
    async def test_spotify_search_and_select(self):
        ident = "A" * 22
        request = httpx.Request("GET", "https://api.spotify.com")
        token = httpx.Response(200, json={"access_token": "test", "expires_in": 60}, request=request)
        row = {"id": ident, "name": "Noite", "artists": [{"name": "Lua"}]}
        response = httpx.Response(200, json={"albums": {"items": [row]}}, request=request)
        with patch.object(httpx.AsyncClient, "post", return_value=token), \
             patch.object(httpx.AsyncClient, "get", return_value=response), \
             patch.object(catalogs, "get_spotify_entity", return_value={
                 "title": "Noite", "artist": "Lua", "tracks": [{"id": "t_1"}]}) as load:
            result = await catalogs.search("Lua", "spotify")
            await catalogs.load("spotify", result["results"][0]["id"])
            load.assert_awaited_once_with("https://open.spotify.com/album/" + ident)

    async def test_youtube_selection(self):
        row = {"title": "Dia", "artists": [{"name": "Lua"}], "browseId": "MPRE_123"}
        with patch("ytmusicapi.YTMusic") as api:
            api.return_value.search.return_value = [row]
            api.return_value.get_album.return_value = dict(row, tracks=[
                {"title": "Um", "videoId": "ABCDEFGHIJK", "duration_seconds": 124}
            ])
            result = await catalogs.search("Dia", "youtube")
            album = await catalogs.load("youtube", result["results"][0]["id"])
            self.assertEqual(album["tracks"][0]["duration_ms"], 124000)
            self.assertEqual(album["tracks"][0]["youtube_id"], "ABCDEFGHIJK")
