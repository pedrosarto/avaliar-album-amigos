// URL do servidor (Render). Definida em config.js; vazio = mesmo domínio do site.
const API_BASE = String(window.BACKEND_URL || "").replace(/\/+$/, "");
const WS_BASE = API_BASE
  ? API_BASE.replace(/^http/i, "ws")
  : `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}`;

(() => {
  "use strict";

  const EMOJIS = ["🎧", "🎸", "🥁", "🎹", "🎤", "💿", "🔥", "⚡", "🌙", "🦊", "👾", "🪩"];
  const LOCAL_HISTORY_KEY = "discoclub_local_history_v1";
  const PROFILE_KEY = "discoclub_profile_v1";
  const ACTIVE_ROOM_KEY = "discoclub_active_room_v1";

  let clientId = sessionStorage.getItem("discoclub_client_id");
  if (!clientId) {
    clientId = crypto.randomUUID
      ? crypto.randomUUID()
      : `u_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    sessionStorage.setItem("discoclub_client_id", clientId);
  }

  const savedProfile = loadJSON(PROFILE_KEY, { name: "", emoji: "🎧" });

  const state = {
    name: savedProfile.name || "",
    emoji: EMOJIS.includes(savedProfile.emoji) ? savedProfile.emoji : "🎧",
    roomCode: null,
    room: null,
    ws: null,
    pingTimer: null,
    reconnectTimer: null,
    intentionalLeave: false,
    playerMode: "spotify",
    renderedTrackKey: null,
    renderedPlayerKey: null,
    resultsSort: "rank",
    savedResultKey: null,
    accentCoverUrl: null,
    voteDebounce: null,
    myScore: null,
    translatePt: true,
    lyricsCache: new Map(),
    lyricsTrackKey: null,
    lyricsData: null,
    lyricsLineIndex: 0,
    playback: null,
    spotifyIframeApi: null,
    spotifyController: null,
    spotifyControllerUri: null,
  };

  window.onSpotifyIframeApiReady = (IFrameAPI) => {
    state.spotifyIframeApi = IFrameAPI;
    if (state.room && state.room.phase === "playing") {
      const current = state.room.items?.[state.room.current_index];
      if (current && current.spotify_id && state.playerMode === "spotify") {
        state.renderedPlayerKey = null;
        renderPlayerIfNeeded(state.room, current);
      }
    }
  };

  const $ = (id) => document.getElementById(id);

  function loadJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function saveJSON(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch {
      // ignore
    }
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatScore(val) {
    if (val === null || val === undefined || Number.isNaN(Number(val))) return "–";
    return Number(val).toFixed(1).replace(".", ",");
  }

  function formatDuration(ms) {
    if (!ms || ms <= 0) return "0:00";
    const totalSec = Math.round(ms / 1000);
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  // Escala de 6 cores idêntica ao Conteudinho
  function scoreClass(val) {
    if (val === null || val === undefined || Number.isNaN(Number(val))) return "";
    const n = Number(val);
    if (n >= 9.95) return "s-top";
    if (n >= 7.5) return "s-hi";
    if (n >= 5.5) return "s-mid";
    if (n >= 3.0) return "s-lo";
    if (n > 0) return "s-red";
    return "s-zero";
  }

  function scoreColorHex(val) {
    const cls = scoreClass(val);
    if (cls === "s-top") return "#3ee6ff";
    if (cls === "s-hi") return "#6ee77a";
    if (cls === "s-mid") return "#ffcf52";
    if (cls === "s-lo") return "#ff8f4a";
    if (cls === "s-red") return "#ff3333";
    if (cls === "s-zero") return "#000000";
    return "#ffd23f";
  }

  function scoreTier(val) {
    if (val === null || val === undefined) return "Sem nota";
    const n = Number(val);
    if (n >= 9.2) return "Obra-Prima";
    if (n >= 8.4) return "Clássico";
    if (n >= 7.5) return "Muito Bom";
    if (n >= 6.4) return "Bom";
    if (n >= 5.0) return "Mediano";
    return "Polêmico";
  }

  function showToast(message) {
    if (!message) return;
    const box = $("toast-container");
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = message;
    box.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity .25s ease";
      setTimeout(() => el.remove(), 260);
    }, 2800);
  }

  // A moldura permanece fixa. Só trocamos a arte quando muda a URL,
  // para que os votos e a troca de faixa não reiniciem o movimento.
  function setCover(id, url) {
    const image = $(id);
    const frame = image.closest(".aa-cover");
    if ((image.getAttribute("src") || "") === url) return;
    frame.classList.remove("has-art");
    if (!url) {
      image.removeAttribute("src");
      return;
    }
    image.onload = () => frame.classList.add("has-art");
    image.onerror = () => frame.classList.remove("has-art");
    image.src = url;
  }

  // Uma única amostra por álbum define o foco da câmera, a luz e as áreas
  // de névoa. A máscara protege os contornos e os detalhes de alto contraste.
  function sampleArtwork(img) {
    const size = 64;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, size, size);
    const pixels = ctx.getImageData(0, 0, size, size);
    const data = pixels.data;
    let best, bestScore = 0, weight = 0, cx = 0, cy = 0, warmth = 0, light = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const x = (i / 4) % size, y = Math.floor(i / 4 / size);
      const max = Math.max(r, g, b);
      const sat = max ? (max - Math.min(r, g, b)) / max : 0;
      const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      const edge = (x ? Math.abs(g - data[i - 3]) : 0)
        + (y ? Math.abs(g - data[i - 4 * size + 1]) : 0);
      const focus = (edge + 20 * sat) * data[i + 3] / 255;
      weight += focus;
      cx += x * focus;
      cy += y * focus;
      warmth += (r - b) * lum;
      light += lum;
      const score = sat * (1 - Math.abs(lum - 0.6));
      if (lum >= .25 && lum <= .9 && score > bestScore) {
        bestScore = score;
        best = [r, g, b];
      }
      data[i + 3] *= (.18 + .82 * Math.sqrt(lum)) / (1 + edge / 30);
    }
    const root = document.documentElement;
    if (bestScore > .18) {
      const boost = v => Math.min(255, Math.round(v * .85 + 45));
      root.style.setProperty("--aa-acc", `rgb(${best.map(boost).join(" ")})`);
    }
    if (weight) {
      const percent = n => Math.max(24, Math.min(76, 100 * n / weight / (size - 1)));
      root.style.setProperty("--art-focus", `${percent(cx)}% ${percent(cy)}%`);
    }
    root.classList.toggle("art-cool", warmth < -6 * light);
    ctx.putImageData(pixels, 0, 0);
    root.style.setProperty("--art-mask", `url("${canvas.toDataURL()}")`);
  }

  function applyStageArtwork(coverUrl) {
    if (state.accentCoverUrl === coverUrl) return;
    state.accentCoverUrl = coverUrl;
    const safeUrl = coverUrl ? `url("${coverUrl.replace(/"/g, "")}")` : "none";
    ["play-bg", "play-halo", "play-disc-label", "res-bg", "res-halo", "res-disc-label"].forEach(id => {
      $(id).style.backgroundImage = safeUrl;
    });
    const root = document.documentElement;
    root.classList.remove("art-cool");
    root.style.setProperty("--aa-acc", "#ffd23f");
    root.style.removeProperty("--art-focus");
    root.style.removeProperty("--art-mask");
    if (!coverUrl) return;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (state.accentCoverUrl !== coverUrl) return;
      try {
        sampleArtwork(img);
      } catch {
        // A capa visível não exige acesso aos pixels de outro domínio.
      }
    };
    img.src = coverUrl;
  }

  function syncEditorialArt() {
    const room = state.room;
    const setup = room?.phase === "setup";
    const album = setup ? room.preview_album : room?.album;
    const id = $("dlg-cover").open ? "dlg-cover-img" : setup
      ? (isHost() ? "prep-cover" : "guest-preview-cover")
      : room?.phase === "playing" ? "play-cover" : "res-cover";
    editorialArt.sync(API_BASE, album?.apple_key, album ? $(id) : null);
  }

  function initArtwork() {
    editorialArt.motion.addEventListener("change", syncEditorialArt);
    $("dlg-cover").addEventListener("close", syncEditorialArt);
    function setMotion(enabled) {
      document.documentElement.classList.toggle("art-still", !enabled);
      $("btn-toggle-art").textContent = enabled ? "Ver capa original" : "Animar capas";
    }
    setMotion(loadJSON("discoclub_motion", true));
    $("btn-toggle-art").addEventListener("click", () => {
      const enabled = document.documentElement.classList.contains("art-still");
      setMotion(enabled);
      saveJSON("discoclub_motion", enabled);
      syncEditorialArt();
    });
  }

  function setView(name) {
    ["home", "setup", "play", "results"].forEach((v) => {
      $(`view-${v}`).hidden = v !== name;
    });
    if (name !== "play" && state.playback) {
      state.playback = null;
      state.renderedPlayerKey = state.renderedTrackKey = null;
      stopPreviewAudio();
      clearSpotify();
    }
    const isStage = name === "play" || name === "results";
    document.body.classList.toggle("aa-voting", isStage);
    $("room-pill").hidden = name === "home";
    if (name === "home") {
      stopPreviewAudio();
      renderLocalHistory();
    }
  }

  function showHomeError(msg) {
    const el = $("home-error");
    if (!msg) {
      el.hidden = true;
      el.textContent = "";
    } else {
      el.textContent = msg;
      el.hidden = false;
    }
  }

  function isHost() {
    return Boolean(state.room && state.room.host_id === clientId);
  }

  function syncProfileInputs() {
    const nick = $("input-nickname").value.trim();
    if (nick) state.name = nick;
    saveJSON(PROFILE_KEY, { name: state.name, emoji: state.emoji });
  }

  function ensureNickname() {
    syncProfileInputs();
    if (!state.name) {
      showHomeError("Digite seu apelido antes de criar ou entrar numa sala.");
      $("input-nickname").focus();
      return false;
    }
    showHomeError("");
    return true;
  }

  function sendWS(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(payload));
    }
  }

  // ==================== ROOM API & WEBSOCKET ====================
  async function createRoom() {
    if (!ensureNickname()) return;
    const btn = $("btn-create-room");
    btn.disabled = true;
    try {
      const resp = await fetch(API_BASE + "/api/rooms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_id: clientId, name: state.name, emoji: state.emoji }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.detail || "Não foi possível criar a sala.");
      connectToRoom(data.code);
    } catch (err) {
      showHomeError(err.message || "Erro ao criar sala.");
    } finally {
      btn.disabled = false;
    }
  }

  async function joinRoomByCode(rawCode) {
    if (!ensureNickname()) return;
    const code = String(rawCode || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (code.length < 4) {
      showHomeError("Digite o código de 4 caracteres da sala.");
      $("input-room-code").focus();
      return;
    }
    try {
      const resp = await fetch(`${API_BASE}/api/rooms/${encodeURIComponent(code)}`);
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.detail || "Sala não encontrada.");
      connectToRoom(data.code);
    } catch (err) {
      showHomeError(err.message || "Sala não encontrada.");
    }
  }

  function connectToRoom(code) {
    cleanupSocket();
    state.intentionalLeave = false;
    state.roomCode = code.toUpperCase();
    sessionStorage.setItem(ACTIVE_ROOM_KEY, state.roomCode);

    const url = new URL(window.location.href);
    url.searchParams.set("sala", state.roomCode);
    history.replaceState({}, "", url.toString());

    const ws = new WebSocket(`${WS_BASE}/ws/${encodeURIComponent(state.roomCode)}`);
    state.ws = ws;

    ws.addEventListener("open", () => {
      sendWS({ type: "join", client_id: clientId, name: state.name, emoji: state.emoji });
      state.pingTimer = setInterval(() => sendWS({ type: "ping" }), 25000);
    });

    ws.addEventListener("message", (evt) => {
      let msg;
      try {
        msg = JSON.parse(evt.data);
      } catch {
        return;
      }
      if (msg.type === "state") {
        state.room = msg.room;
        renderRoomState();
        if (msg.toast) showToast(msg.toast);
      } else if (msg.type === "error") {
        showToast(msg.message);
        if (!state.room) {
          showHomeError(msg.message);
          leaveRoom(false);
        }
      } else if (msg.type === "kicked") {
        showToast(msg.message || "Você foi removido da sala.");
        leaveRoom(false);
      }
    });

    ws.addEventListener("close", (evt) => {
      clearInterval(state.pingTimer);
      state.pingTimer = null;
      if (state.intentionalLeave) return;
      if (evt.code === 4004) {
        showHomeError("Essa sala expirou ou não existe mais.");
        leaveRoom(false);
        return;
      }
      state.reconnectTimer = setTimeout(() => {
        if (!state.intentionalLeave && state.roomCode) connectToRoom(state.roomCode);
      }, 2200);
    });
  }

  function cleanupSocket() {
    clearTimeout(state.reconnectTimer);
    clearInterval(state.pingTimer);
    state.reconnectTimer = null;
    state.pingTimer = null;
    if (state.ws) {
      try {
        state.ws.close();
      } catch {
        // ignore
      }
      state.ws = null;
    }
  }

  function leaveRoom(clearUrl = true) {
    state.intentionalLeave = true;
    cleanupSocket();
    state.room = null;
    searchController?.abort();
    syncEditorialArt();
    state.roomCode = null;
    state.renderedTrackKey = null;
    state.renderedPlayerKey = null;
    sessionStorage.removeItem(ACTIVE_ROOM_KEY);
    if (clearUrl) {
      const url = new URL(window.location.href);
      url.searchParams.delete("sala");
      history.replaceState({}, "", url.toString());
    }
    setView("home");
  }

  // ==================== RENDER ROUTER ====================
  function renderRoomState() {
    const room = state.room;
    if (!room) return;
    $("header-room-code").textContent = room.code;

    if (room.phase === "setup") {
      setView("setup");
      applyStageArtwork(room.preview_album?.cover || "");
      renderSetup(room);
    } else if (room.phase === "playing") {
      setView("play");
      applyStageArtwork(room.album?.cover || "");
      renderPlay(room);
    } else if (room.phase === "results") {
      setView("results");
      stopPreviewAudio();
      applyStageArtwork(room.album?.cover || "");
      renderResults(room);
    }
    syncEditorialArt();
  }

  // ==================== SETUP ====================
  function renderSetup(room) {
    const host = isHost();
    $("setup-code-inline").textContent = room.code;
    $("setup-code-side").textContent = room.code;
    $("setup-host-panel").hidden = !host;
    $("setup-guest-panel").hidden = host;

    const onlineCount = room.participants.filter((p) => p.online).length;
    $("setup-count").textContent = `${onlineCount}/${room.participants.length}`;
    $("setup-members").innerHTML = room.participants
      .map((p) => {
        const you = p.id === clientId ? " (você)" : "";
        const role = p.is_host ? "👑 Anfitrião" : p.online ? "Conectado" : "Offline";
        const kick =
          host && p.id !== clientId
            ? `<button type="button" class="kick-btn" data-kick="${esc(p.id)}" title="Remover">✕</button>`
            : "";
        return `
          <li class="member-row ${p.online ? "" : "is-offline"}">
            <span class="avatar-dot" style="background:${esc(p.color)}22; border-color:${esc(p.color)}">${esc(p.emoji)}</span>
            <div class="member-info">
              <div class="member-name">${esc(p.name)}${you}</div>
              <div class="member-tag">${role}</div>
            </div>
            ${kick}
          </li>
        `;
      })
      .join("");

    $("btn-claim-host-setup").hidden = host || room.host_online;

    if (host) {
      const prep = room.preview_album;
      $("chk-include-cover").checked = Boolean(room.include_cover_vote);
      if (prep) {
        $("prep-box").hidden = false;
        setCover("prep-cover", prep.cover || "");
        $("prep-title").textContent = prep.title || "Álbum";
        $("prep-artist").textContent = [prep.artist, prep.year].filter(Boolean).join(" · ");
        const n = (prep.tracks || []).length;
        const hasSp = (prep.tracks || []).some((t) => Boolean(t.spotify_id));
        $("prep-track-count").textContent = n + (n === 1 ? " faixa" : " faixas");
        $("prep-source-badge").textContent = sources[prep.source] || "Catálogo";
        $("apple-album").hidden = !appleLink(prep);
        $("apple-album").href = appleLink(prep);
        $("prep-spotify-enrich").hidden = hasSp;
        if (prep.spotify_search_url) $("link-search-spotify").href = prep.spotify_search_url;
      } else {
        $("prep-box").hidden = true;
      }
    } else {
      const hostUser = room.participants.find((p) => p.id === room.host_id);
      $("guest-wait-title").textContent = hostUser
        ? `${hostUser.name} está escolhendo o álbum…`
        : "Aguardando escolha do álbum…";
      if (room.preview_album) {
        $("guest-album-preview").hidden = false;
        setCover("guest-preview-cover", room.preview_album.cover || "");
        $("guest-preview-title").textContent = room.preview_album.title || "";
        $("guest-preview-artist").textContent = room.preview_album.artist || "";
      } else {
        $("guest-album-preview").hidden = true;
      }
    }

    const histCard = $("room-history-card");
    if (room.history && room.history.length > 0) {
      histCard.hidden = false;
      $("setup-room-history").innerHTML = room.history
        .map(
          (h, idx) => `
          <li>
            <span class="aa-n">${idx + 1}</span>
            <img src="${esc(h.cover)}" alt="">
            <span class="aa-t"><strong>${esc(h.title)}</strong><small>${esc(h.artist)}</small></span>
            <span class="aa-s ${scoreClass(h.overall_avg)}">${formatScore(h.overall_avg)}</span>
          </li>
        `
        )
        .join("");
    } else {
      histCard.hidden = true;
    }
  }

  const sources = { apple: "Apple Music", spotify: "Spotify", youtube: "YouTube", deezer: "Deezer" };
  let provider = "all";
  let searchController;

  function appleLink(album) {
    const match = /^([a-z]{2})-(\d+)$/.exec(album?.apple_key);
    return match ? `https://music.apple.com/${match[1]}/album/${match[2]}` : "";
  }

  function showCatalogLinks(query, names) {
    const q = encodeURIComponent(query);
    const links = {
      spotify: "https://open.spotify.com/search/" + q + "/albums",
      apple: "https://music.apple.com/br/search?term=" + q,
      youtube: "https://music.youtube.com/search?q=" + q,
    };
    $("catalog-links").replaceChildren(...names.filter(name => links[name]).map(name => {
      const a = document.createElement("a");
      a.dataset.provider = name;
      a.href = links[name];
      a.target = "_blank";
      a.rel = "noopener";
      a.textContent = `Buscar em ${sources[name]} ↗`;
      return a;
    }));
  }

  async function catalogRequest(path, query = "") {
    searchController?.abort();
    searchController = new AbortController();
    const { signal } = searchController;
    const status = $("search-status");
    const grid = $("search-results");
    status.className = "note";
    status.textContent = query ? "Buscando álbuns…" : "Carregando faixas…";
    $("catalog-links").replaceChildren();
    if (query) grid.replaceChildren();
    try {
      const resp = await fetch(API_BASE + "/api/music/" + path, { signal });
      const data = await resp.json();
      if (signal.aborted) return;
      if (!resp.ok) throw new Error(typeof data.detail === "string" ? data.detail : "Confira o nome ou link.");
      if (data.album) {
        grid.replaceChildren();
        status.textContent = "";
        $("input-enrich-spotify").value = "";
        $("enrich-status").textContent = "";
        sendWS({ type: "preview_album", album: data.album, include_cover_vote: $("chk-include-cover").checked });
        return;
      }
      const list = data.results || [];
      const unavailable = Object.keys(data.warnings || {});
      const summary = list.length ? "Selecione um resultado." :
        unavailable.length ? "" : "Nenhum resultado. Tente outro nome.";
      status.textContent = [summary, ...Object.values(data.warnings || {})].filter(Boolean).join(" ");
      showCatalogLinks(query, unavailable);
      grid.innerHTML = list.map(alb => `
        <button type="button" class="album-tile" data-source="${esc(alb.source)}" data-id="${esc(alb.id)}">
          <img src="${esc(alb.cover)}" alt="" loading="lazy">
          <span class="source-name">${esc(sources[alb.source] || "Catálogo")}</span>
          <span class="album-tile-title">${esc(alb.title)}</span>
          <span class="album-tile-artist">${esc(alb.artist)}${alb.year ? ` · ${esc(alb.year)}` : ""}</span>
        </button>`).join("");
    } catch (err) {
      if (signal.aborted) return;
      status.className = "note error";
      status.textContent = err.message || "Não foi possível buscar agora.";
      if (query) showCatalogLinks(query, provider === "all" ? ["spotify", "youtube", "apple"] : [provider]);
    }
  }

  function searchAlbumsQuery(q) {
    if (/^(?:https?:\/\/|spotify:|(?:music\.|open\.|www\.|m\.)?(?:spotify\.com|youtube\.com|youtu\.be|apple\.com)\/)/i.test(q)) {
      return catalogRequest("link?url=" + encodeURIComponent(q));
    }
    if (q.length > 120) {
      $("search-status").textContent = "Use até 120 caracteres para a busca por nome.";
      return;
    }
    return catalogRequest("search?" + new URLSearchParams({ q, provider }), q);
  }

  async function enrichWithSpotify() {
    const album = state.room?.preview_album;
    const spUrl = $("input-enrich-spotify").value.trim();
    const status = $("enrich-status");
    if (!album || !spUrl) {
      status.className = "note error";
      status.textContent = "Cole o link do álbum no Spotify primeiro.";
      return;
    }
    status.className = "note";
    status.textContent = "Vinculando ao Spotify…";
    try {
      const resp = await fetch(API_BASE + "/api/music/spotify/enrich", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ album, spotify_url: spUrl }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.detail || "Não foi possível vincular.");
      status.className = "note ok";
      status.textContent = "Player do Spotify vinculado!";
      sendWS({ type: "preview_album", album: data.album, include_cover_vote: $("chk-include-cover").checked });
    } catch (err) {
      status.className = "note error";
      status.textContent = err.message || "Erro ao vincular.";
    }
  }

  // ==================== PLAY STAGE ====================
  function getItemStats(room, itemId) {
    const itemVotes = room.votes?.[itemId] || {};
    const validIds = new Set(room.participants.map((p) => p.id));
    const vals = Object.entries(itemVotes)
      .filter(([pid]) => validIds.has(pid))
      .map(([, v]) => Number(v.score));
    if (!vals.length) return { avg: null, count: 0, vals: [] };
    const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
    return { avg, count: vals.length, vals };
  }

  function renderPlay(room) {
    const host = isHost();
    const items = room.items || [];
    const current = items[room.current_index];
    if (!current || !room.album) return;

    const musicTotal = items.filter((i) => !i.is_cover).length;

    $("play-home-code").textContent = room.code;
    $("stage-room-code").textContent = room.code;
    $("stage-room-avatars").innerHTML = room.participants
      .map(
        (p) =>
          `<span class="aa-room-chip ${p.online ? "" : "off"}" title="${esc(p.name)}">${esc(p.emoji)} ${esc(p.name)}</span>`
      )
      .join("");

    // 1. Segmentos coloridos por nota (aa-segs)
    $("play-segs").innerHTML = items
      .map((it, idx) => {
        const st = getItemStats(room, it.id);
        const cls = [
          st.avg !== null ? scoreClass(st.avg) : "",
          idx === room.current_index ? "now" : "",
          host ? "clickable" : "",
        ]
          .filter(Boolean)
          .join(" ");
        return `<li class="${cls}" data-jump="${idx}" title="${esc(it.title)}"></li>`;
      })
      .join("");

    $("play-pos").textContent = current.is_cover
      ? `Capa · ${room.album.title}`
      : `Faixa ${current.number} de ${musicTotal} · ${room.album.title}`;
    $("play-album-mini").textContent = `${room.album.title} · ${room.album.artist}`;

    const ratedCount = items.filter((it) => getItemStats(room, it.id).count > 0).length;
    $("play-rated-progress").textContent = `${ratedCount}/${items.length}`;

    // 2. Tracklist à esquerda (com coluna Você + Galera, igual ao Conteudinho!)
    const headerRow = `<li class="hd"><span></span><span></span><span class="aa-tl-s me">Você</span><span class="aa-tl-s">Galera</span></li>`;
    const trackRows = items
      .map((it, idx) => {
        const st = getItemStats(room, it.id);
        const mine = room.votes?.[it.id]?.[clientId];
        const isNow = idx === room.current_index;
        const num = it.is_cover ? "🎨" : String(it.number).padStart(2, "0");
        const mineStr = mine ? formatScore(mine.score) : "–";
        const avgStr = st.avg !== null ? formatScore(st.avg) : "–";
        return `
          <li class="${isNow ? "now" : ""} ${host ? "clickable" : ""}" data-jump="${idx}">
            <span class="aa-tl-n">${isNow ? "▶" : num}</span>
            <span class="aa-tl-t">${esc(it.title)}</span>
            <span class="aa-tl-s me ${mine ? scoreClass(mine.score) : ""}">${mineStr}</span>
            <span class="aa-tl-s ${st.avg !== null ? scoreClass(st.avg) : ""}">${avgStr}</span>
          </li>
        `;
      })
      .join("");
    $("play-tracklist").innerHTML = headerRow + trackRows;

    // 3. Meio: número vazado + título serif + artista + capa
    $("play-track-num").textContent = current.is_cover ? "★" : String(current.number).padStart(2, "0");
    $("play-track-title").textContent = current.title;
    $("play-track-artist").textContent = current.artist;
    setCover("play-cover", room.album.cover || "");
    $("audio-track-name").textContent = current.title;

    // 4. Medidores ao lado da capa (Sua nota + Média da galera)
    const myVote = room.votes?.[current.id]?.[clientId];
    const st = getItemStats(room, current.id);

    const meValEl = $("meter-me-val");
    if (myVote) {
      meValEl.textContent = formatScore(myVote.score);
      meValEl.className = scoreClass(myVote.score);
      $("meter-me-sub").textContent = myVote.reaction || "Nota registrada";
      $("meter-me-bar").style.transform = `scaleX(${Math.max(0, Math.min(1, myVote.score / 10))})`;
    } else {
      meValEl.textContent = "–";
      meValEl.className = "";
      $("meter-me-sub").textContent = "Dê sua nota abaixo";
      $("meter-me-bar").style.transform = "scaleX(0)";
    }

    const grpValEl = $("meter-group-val");
    if (st.avg !== null) {
      grpValEl.textContent = formatScore(st.avg);
      grpValEl.className = scoreClass(st.avg);
      $("meter-group-sub").textContent = `${st.count} de ${room.participants.length} votaram`;
      $("meter-group-bar").style.transform = `scaleX(${Math.max(0, Math.min(1, st.avg / 10))})`;
    } else {
      grpValEl.textContent = "–";
      grpValEl.className = "";
      $("meter-group-sub").textContent = "0 votos";
      $("meter-group-bar").style.transform = "scaleX(0)";
    }

    if (st.vals.length >= 2) {
      const diff = Math.max(...st.vals) - Math.min(...st.vals);
      if (diff >= 3.5) $("track-spread-note").textContent = `🔥 Treta! Diferença de ${diff.toFixed(1).replace(".", ",")} pts`;
      else if (diff <= 0.8) $("track-spread-note").textContent = "🤝 Consenso na sala!";
      else $("track-spread-note").textContent = `Variação de ${diff.toFixed(1).replace(".", ",")} pts entre amigos`;
    } else if (st.count === 1) {
      $("track-spread-note").textContent = "1 nota registrada — faltam os outros amigos";
    } else {
      $("track-spread-note").textContent = "Aguardando notas da galera";
    }

    // 5. Direita: Anel gigante (aa-ring) + Feed ao vivo dos amigos (aa-feed)
    const ring = $("track-score-ring");
    const avgEl = $("track-avg-value");
    if (st.avg !== null) {
      const cls = scoreClass(st.avg);
      ring.className = `aa-ring ${cls}`;
      ring.style.setProperty("--p", String(Math.max(0, Math.min(100, st.avg * 10))));
      ring.style.setProperty("--ring-color", scoreColorHex(st.avg));
      avgEl.textContent = formatScore(st.avg);
      avgEl.className = cls;
      $("track-vote-count").textContent = `${st.count} ${st.count === 1 ? "voto" : "votos"}`;
    } else {
      ring.className = "aa-ring";
      ring.style.setProperty("--p", "0");
      ring.style.setProperty("--ring-color", "#ffd23f");
      avgEl.textContent = "–";
      avgEl.className = "";
      $("track-vote-count").textContent = "0 votos";
    }

    const itemVotes = room.votes?.[current.id] || {};
    const sortedFriends = [...room.participants].sort((a, b) => {
      const va = itemVotes[a.id];
      const vb = itemVotes[b.id];
      if (va && !vb) return -1;
      if (!va && vb) return 1;
      if (va && vb) return vb.score - va.score;
      return 0;
    });

    $("live-votes-list").innerHTML = sortedFriends
      .map((p) => {
        const v = itemVotes[p.id];
        const isMe = p.id === clientId;
        const scoreHtml = v
          ? `<span class="aa-feed-score ${scoreClass(v.score)}">${formatScore(v.score)}</span>`
          : `<span class="aa-feed-wait">${p.online ? "votando…" : "offline"}</span>`;
        const reactHtml = v?.reaction ? `<div class="aa-feed-react">${esc(v.reaction)}</div>` : "";
        return `
          <li class="${isMe ? "is-me" : ""} ${p.online ? "" : "off"}">
            <span class="aa-feed-av">${esc(p.emoji)}</span>
            <div class="aa-feed-body">
              <div class="aa-feed-name" style="color:${esc(p.color)}">${esc(p.name)}${p.is_host ? " 👑" : ""}</div>
              ${reactHtml}
            </div>
            ${scoreHtml}
          </li>
        `;
      })
      .join("");

    // 6. Player, letra/tradução e inputs (sem interromper áudio em broadcasts de voto!)
    const trackKey = `${room.album.id}::${room.current_index}::${current.id}`;
    const trackChanged = state.renderedTrackKey !== trackKey;
    if (trackChanged) {
      clearTimeout(state.voteDebounce);
      state.voteDebounce = null;
      state.renderedTrackKey = trackKey;
      const keepPreview = state.playerMode === "preview" && state.playback?.started && current.preview_url;
      state.playerMode = current.spotify_id && !keepPreview ? "spotify" : "preview";
      syncMyVoteInputsFromRoom(room, current.id, true);
      loadLyricsForCurrentTrack(room, current);
    } else {
      syncMyVoteInputsFromRoom(room, current.id, false);
    }
    renderPlayerIfNeeded(room, current);

    // 7. Controles do dock (Anfitrião vs Convidado)
    $("play-host-dock").hidden = !host;
    $("play-guest-note").hidden = host;
    $("btn-claim-host-play").hidden = host || room.host_online;
    if (host) {
      $("btn-prev-track").disabled = room.current_index <= 0;
      const isLast = room.current_index >= items.length - 1;
      $("btn-next-track").textContent = isLast ? "Ver resultado →" : "Próxima →";
    }
  }

  function displayMyScore(score) {
    state.myScore = score;
    const output = $("my-score");
    output.value = formatScore(score);
    output.className = scoreClass(score);
  }

  function syncMyVoteInputsFromRoom(room, itemId, force) {
    const myVote = room.votes?.[itemId]?.[clientId];
    const slider = $("slider-my-score");
    const reactInput = $("input-my-reaction");
    if (!force && state.voteDebounce) return;
    if (force || document.activeElement !== slider) {
      slider.value = myVote?.score ?? slider.defaultValue;
      displayMyScore(myVote?.score ?? null);
    }
    if (force || document.activeElement !== reactInput) {
      reactInput.value = myVote?.reaction || "";
      highlightReaction();
    }
  }

  function clearSpotify() {
    const controller = state.spotifyController;
    state.spotifyController = state.spotifyControllerUri = null;
    controller?.destroy?.();
    $("spotify-player-wrap").replaceChildren();
  }

  function trackEnded(playback) {
    const room = state.room;
    if (!playback?.started || playback !== state.playback || playback.ended ||
        room?.phase !== "playing" || room.current_index !== playback.index) return;
    playback.ended = true;
    playback.playing = false;
    const next = room.items[playback.index + 1];
    if (isHost() && next && !next.is_cover) {
      sendWS({ type: "set_track", index: playback.index + 1 });
    }
  }

  function spotifyUpdate(controller, data) {
    const p = state.playback;
    if (!p || controller !== state.spotifyController || !data || data.isBuffering ||
        (data.playingURI && data.playingURI !== state.spotifyControllerUri)) return;
    const {position, duration, isPaused} = data;
    if (!Number.isFinite(position) || p.ended) return;
    p.playing = !isPaused;
    if (p.playing) p.started = true;
    $("aa-screen").classList.toggle("spin", p.playing);
    // Alguns embeds voltam a zero ao terminar em vez de manter a duração.
    const resetAtEnd = position === 0 && p.remaining <= 1200;
    p.remaining = duration > 0 ? duration - position : Infinity;
    if (isPaused && (p.remaining <= 250 || resetAtEnd)) trackEnded(p);
    else updateLyricsByTime(position);
  }

  function renderPlayerIfNeeded(room, current) {
    const hasSp = Boolean(current.spotify_id);
    const hasPreview = Boolean(current.preview_url);
    const playerKey = `${room.album.id}::${room.current_index}::${current.id}::${state.playerMode}`;
    if (state.renderedPlayerKey === playerKey) return;
    state.renderedPlayerKey = playerKey;
    const previous = state.playback;
    const autoplay = previous && previous.index + 1 === room.current_index &&
      (previous.ended || previous.playing);
    const playback = state.playback = { index: room.current_index, started: false, playing: false, ended: false };
    if (current.is_cover || !hasSp || state.playerMode !== "spotify") clearSpotify();

    stopPreviewAudio();
    const spWrap = $("spotify-player-wrap");
    const prWrap = $("preview-player-wrap");
    const noAudio = $("no-audio-box");
    const screen = $("aa-screen");

    if (current.is_cover) {
      spWrap.hidden = true;
      spWrap.innerHTML = "";
      prWrap.hidden = true;
      noAudio.hidden = false;
      screen.classList.remove("spin");
      return;
    }

    noAudio.hidden = true;
    const searchQ = encodeURIComponent(`${current.title} ${current.artist}`);
    $("link-track-spotify").href = current.spotify_id
      ? `https://open.spotify.com/track/${current.spotify_id}`
      : `https://open.spotify.com/search/${searchQ}`;
    $("link-track-youtube").href = current.youtube_id
      ? "https://www.youtube.com/watch?v=" + encodeURIComponent(current.youtube_id)
      : `https://www.youtube.com/results?search_query=${searchQ}`;
    const apple = appleLink(room.album);
    $("link-track-apple").hidden = !apple;
    $("link-track-apple").href = apple + (current.apple_track_id ? "?i=" + encodeURIComponent(current.apple_track_id) : "");
    $("btn-mode-toggle").hidden = !(hasSp && hasPreview);
    $("btn-spotify-help").hidden = !hasSp;

    if (hasSp && state.playerMode === "spotify") {
      prWrap.hidden = true;
      spWrap.hidden = false;
      const trackUri = current.spotify_uri || `spotify:track:${current.spotify_id}`;
      const togglePreviewHtml = hasPreview
        ? `<button type="button" class="link-btn small" id="btn-inline-preview">Usar prévia 30s</button>`
        : `<span></span>`;

      // Usa Spotify IFrame API (para sincronizar letra + tradução em tempo real!) se já estiver carregada
      if (state.spotifyIframeApi) {
        if (state.spotifyController && spWrap.querySelector("iframe, #sp-embed-mount")) {
          if (state.spotifyControllerUri !== trackUri || previous?.index !== room.current_index) {
            state.spotifyControllerUri = trackUri;
            state.spotifyController.loadUri(trackUri);
            if (autoplay) state.spotifyController.play();
          }
          const bar = spWrap.querySelector(".aa-sp-mini-bar");
          if (bar) {
            bar.innerHTML = `${togglePreviewHtml}<button type="button" class="link-btn small" id="btn-inline-sp-help">Só toca prévia?</button>`;
            bindSpotifyMiniBar(bar, room, current);
          }
        } else {
          spWrap.innerHTML = `
            <div id="sp-embed-mount"></div>
            <div class="aa-sp-mini-bar">
              ${togglePreviewHtml}
              <button type="button" class="link-btn small" id="btn-inline-sp-help">Só toca prévia?</button>
            </div>
          `;
          bindSpotifyMiniBar(spWrap.querySelector(".aa-sp-mini-bar"), room, current);
          const mount = spWrap.querySelector("#sp-embed-mount");
          state.spotifyControllerUri = trackUri;
          state.spotifyIframeApi.createController(
            mount,
            { uri: trackUri, width: "100%", height: 80, theme: "dark" },
            (controller) => {
              if (state.playback !== playback) return controller.destroy?.();
              state.spotifyController = controller;
              controller.addListener("playback_update", e => spotifyUpdate(controller, e?.data));
              if (autoplay) controller.addListener("ready", () => {
                if (state.playback === playback) controller.play();
              });
            }
          );
        }
      } else {
        // Fallback imediato enquanto a Spotify IFrame API carrega
        state.spotifyController = null;
        state.spotifyControllerUri = null;
        spWrap.innerHTML = `
          <iframe
            src="https://open.spotify.com/embed/track/${encodeURIComponent(current.spotify_id)}?utm_source=generator&theme=0"
            allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture"
            loading="lazy"
            title="Spotify"
          ></iframe>
          <div class="aa-sp-mini-bar">
            ${togglePreviewHtml}
            <button type="button" class="link-btn small" id="btn-inline-sp-help">Só toca prévia?</button>
          </div>
        `;
        bindSpotifyMiniBar(spWrap.querySelector(".aa-sp-mini-bar"), room, current);
        screen.classList.add("spin");
      }
    } else {
      state.spotifyController = null;
      state.spotifyControllerUri = null;
      spWrap.hidden = true;
      spWrap.innerHTML = "";
      prWrap.hidden = false;
      const audio = $("audio-el");
      const toggleBtn = $("btn-audio-toggle");
      $("audio-seek").value = "0";
      $("audio-cur").textContent = "0:00";
      $("audio-dur").textContent = "0:30";
      if (hasPreview) {
        audio.src = current.preview_url;
        if (autoplay) audio.play().catch(() => {
          if (state.playback === playback) showToast("Toque em play para liberar o áudio.");
        });
        toggleBtn.disabled = false;
        toggleBtn.textContent = "▶";
        $("audio-label").textContent = "Prévia 30s";
      } else {
        audio.removeAttribute("src");
        toggleBtn.disabled = true;
        toggleBtn.textContent = "–";
        $("audio-label").textContent = "Sem prévia · abra na plataforma";
      }
      screen.classList.remove("spin");
    }
  }

  function bindSpotifyMiniBar(bar, room, current) {
    if (!bar) return;
    bar.querySelector("#btn-inline-preview")?.addEventListener("click", () => {
      state.playerMode = "preview";
      renderPlayerIfNeeded(room, current);
    });
    bar.querySelector("#btn-inline-sp-help")?.addEventListener("click", () => {
      $("dlg-spotify-help").showModal();
    });
  }

  // ==================== LETRA SINCRONIZADA + TRADUÇÃO PT ====================
  function lyricsKeyFor(track) {
    return `${(track.artist || "").trim().toLowerCase()}::${(track.title || "").trim().toLowerCase()}`;
  }

  async function fetchLyricsCached(album, track) {
    if (!track || track.is_cover) return null;
    const key = lyricsKeyFor(track);
    if (state.lyricsCache.has(key)) return state.lyricsCache.get(key);
    const params = new URLSearchParams({
      artist: track.artist || album?.artist || "",
      title: track.title || "",
      album: album?.title || "",
      duration_ms: String(track.duration_ms || 0),
    });
    const resp = await fetch(`${API_BASE}/api/music/lyrics?${params.toString()}`);
    if (resp.status === 404) {
      return { found: false, server_outdated: true };
    }
    if (!resp.ok) return null;
    const data = await resp.json();
    if (data && data.found && !data.translation_incomplete) {
      state.lyricsCache.set(key, data);
    }
    return data;
  }

  async function loadLyricsForCurrentTrack(room, current) {
    const box = $("play-lyrics");
    const linesEl = $("play-lyrics-lines");
    const tagEl = $("lyrics-status-tag");

    if (!current || current.is_cover) {
      box.hidden = true;
      state.lyricsData = null;
      state.lyricsTrackKey = null;
      return;
    }

    box.hidden = false;
    const key = lyricsKeyFor(current);
    state.lyricsTrackKey = key;
    state.lyricsData = null;
    state.lyricsLineIndex = 0;

    tagEl.textContent = "Carregando letra e tradução…";
    linesEl.innerHTML = `<p class="aa-ly wait">Buscando letra sincronizada e tradução em português…</p>`;

    try {
      const data = await fetchLyricsCached(room.album, current);
      if (state.lyricsTrackKey !== key) return; // mudou de faixa durante o fetch
      state.lyricsData = data;
      state.lyricsLineIndex = 0;
      renderCurrentLyricsLine();

      // Pré-carrega a próxima faixa em segundo plano para ficar instantâneo!
      const nextTrack = room.items?.[room.current_index + 1];
      if (nextTrack && !nextTrack.is_cover) {
        fetchLyricsCached(room.album, nextTrack).catch(() => {});
      }
    } catch {
      if (state.lyricsTrackKey !== key) return;
      tagEl.textContent = "Letra";
      linesEl.innerHTML = `<p class="aa-ly wait">Não foi possível carregar a letra agora.</p>`;
    }
  }

  function updateLyricsByTime(posMs) {
    const data = state.lyricsData;
    if (!data || !data.found || !data.synced || !data.lines?.length) return;
    // Pequena antecipação de 250ms para leitura confortável
    const target = posMs + 250;
    let idx = 0;
    for (let i = 0; i < data.lines.length; i++) {
      const t = data.lines[i].time_ms;
      if (t !== null && t <= target) idx = i;
      else break;
    }
    if (idx !== state.lyricsLineIndex) {
      state.lyricsLineIndex = idx;
      renderCurrentLyricsLine();
    }
  }

  function stepLyrics(delta) {
    const data = state.lyricsData;
    if (!data || !data.found || !data.lines?.length) return;
    const next = Math.max(0, Math.min(data.lines.length - 1, state.lyricsLineIndex + delta));
    if (next !== state.lyricsLineIndex) {
      state.lyricsLineIndex = next;
      renderCurrentLyricsLine();
    }
  }

  function renderCurrentLyricsLine() {
    const data = state.lyricsData;
    const linesEl = $("play-lyrics-lines");
    const tagEl = $("lyrics-status-tag");
    const trBtn = $("btn-toggle-translate");

    trBtn.classList.toggle("active", state.translatePt);

    if (data && data.server_outdated) {
      tagEl.textContent = "Reinicie o servidor";
      linesEl.innerHTML = `<p class="aa-ly wait">Feche a janela preta do servidor e abra o start.bat novamente para ativar a tradução.</p>`;
      return;
    }

    if (!data || !data.found) {
      tagEl.textContent = "Letra indisponível";
      linesEl.innerHTML = `<p class="aa-ly wait">Letra não encontrada para esta faixa.</p>`;
      return;
    }

    if (data.instrumental) {
      tagEl.textContent = "Instrumental";
      linesEl.innerHTML = `<p class="aa-ly wait">♪ Faixa instrumental ♪</p>`;
      return;
    }

    const lines = data.lines || [];
    if (!lines.length) {
      tagEl.textContent = "Letra indisponível";
      linesEl.innerHTML = `<p class="aa-ly wait">Letra não encontrada para esta faixa.</p>`;
      return;
    }

    const showTr = state.translatePt && !data.already_pt;
    const langTag = data.lang ? ` · ${data.lang.toUpperCase()} → PT` : "";
    const syncTag = data.synced ? "Sincronizada" : "Manual (‹ ›)";
    tagEl.textContent = showTr ? `Tradução${langTag} · ${syncTag}` : `Letra original · ${syncTag}`;
    trBtn.hidden = Boolean(data.already_pt);

    const cur = lines[state.lyricsLineIndex] || lines[0];
    const next = lines[state.lyricsLineIndex + 1];

    if (state.translatePt && !data.already_pt && (!cur.tr || cur.tr === cur.text)) {
      tagEl.textContent = `Tradução indisponível · ${syncTag}`;
    }
    if (showTr && cur.tr && cur.tr !== cur.text) {
      linesEl.innerHTML = `
        <p class="aa-ly tr">${esc(cur.tr)}</p>
        <p class="aa-ly orig">${esc(cur.text)}</p>
      `;
    } else {
      linesEl.innerHTML = `
        <p class="aa-ly cur">${esc(cur.text)}</p>
        <p class="aa-ly next">${esc(next ? next.text : "♪")}</p>
      `;
    }

    // Se o modal de letra completa estiver aberto, destaca a linha ativa
    const dlg = $("dlg-lyrics");
    if (dlg && dlg.open) {
      dlg.querySelectorAll("li").forEach((li, i) => {
        li.classList.toggle("active", i === state.lyricsLineIndex);
      });
    }
  }

  function openFullLyricsModal() {
    const current = state.room?.items?.[state.room.current_index];
    const data = state.lyricsData;
    const dlg = $("dlg-lyrics");
    $("dlg-lyrics-title").textContent = current ? `${current.title} — ${current.artist}` : "Letra";
    const listEl = $("dlg-lyrics-list");

    if (!data || !data.found || !data.lines?.length) {
      $("dlg-lyrics-sub").textContent = "Letra";
      listEl.innerHTML = `<li><div class="aa-fl-orig">Letra não disponível para esta faixa.</div></li>`;
      dlg.showModal();
      return;
    }

    const showTr = state.translatePt && !data.already_pt && data.lines.some(l => l.tr && l.tr !== l.text);
    $("dlg-lyrics-sub").textContent = showTr ? "Tradução em português + Original" : "Letra completa";
    listEl.innerHTML = data.lines
      .map((ln, idx) => {
        const timeStr = ln.time_ms !== null ? `<span class="aa-fl-time">${formatDuration(ln.time_ms)}</span>` : "";
        if (showTr && ln.tr && ln.tr !== ln.text) {
          return `
            <li data-ly-idx="${idx}" class="${idx === state.lyricsLineIndex ? "active" : ""}">
              ${timeStr}
              <div class="aa-fl-tr">${esc(ln.tr)}</div>
              <div class="aa-fl-orig">${esc(ln.text)}</div>
            </li>
          `;
        }
        return `
          <li data-ly-idx="${idx}" class="${idx === state.lyricsLineIndex ? "active" : ""}">
            ${timeStr}
            <div class="aa-fl-tr">${esc(ln.text)}</div>
          </li>
        `;
      })
      .join("");
    dlg.showModal();
    listEl.querySelector("li.active")?.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  function stopPreviewAudio() {
    const audio = $("audio-el");
    if (!audio) return;
    audio.pause();
    audio.currentTime = 0;
    const btn = $("btn-audio-toggle");
    if (btn && !btn.disabled) btn.textContent = "▶";
    $("aa-screen")?.classList.remove("spin");
  }

  function submitMyVote(delay = 0) {
    const room = state.room;
    if (room?.phase !== "playing" || state.myScore === null) return;
    const current = room.items[room.current_index];
    const score = state.myScore;
    const reaction = $("input-my-reaction").value.trim();
    const fire = () => {
      state.voteDebounce = null;
      sendWS({ type: "vote", item_id: current.id, score, reaction });
    };
    clearTimeout(state.voteDebounce);
    if (delay) state.voteDebounce = setTimeout(fire, delay);
    else fire();
  }

  // ==================== RESULTS STAGE (PALCO RESULTADO CONTEUDINHO) ====================
  function renderResults(room) {
    const summary = room.summary;
    const album = room.album;
    if (!summary || !album) return;

    $("res-kicker").textContent = `Sala ${room.code} · Resultado final`;
    $("res-meta-right").textContent = `${summary.rated_tracks_count}/${summary.total_tracks_count} faixas · ${summary.participant_averages.length} amigos`;
    setCover("res-cover", album.cover || "");
    $("res-album-title").textContent = album.title;
    $("res-album-artist").textContent = [album.artist, album.year].filter(Boolean).join(" · ");
    $("res-tier").textContent = scoreTier(summary.overall_avg);

    const myStats = summary.participant_averages.find((p) => p.id === clientId);
    const overall = summary.overall_avg;
    const coverAvg = summary.cover?.avg ?? null;

    // 3 quadros de nota (igual ao Conteudinho: Sua média, Nota da Galera destacada, Capa)
    const cards = [
      {
        label: "Sua média",
        val: myStats ? myStats.avg : null,
        sub: myStats ? `${myStats.rated_count} faixas` : "Sem votos",
        conj: false,
      },
      {
        label: "Nota da galera",
        val: overall,
        sub: `${summary.participant_averages.length} ${summary.participant_averages.length === 1 ? "pessoa" : "pessoas"}`,
        conj: true,
      },
      {
        label: "Nota da capa",
        val: coverAvg,
        sub: summary.cover ? `${summary.cover.vote_count} votos` : "Não avaliada",
        conj: false,
      },
    ];

    $("res-scores").innerHTML = cards
      .map((c) => {
        const pct = c.val !== null ? Math.max(0, Math.min(1, c.val / 10)) : 0;
        return `
          <div class="aa-res-score ${c.conj ? "conj" : ""}">
            <p class="aa-lab">${esc(c.label)}</p>
            <b class="${c.val !== null ? scoreClass(c.val) : ""}">${formatScore(c.val)}</b>
            <i><u style="transform:scaleX(${pct})"></u></i>
            <small>${esc(c.sub)}</small>
          </div>
        `;
      })
      .join("");

    // Cartões de destaque (Melhor, Pior, Maior treta, Consenso)
    const hls = [];
    if (summary.best_track) {
      hls.push({
        label: "🏆 Melhor faixa",
        title: summary.best_track.title,
        sub: `Nota ${formatScore(summary.best_track.avg)}`,
        cls: scoreClass(summary.best_track.avg),
      });
    }
    if (summary.worst_track && summary.rated_tracks_count > 1) {
      hls.push({
        label: "💀 Pior faixa",
        title: summary.worst_track.title,
        sub: `Nota ${formatScore(summary.worst_track.avg)}`,
        cls: scoreClass(summary.worst_track.avg),
      });
    }
    if (summary.most_divisive && summary.most_divisive.spread > 0) {
      const md = summary.most_divisive;
      hls.push({
        label: "🔥 Maior discordância",
        title: md.title,
        sub: `${md.highest.name} ${formatScore(md.highest.score)} × ${md.lowest.name} ${formatScore(md.lowest.score)}`,
        cls: "s-lo",
      });
    } else if (summary.most_consensus) {
      hls.push({
        label: "🤝 Maior consenso",
        title: summary.most_consensus.title,
        sub: `Nota ${formatScore(summary.most_consensus.avg)}`,
        cls: scoreClass(summary.most_consensus.avg),
      });
    }

    $("res-highlights").innerHTML = hls
      .map(
        (h) => `
        <div class="aa-res-card">
          <p class="aa-res-card-l">${esc(h.label)}</p>
          <strong title="${esc(h.title)}">${esc(h.title)}</strong>
          <small class="${h.cls}">${esc(h.sub)}</small>
        </div>
      `
      )
      .join("");

    // Lista de faixas (aa-res-tl)
    renderResultsTrackList(summary);

    // Direita: Ranking dos amigos (aa-res-rl)
    $("res-friends-n").textContent = String(summary.participant_averages.length);
    $("res-friends-avg").innerHTML = summary.participant_averages
      .map(
        (p, idx) => `
        <li>
          <span class="aa-res-n">${idx + 1}º</span>
          <span class="aa-res-t">${esc(p.emoji)} ${esc(p.name)}</span>
          <span class="aa-res-s ${scoreClass(p.avg)}">${formatScore(p.avg)}</span>
        </li>
      `
      )
      .join("");

    if (room.history && room.history.length > 1) {
      $("res-room-rank-box").hidden = false;
      $("res-room-rank-list").innerHTML = room.history
        .map(
          (h, idx) => `
          <li>
            <span class="aa-res-n">#${idx + 1}</span>
            <span class="aa-res-t">${esc(h.title)}</span>
            <span class="aa-res-s ${scoreClass(h.overall_avg)}">${formatScore(h.overall_avg)}</span>
          </li>
        `
        )
        .join("");
    } else {
      $("res-room-rank-box").hidden = true;
    }

    const host = isHost();
    $("btn-back-to-tracks").hidden = !host;
    $("btn-new-album").hidden = !host;

    const resultKey = `${room.code}::${album.id}::${overall}`;
    if (overall !== null && state.savedResultKey !== resultKey) {
      state.savedResultKey = resultKey;
      saveToLocalHistory({
        title: album.title,
        artist: album.artist,
        cover: album.cover,
        overall_avg: overall,
        voters: summary.participant_averages.map((p) => p.name),
        date: new Date().toLocaleDateString("pt-BR"),
      });
    }
  }

  function renderResultsTrackList(summary) {
    $("btn-sort-rank").classList.toggle("active", state.resultsSort === "rank");
    $("btn-sort-order").classList.toggle("active", state.resultsSort === "order");

    const tracks = [...(summary.tracks || [])];
    if (state.resultsSort === "rank") {
      tracks.sort((a, b) => {
        if (a.avg === null && b.avg === null) return a.number - b.number;
        if (a.avg === null) return 1;
        if (b.avg === null) return -1;
        return b.avg - a.avg;
      });
    } else {
      tracks.sort((a, b) => a.number - b.number);
    }

    $("res-track-list").innerHTML = tracks
      .map((t, idx) => {
        const rank = state.resultsSort === "rank" ? `${idx + 1}` : String(t.number).padStart(2, "0");
        const pills = t.scores.map((s) => `${s.name} ${formatScore(s.score)}`).join(" · ");
        return `
          <li class="${state.resultsSort === "rank" && idx < 3 ? "top" : ""}">
            <span class="aa-res-n">${rank}</span>
            <div class="aa-res-main">
              <div class="aa-res-t">${esc(t.title)}</div>
              <div class="aa-res-pills">${esc(pills || "sem votos")}</div>
            </div>
            <span class="aa-res-s ${t.avg !== null ? scoreClass(t.avg) : ""}">${formatScore(t.avg)}</span>
          </li>
        `;
      })
      .join("");
  }

  function buildShareableText() {
    const room = state.room;
    if (!room || !room.album || !room.summary) return "";
    const s = room.summary;
    const lines = [
      `💿 *${room.album.title}* — ${room.album.artist}`,
      `⭐ Nota da galera: *${formatScore(s.overall_avg)} / 10* (${scoreTier(s.overall_avg)})`,
    ];
    if (s.cover) lines.push(`🎨 Nota da capa: *${formatScore(s.cover.avg)}*`);
    lines.push("");
    if (s.best_track) lines.push(`🏆 Melhor faixa: *${s.best_track.title}* (${formatScore(s.best_track.avg)})`);
    if (s.worst_track && s.rated_tracks_count > 1) {
      lines.push(`💀 Pior faixa: *${s.worst_track.title}* (${formatScore(s.worst_track.avg)})`);
    }
    if (s.most_divisive && s.most_divisive.spread > 0) {
      const md = s.most_divisive;
      lines.push(
        `🔥 Maior discordância: *${md.title}* (${md.highest.name} ${formatScore(md.highest.score)} × ${md.lowest.name} ${formatScore(md.lowest.score)})`
      );
    }
    if (s.participant_averages.length) {
      lines.push("");
      lines.push("👥 Média de cada um:");
      s.participant_averages.forEach((p) => lines.push(`• ${p.emoji} ${p.name}: *${formatScore(p.avg)}*`));
    }
    return lines.join("\n");
  }

  // ==================== LOCAL HISTORY ====================
  function saveToLocalHistory(entry) {
    const list = loadJSON(LOCAL_HISTORY_KEY, []);
    const filtered = list.filter((i) => !(i.title === entry.title && i.artist === entry.artist));
    filtered.unshift(entry);
    filtered.sort((a, b) => b.overall_avg - a.overall_avg);
    saveJSON(LOCAL_HISTORY_KEY, filtered.slice(0, 30));
  }

  function renderLocalHistory() {
    const list = loadJSON(LOCAL_HISTORY_KEY, []);
    const box = $("local-history-box");
    if (!list.length) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    $("local-history-list").innerHTML = list
      .map(
        (h, idx) => `
        <li>
          <span class="aa-n">${idx + 1}</span>
          <img src="${esc(h.cover)}" alt="">
          <span class="aa-t"><strong>${esc(h.title)}</strong><small>${esc(h.artist)} · ${(h.voters || []).join(", ")} · ${esc(h.date || "")}</small></span>
          <span class="aa-s ${scoreClass(h.overall_avg)}">${formatScore(h.overall_avg)}</span>
        </li>
      `
      )
      .join("");
  }

  async function copyText(text, successMsg) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(successMsg);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      showToast(successMsg);
    }
  }

  // ==================== INIT ====================
  function highlightReaction() {
    const value = $("input-my-reaction").value.trim();
    document.querySelectorAll(".chip-btn").forEach(btn =>
      btn.setAttribute("aria-pressed", String(btn.dataset.react === value)));
  }

  function initStageCursor() {
    const motion = matchMedia("(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)");
    document.querySelectorAll(".aa-screen, .aa-dock-box").forEach(surface => {
      const glow = document.createElement("span");
      glow.className = "aa-cursor";
      glow.setAttribute("aria-hidden", "true");
      surface.appendChild(glow);

      surface.addEventListener("pointermove", event => {
        if (!motion.matches || event.pointerType === "touch") return;
        const rect = glow.getBoundingClientRect();
        glow.style.setProperty("--cursor-x", (event.clientX - rect.left) + "px");
        glow.style.setProperty("--cursor-y", (event.clientY - rect.top) + "px");
      });
    });
  }

  function initUI() {
    initArtwork();
    initStageCursor();
    const motion = matchMedia("(hover: hover) and (prefers-reduced-motion: no-preference)");
    document.addEventListener("pointermove", event => {
      if (!motion.matches || document.body.classList.contains("aa-voting")) return;
      const surface = event.target.closest(".aa-box, .aa-search, .album-tile");
      if (!surface) return;
      const rect = surface.getBoundingClientRect();
      surface.style.setProperty("--glow-x", (event.clientX - rect.left) + "px");
      surface.style.setProperty("--glow-y", (event.clientY - rect.top) + "px");
    });
    $("input-nickname").value = state.name;
    const picker = $("emoji-picker");
    picker.innerHTML = EMOJIS.map(
      (em) => `<button type="button" class="emoji-opt ${em === state.emoji ? "selected" : ""}" data-emoji="${em}">${em}</button>`
    ).join("");

    picker.addEventListener("click", (e) => {
      const btn = e.target.closest(".emoji-opt");
      if (!btn) return;
      state.emoji = btn.dataset.emoji;
      picker.querySelectorAll(".emoji-opt").forEach((b) => b.classList.toggle("selected", b === btn));
      syncProfileInputs();
    });

    $("input-nickname").addEventListener("input", () => {
      state.name = $("input-nickname").value.trim();
      saveJSON(PROFILE_KEY, { name: state.name, emoji: state.emoji });
    });

    const slider = $("slider-my-score");
    slider.addEventListener("input", () => {
      displayMyScore(slider.valueAsNumber);
      submitMyVote(110);
    });
    slider.addEventListener("change", () => {
      if (state.voteDebounce) submitMyVote();
    });
    // Um clique no ponto inicial também registra a nota, mesmo sem mudar o valor.
    slider.addEventListener("click", () => {
      if (state.myScore !== null) return;
      displayMyScore(slider.valueAsNumber);
      submitMyVote();
    });

    $("reaction-chips").addEventListener("click", (e) => {
      const btn = e.target.closest(".chip-btn");
      if (!btn) return;
      const emoji = btn.dataset.react;
      const inp = $("input-my-reaction");
      inp.value = inp.value.trim() === emoji ? "" : emoji;
      highlightReaction();
      submitMyVote();
    });
    $("input-my-reaction").addEventListener("input", () => {
      highlightReaction();
      submitMyVote(250);
    });

    // Lobby & Header
    $("btn-create-room").addEventListener("click", createRoom);
    $("form-join-room").addEventListener("submit", (e) => {
      e.preventDefault();
      joinRoomByCode($("input-room-code").value);
    });
    $("input-room-code").addEventListener("input", (e) => {
      e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "");
    });
    $("brand-home").addEventListener("click", (e) => {
      e.preventDefault();
      if (state.roomCode && confirm("Deseja sair da sala atual?")) leaveRoom(true);
    });

    const copyCodeFn = () => state.roomCode && copyText(state.roomCode, `Código ${state.roomCode} copiado!`);
    const copyLinkFn = () =>
      state.roomCode && copyText(`${window.location.origin}/?sala=${state.roomCode}`, "Link de convite copiado!");

    $("btn-copy-code").addEventListener("click", copyCodeFn);
    $("btn-copy-link").addEventListener("click", copyLinkFn);
    $("btn-stage-copy-code").addEventListener("click", copyCodeFn);
    $("btn-stage-copy-link").addEventListener("click", copyLinkFn);

    const confirmLeave = () => confirm("Sair desta sala?") && leaveRoom(true);
    $("btn-leave-room").addEventListener("click", confirmLeave);
    $("btn-play-home").addEventListener("click", confirmLeave);
    $("btn-res-leave").addEventListener("click", confirmLeave);

    // Setup
    $("form-search-album").addEventListener("submit", (e) => {
      e.preventDefault();
      const q = $("input-album-query").value.trim();
      if (q) searchAlbumsQuery(q);
    });
    document.querySelector(".catalog-sources").addEventListener("click", e => {
      const btn = e.target.closest("button[data-provider]");
      if (!btn || btn.dataset.provider === provider) return;
      provider = btn.dataset.provider;
      document.querySelectorAll(".catalog-sources button").forEach(b =>
        b.setAttribute("aria-pressed", String(b === btn)));
      const input = $("input-album-query");
      input.placeholder = provider === "all" ? "Álbum, artista ou link" : "Buscar em " + sources[provider];
      if (input.value.trim()) searchAlbumsQuery(input.value.trim());
      else input.focus();
    });
    $("search-results").addEventListener("click", (e) => {
      const tile = e.target.closest(".album-tile");
      if (tile) catalogRequest("album/" + encodeURIComponent(tile.dataset.source) + "/" + encodeURIComponent(tile.dataset.id));
    });
    $("btn-enrich-spotify").addEventListener("click", enrichWithSpotify);
    $("btn-change-album").addEventListener("click", () => {
      sendWS({ type: "preview_album", album: null });
      $("input-album-query").focus();
    });
    $("chk-include-cover").addEventListener("change", (e) => {
      sendWS({ type: "toggle_cover_vote", include_cover_vote: e.target.checked });
    });
    $("btn-start-session").addEventListener("click", () => {
      sendWS({
        type: "start_session",
        album: state.room?.preview_album,
        include_cover_vote: $("chk-include-cover").checked,
      });
    });
    $("setup-members").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-kick]");
      if (btn && confirm("Remover este participante da sala?")) {
        sendWS({ type: "kick_participant", target_id: btn.dataset.kick });
      }
    });
    $("btn-claim-host-setup").addEventListener("click", () => sendWS({ type: "claim_host" }));
    $("btn-claim-host-play").addEventListener("click", () => sendWS({ type: "claim_host" }));

    // Play
    const jumpHandler = (e) => {
      if (!isHost()) return;
      const el = e.target.closest("[data-jump]");
      if (el) sendWS({ type: "set_track", index: Number(el.dataset.jump) });
    };
    $("play-segs").addEventListener("click", jumpHandler);
    $("play-tracklist").addEventListener("click", jumpHandler);

    $("btn-prev-track").addEventListener("click", () => {
      if (state.room) sendWS({ type: "set_track", index: Math.max(0, state.room.current_index - 1) });
    });
    $("btn-next-track").addEventListener("click", () => {
      if (!state.room) return;
      const next = state.room.current_index + 1;
      if (next >= state.room.items.length) sendWS({ type: "finish_session" });
      else sendWS({ type: "set_track", index: next });
    });
    $("btn-finish-session").addEventListener("click", () => {
      if (confirm("Encerrar a votação e ver o resultado?")) sendWS({ type: "finish_session" });
    });

    $("btn-mode-toggle").addEventListener("click", () => {
      state.playerMode = state.playerMode === "spotify" ? "preview" : "spotify";
      if (state.room) renderPlayerIfNeeded(state.room, state.room.items[state.room.current_index]);
    });

    // Audio Preview
    const audio = $("audio-el");
    const seek = $("audio-seek");
    const toggleBtn = $("btn-audio-toggle");
    toggleBtn.addEventListener("click", () => {
      if (!audio.src) return;
      if (audio.paused) audio.play().catch(() => showToast("Clique novamente para liberar o áudio."));
      else audio.pause();
    });
    audio.addEventListener("play", () => {
      if (state.playback) Object.assign(state.playback, { started: true, playing: true, ended: false });
      toggleBtn.textContent = "❚❚";
      $("aa-screen").classList.add("spin");
    });
    audio.addEventListener("pause", () => {
      if (state.playback && state.playerMode === "preview") state.playback.playing = false;
      toggleBtn.textContent = "▶";
      $("aa-screen").classList.remove("spin");
    });
    audio.addEventListener("ended", () => {
      if (state.playerMode === "preview") trackEnded(state.playback);
      toggleBtn.textContent = "▶";
      seek.value = "0";
      $("aa-screen").classList.remove("spin");
    });
    audio.addEventListener("timeupdate", () => {
      if (!audio.duration) return;
      const pct = (audio.currentTime / audio.duration) * 100;
      seek.value = String(Math.round(pct));
      $("audio-cur").textContent = formatDuration(audio.currentTime * 1000);
      $("audio-dur").textContent = formatDuration(audio.duration * 1000);
      updateLyricsByTime(audio.currentTime * 1000);
    });
    seek.addEventListener("input", () => {
      if (audio.duration) audio.currentTime = (Number(seek.value) / 100) * audio.duration;
    });

    // Modals
    $("btn-zoom-cover").addEventListener("click", () => {
      const album = state.room?.album;
      if (!album?.cover) return;
      setCover("dlg-cover-img", album.cover);
      $("dlg-cover-caption").textContent = `${album.title} — ${album.artist}`;
      $("dlg-cover").showModal();
      syncEditorialArt();
    });
    $("btn-close-cover").addEventListener("click", () => $("dlg-cover").close());
    $("dlg-cover").addEventListener("click", (e) => {
      if (e.target === $("dlg-cover")) $("dlg-cover").close();
    });

    $("btn-spotify-help").addEventListener("click", () => $("dlg-spotify-help").showModal());
    $("btn-close-spotify-help").addEventListener("click", () => $("dlg-spotify-help").close());
    $("btn-ok-spotify-help").addEventListener("click", () => $("dlg-spotify-help").close());
    $("dlg-spotify-help").addEventListener("click", (e) => {
      if (e.target === $("dlg-spotify-help")) $("dlg-spotify-help").close();
    });

    // Controles da Letra + Tradução
    $("btn-toggle-translate").addEventListener("click", () => {
      state.translatePt = !state.translatePt;
      if (state.translatePt && state.lyricsData?.translation_incomplete) {
        const room = state.room;
        const track = room.items[room.current_index];
        const previous = state.lyricsData;
        fetchLyricsCached(room.album, track).then(data => {
          if (previous !== state.lyricsData || !data?.lines?.length) return;
          state.lyricsData = data;
          renderCurrentLyricsLine();
        }).catch(() => showToast("Não foi possível atualizar a tradução."));
      }
      renderCurrentLyricsLine();
    });
    $("btn-ly-prev").addEventListener("click", () => stepLyrics(-1));
    $("btn-ly-next").addEventListener("click", () => stepLyrics(1));
    $("btn-open-full-lyrics").addEventListener("click", openFullLyricsModal);
    $("btn-close-lyrics").addEventListener("click", () => $("dlg-lyrics").close());
    $("dlg-lyrics").addEventListener("click", (e) => {
      if (e.target === $("dlg-lyrics")) $("dlg-lyrics").close();
    });
    $("dlg-lyrics-list").addEventListener("click", (e) => {
      const li = e.target.closest("[data-ly-idx]");
      if (!li) return;
      state.lyricsLineIndex = Number(li.dataset.lyIdx);
      renderCurrentLyricsLine();
    });

    // Results
    $("btn-sort-rank").addEventListener("click", () => {
      state.resultsSort = "rank";
      if (state.room?.summary) renderResultsTrackList(state.room.summary);
    });
    $("btn-sort-order").addEventListener("click", () => {
      state.resultsSort = "order";
      if (state.room?.summary) renderResultsTrackList(state.room.summary);
    });
    $("btn-copy-summary").addEventListener("click", () => {
      const txt = buildShareableText();
      if (txt) copyText(txt, "Resumo copiado! Cole no WhatsApp ou Discord.");
    });
    $("btn-back-to-tracks").addEventListener("click", () => sendWS({ type: "back_to_playing" }));
    $("btn-new-album").addEventListener("click", () => sendWS({ type: "reset_to_setup" }));
    $("btn-clear-local-history").addEventListener("click", () => {
      if (confirm("Limpar o histórico salvo neste navegador?")) {
        saveJSON(LOCAL_HISTORY_KEY, []);
        renderLocalHistory();
      }
    });

    // URL ?sala=XXXX ou reconexão da aba
    renderLocalHistory();
    const params = new URLSearchParams(window.location.search);
    const urlCode = (params.get("sala") || "").trim().toUpperCase();
    const prevRoom = sessionStorage.getItem(ACTIVE_ROOM_KEY);

    if (prevRoom && (!urlCode || urlCode === prevRoom) && state.name) {
      connectToRoom(prevRoom);
    } else if (urlCode) {
      $("input-room-code").value = urlCode;
      showToast(`Código ${urlCode} preenchido! Digite seu apelido e entre.`);
      if (!state.name) $("input-nickname").focus();
      else $("form-join-room").querySelector("button")?.focus();
    }
  }

  initUI();
})();
