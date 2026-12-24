// Na prévia e no desenvolvimento local, o FastAPI serve o site, a API e o WebSocket.
const useSameOrigin = location.hostname.endsWith("--preview.chatgpt.site")
  || ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);

window.BACKEND_URL = useSameOrigin ? "" : "https://avaliar-album-amigos.onrender.com";
