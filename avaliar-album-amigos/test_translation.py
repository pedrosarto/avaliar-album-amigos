import unittest

import httpx

from music_api import _translate_lines_to_pt


class TranslationTests(unittest.IsolatedAsyncioTestCase):
    async def test_merged_lines_and_repeated_chorus(self):
        def respond(request):
            self.assertEqual(request.url.params["tl"], "pt")
            text = request.url.params["q"]
            result = {"Hello": "Olá", "Good night": "Boa noite"}.get(text, "Olá, boa noite")
            return httpx.Response(200, json=[[[result]], None, "en"])

        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            lines, lang = await _translate_lines_to_pt(client, ["Hello", "Good night", "Hello"])
        self.assertEqual(lines, ["Olá", "Boa noite", "Olá"])
        self.assertEqual(lang, "en")

    async def test_no_fake_translation(self):
        for response in (httpx.Response(429), httpx.Response(200, json=[[["Hello"]], None, "en"])):
            async with httpx.AsyncClient(transport=httpx.MockTransport(lambda req: response)) as client:
                lines, _ = await _translate_lines_to_pt(client, ["Hello"])
            self.assertEqual(lines, [""])

    async def test_portuguese(self):
        def respond(request):
            return httpx.Response(200, json=[[["Boa noite"]], None, "pt-BR"])

        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            result = await _translate_lines_to_pt(client, ["Boa noite"])
        self.assertEqual(result, (["Boa noite"], "pt-br"))
