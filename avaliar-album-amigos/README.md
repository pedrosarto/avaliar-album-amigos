# 💿 DiscoClub — Avaliar Álbum com Amigos

Site interativo inspirado no [Avaliar Álbum do Conteudinho](https://conteudinho.online/avaliar-album), adaptado para **salas privadas com código** onde você e seus amigos avaliam álbuns ou playlists faixa a faixa **em tempo real**.

## ✨ Funcionalidades
- **Salas com código de 4 caracteres** (ex: `M4K9`) e **link direto de convite** (`/?sala=M4K9`).
- **Tempo real via WebSockets**: as notas de 0 a 10 e reações/comentários aparecem na hora para todo mundo.
- **Busca por plataforma** com filtros para Spotify, YouTube e Apple Music. Também aceita links e combina resultados das fontes disponíveis.
- **Player do Spotify + Prévias gratuitas (30s)**: quem tem Spotify Premium logado ouve a faixa inteira no player embutido; quem não tem pode alternar para a prévia de 30s com 1 clique.
- **Avaliação da capa do álbum** (com modal para ampliar a capa).
- **Resumo final completo**: nota geral do álbum, melhor faixa, pior faixa, maior discordância ("treta"), maior consenso, mais generoso, mais crítico, tabela com a nota de cada amigo e botão para copiar o resumo pronto pro WhatsApp/Discord!

---

## 🚀 Como rodar no seu PC agora

### Opção fácil (Windows)
Dê dois cliques no arquivo **`start.bat`**. O servidor vai abrir em:
`http://localhost:8000`

### Pelo terminal
Use Python 3.10 ou superior. Instale as dependências antes de iniciar.
```bash
python -m pip install -r requirements.txt
python app.py
```
> Dica para testar sozinho: abra duas abas do navegador em `http://localhost:8000` — uma como anfitrião (criando a sala) e outra como amigo (entrando com o código)!

---

## 🌐 Como publicar GRÁTIS na internet (link público pros amigos)

### Opção 1: Render.com (link fixo gratuito — recomendado)
Este projeto já vem configurado com `render.yaml` e `requirements.txt`:
1. Suba esta pasta para um repositório no **GitHub** (pode ser público ou privado).
2. Acesse [render.com](https://render.com), crie uma conta gratuita e clique em **New → Blueprint** (ou **Web Service**).
3. Conecte seu repositório — o Render detecta automaticamente o `render.yaml` (`pip install -r requirements.txt` e `uvicorn app:app --host 0.0.0.0 --port $PORT`).
4. Em ~2 minutos você recebe um link público `https://avaliar-album-amigos.onrender.com` pronto para mandar no grupo!

### Opção 2: Compartilhar direto do seu PC em 10 segundos (Cloudflare Quick Tunnel)
Se quiser jogar agora mesmo com seus amigos sem subir pro GitHub:
1. Deixe o `start.bat` rodando.
2. Se tiver o `cloudflared` instalado (ou via `winget install Cloudflare.cloudflared`), rode:
   ```bash
   cloudflared tunnel --url http://localhost:8000
   ```
3. Ele gera na hora um link público `https://...trycloudflare.com` — mande esse link pros seus amigos!

---

## 🔀 Deploy dividido: servidor no Render + site no Vercel

1. **Render** (servidor): crie o Web Service a partir deste repositório (o `render.yaml` já configura tudo). Anote a URL, ex.: `https://avaliar-album-amigos.onrender.com`.
2. Edite `static/config.js` e coloque essa URL em `window.BACKEND_URL`; faça commit e push.
3. **Vercel** (site): importe o mesmo repositório. O `vercel.json` já define `static` como pasta de saída; não precisa de Build Command.
4. No Render, em *Environment*, crie `ALLOWED_ORIGINS` com a URL do Vercel (ex.: `https://meu-site.vercel.app`) para liberar o CORS.

## Busca e capas animadas

Selecione Todos ou uma plataforma e pesquise pelo título ou artista. Links colados no mesmo campo têm prioridade sobre o filtro. A votação usa até 100 faixas.

| Fonte | Pesquisa | Links aceitos |
| --- | --- | --- |
| Spotify | Web API com credenciais do aplicativo | Álbum ou playlist pública em open.spotify.com e URI do Spotify |
| YouTube | Álbuns do YouTube Music via ytmusicapi, biblioteca não oficial | Álbum, playlist pública ou vídeo do YouTube, YouTube Music e youtu.be |
| Apple Music | Catálogo BR da Apple Music API, com alternativa pelo iTunes Search | Álbum de music.apple.com, inclusive com o parâmetro de faixa e loja de outro país |

A busca em Todos mantém os resultados das fontes disponíveis. Se nenhuma retornar resultados, tenta o Deezer. O acesso a metadados do YouTube depende da disponibilidade regional e da biblioteca. Os vídeos do YouTube aparecem como uma faixa e os links abrem a plataforma. As funções de pesquisa não baixam áudio.

### Configuração do servidor

Use variáveis de ambiente no serviço Python (no Render, em **Environment**). Nunca grave segredos em arquivos de `static`, no Git ou na aplicação cliente. Depois de configurar, reinicie o backend. O serviço guarda salas em memória, então faça isso sem sessões em andamento.

| Variável | Uso |
| --- | --- |
| `SPOTIFY_CLIENT_ID` e `SPOTIFY_CLIENT_SECRET` | Credenciais de aplicativo do Spotify for Developers para busca textual. Sem elas, cole o link público. |
| `APPLE_MUSIC_DEVELOPER_TOKEN` | Token de desenvolvedor válido do MusicKit, renovado antes de expirar. Sem ele, a pesquisa usa o catálogo público do iTunes. |
| `APPLE_MOTION_ENABLED` | Defina como `1` somente se o uso das capas editoriais no seu site estiver autorizado. O token por si só não concede licença de uso. |

O sistema compara título e artista e, quando disponíveis, ano e quantidade de faixas. Ele ignora correspondências ambíguas e não atribui a uma playlist a capa de um álbum. A rota de vídeo consulta, de forma experimental, o atributo opcional `editorialVideo.motionSquareVideo1x1.video`. Sua disponibilidade para aplicativos terceiros não foi confirmada. A reprodução silenciosa exige uma URL HTTPS da Apple e compatibilidade do vídeo com o navegador. Para HLS sem suporte nativo, o navegador carrega hls.js com verificação de integridade. Sem credenciais, acesso, compatibilidade ou vídeo, permanece o efeito local. A opção **Ver capa original** e a preferência por movimento reduzido desativam o movimento.

### Verificação

Execute `python -m unittest discover` na pasta da aplicação após instalar as dependências. Os testes simulam as respostas dos provedores. Para validar uma integração real, escolha um álbum, confira as faixas e verifique a resposta de `/api/music/artwork/br-ID`, substituindo ID pelo código numérico do álbum. Uma resposta com `motion: null` mantém a animação local.
