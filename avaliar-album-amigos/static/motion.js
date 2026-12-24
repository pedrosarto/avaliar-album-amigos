// Uma só capa editorial por vez. A imagem local continua visível até o vídeo começar.
const editorialArt = (() => {
  const motion = matchMedia("(prefers-reduced-motion: no-preference)");
  let active, hlsLibrary;

  function loadHls() {
    if (!hlsLibrary) {
      hlsLibrary = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "https://cdn.jsdelivr.net/npm/hls.js@1.6.13/dist/hls.light.min.js";
        script.crossOrigin = "anonymous";
        script.integrity = "sha384-6zVopFZ6MnadnshQ07Vs8phFH+j+4/Ug+8qEZUIrwOiEv3+rW6ndNweevq1hUH9";
        script.onload = () => resolve(window.Hls);
        script.onerror = reject;
        document.head.append(script);
      });
    }
    return hlsLibrary;
  }

  function release(job) {
    job.controller.abort();
    job.hls?.destroy();
    job.frame.classList.remove("is-editorial");
    if (job.video) {
      job.video.remove();
      job.video.removeAttribute("src");
      job.video.load();
    }
  }

  async function mount(job, api) {
    const { frame, key, controller } = job;
    const signal = controller.signal;
    const fail = () => { if (!signal.aborted) release(job); };
    try {
      const response = await fetch(api + "/api/music/artwork/" + key, { signal });
      if (!response.ok) return;
      const { motion: art } = await response.json();
      if (!art || signal.aborted) return;
      const video = job.video = document.createElement("video");
      video.muted = video.defaultMuted = video.loop = video.playsInline = true;
      video.setAttribute("aria-hidden", "true");
      video.disablePictureInPicture = true;
      video.addEventListener("error", fail, { signal });
      video.addEventListener("playing", () => frame.classList.add("is-editorial"), { signal });
      video.addEventListener("waiting", () => frame.classList.remove("is-editorial"), { signal });
      frame.append(video);
      if (!art.hls || video.canPlayType("application/vnd.apple.mpegurl")) {
        video.src = art.url;
      } else {
        const Hls = await loadHls();
        if (signal.aborted) return;
        if (!Hls.isSupported()) return fail();
        const player = job.hls = new Hls({ maxBufferLength: 16 });
        player.on(Hls.Events.ERROR, (_, data) => { if (data.fatal) fail(); });
        player.loadSource(art.url);
        player.attachMedia(video);
      }
      await video.play();
    } catch {
      fail();
    }
  }

  function sync(api, key, image) {
    const frame = image?.closest(".aa-cover");
    const enabled = motion.matches && !document.documentElement.classList.contains("art-still");
    if (enabled && frame && active?.key === key && active?.frame === frame) return;
    if (active) release(active);
    active = null;
    if (!enabled || !frame || !/^[a-z]{2}-\d{1,18}$/.test(key)) return;
    active = { frame, key, controller: new AbortController() };
    mount(active, api);
  }

  return { sync, motion };
})();
