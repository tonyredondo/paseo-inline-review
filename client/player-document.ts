// This document is constant. File names, bytes and error messages never become
// executable HTML. Only this frame (never an HTML file preview) has a data bridge.
export const playerDocument = String.raw`
<style>
html,body{height:100%;margin:0;overflow:hidden;background:transparent;color-scheme:light dark}
body{display:flex;align-items:center;justify-content:center}
video{display:block;min-width:0;min-height:0;width:100%;height:100%;object-fit:contain;background:#000}
audio{display:block;width:min(100%,520px)}
</style>
<body>
<script>
(() => {
  const send = op => window.parent.postMessage(op, "*");
  const Source = window.MediaSource || window.ManagedMediaSource;
  let player, url, type, parts = [], append = null;
  // Paseo keeps switched workspaces mounted. A hidden iframe still reports
  // document.visibilityState === "visible" while its browser tab is active.
  // Only react to a transition: a new frame can report zero area before layout.
  let visible = false;
  const visibility = window.IntersectionObserver && new window.IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.target !== player) continue;
      if (visible && !entry.isIntersecting) player.pause();
      visible = entry.isIntersecting;
    }
  });
  function release() {
    visibility?.disconnect();
    visible = false;
    if (player) {
      player.pause();
      player.remove();
      player = null;
    }
    if (url) URL.revokeObjectURL(url);
    url = append = null;
  }
  // Only ask for another part after the decoder accepted the previous one.
  // Seeking can change the next segment while a read is in flight.
  function stream(media, plan, fail) {
    const source = new Source();
    let buffer, waiting = false, next = 0, seek = null, partial = false;
    const ahead = () => {
      const time = media.currentTime, ranges = media.buffered;
      for (let i=0; i<ranges.length; i++) {
        if (time >= ranges.start(i)-0.05 && time < ranges.end(i)) return ranges.end(i)-time;
      }
      return 0;
    };
    const target = time => {
      let index = 1;
      while (index < plan.starts.length && plan.starts[index] <= time) index++;
      return index;
    };
    function pump() {
      if (media !== player || !buffer || buffer.updating || waiting) return;
      try {
        if (seek !== null && next > 0) {
          if (seek !== next && partial) { buffer.abort(); partial = false; }
          next = seek;
          seek = null;
        }
        if (!partial && next > 0) {
          const ranges = buffer.buffered, cut = media.currentTime - 20;
          if (cut > 0 && ranges.length && ranges.start(0) < cut - 5) return buffer.remove(0, cut);
          if (next > plan.starts.length) {
            if (source.readyState === "open") source.endOfStream();
            return;
          }
          // A first frame can start after zero (B-frame reordering). In
          // that gap buffered ranges do not yet contain currentTime.
          const planned = plan.starts[next - 1] - media.currentTime;
          if (next > 1 && Math.max(ahead(), planned) >= (media.paused ? 0.5 : 8)) return;
        }
        waiting = true;
        send({op:"segment",index:next});
      } catch { fail(); }
    }
    append = (data, bytes) => {
      if (!waiting || data.index !== next || player !== media) return;
      waiting = false;
      partial = !data.end;
      if (data.end) next++;
      try {
        if (bytes.length) buffer.appendBuffer(bytes);
        else pump();
      } catch { fail(); }
    };
    source.addEventListener("sourceopen", () => {
      if (player !== media) return;
      try {
        buffer = source.addSourceBuffer(plan.codec);
        buffer.addEventListener("error", fail);
        buffer.addEventListener("updateend", pump);
        source.duration = plan.duration;
        pump();
      } catch { fail(); }
    }, {once:true});
    media.addEventListener("seeking", () => {
      // A seek into an already buffered island must advance the cursor too.
      // Otherwise prefetch would fill the entire gap from the previous seek.
      const available = ahead();
      const time = media.currentTime + (available ? available + 0.05 : 0);
      const wanted = time >= plan.duration && available ? plan.starts.length + 1 : target(time);
      seek = wanted === next ? null : wanted;
      pump();
    });
    for (const event of ["play","timeupdate","waiting","progress"]) media.addEventListener(event, pump);
    source.addEventListener("startstreaming", pump);
    media.disableRemotePlayback = true;
    url = URL.createObjectURL(source);
    media.src = url;
  }
  function load(config) {
    type = config.type;
    const media = player = document.createElement(type.startsWith("audio/") ? "audio" : "video");
    function fail() {
      if (media !== player) return;
      release();
      send(config.stream ? "fallback" : "unsupported");
    }
    player.controls = true;
    player.playsInline = true;
    player.preload = "metadata";
    player.setAttribute("controlsList", "nodownload");
    player.addEventListener("error", fail);
    player.addEventListener("loadedmetadata", () => { if (media === player) send("loaded"); }, {once:true});
    document.body.append(player);
    visibility?.observe(player);
    if (config.stream) {
      if (!Source || !Source.isTypeSupported(config.stream.codec)) return fail();
      try { return stream(player, config.stream, fail); } catch { return fail(); }
    }
    if (type === "video/quicktime" && !player.canPlayType(type)) type = "video/mp4";
    if (!player.canPlayType(type)) return fail();
    send("next");
  }
  window.addEventListener("message", event => {
    if (event.source !== window.parent) return;
    const data = event.data;
    if (!data || !data.op) return;
    if (data.op === "open" && !player) return load(data);
    if (!player || !(data.op === "part" && append || data.op === "bytes" && !url)) return;
    const binary = atob(data.bytes);
    const bytes = new Uint8Array(binary.length);
    for (let i=0; i<binary.length; i++) bytes[i] = binary.charCodeAt(i);
    if (data.op === "part") return append(data, bytes);
    parts.push(bytes);
    if (!data.end) return send("next");
    url = URL.createObjectURL(new Blob(parts, {type}));
    parts = [];
    player.src = url;
  });
  document.addEventListener("visibilitychange", () => { if (document.hidden && player) player.pause(); });
  window.addEventListener("pagehide", release);
  send({op:"ready",streaming:!!Source});
})();
</script>
</body>`;
