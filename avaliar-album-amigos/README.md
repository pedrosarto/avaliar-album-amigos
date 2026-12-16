# 💿 DiscoClub — Avaliar Álbum com Amigos

Site interativo inspirado no [Avaliar Álbum do Conteudinho](https://conteudinho.online/avaliar-album), adaptado para **salas privadas com código** onde você e seus amigos avaliam álbuns ou playlists faixa a faixa **em tempo real**.

## ✨ Funcionalidades
- **Salas com código de 4 caracteres** (ex: `M4K9`) e **link direto de convite** (`/?sala=M4K9`).
- **Tempo real via WebSockets**: as notas de 0 a 10 e reações/comentários aparecem na hora para todo mundo.
- **Busca de álbuns sem precisar de chave de API**: pesquise por nome/artista (iTunes/Deezer) ou cole direto um link de **álbum ou playlist do Spotify**.
- **Player do Spotify + Prévias gratuitas (30s)**: quem tem Spotify Premium logado ouve a faixa inteira no player embutido; quem não tem pode alternar para a prévia de 30s com 1 clique.
- **Avaliação da capa do álbum** (com modal para ampliar a capa).
- **Resumo final completo**: nota geral do álbum, melhor faixa, pior faixa, maior discordância ("treta"), maior consenso, mais generoso, mais crítico, tabela com a nota de cada amigo e botão para copiar o resumo pronto pro WhatsApp/Discord!

---

## 🚀 Como rodar no seu PC agora

### Opção fácil (Windows)
Dê dois cliques no arquivo **`start.bat`**. O servidor vai abrir em:
`http://localhost:8000`

### Pelo terminal
```bash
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
