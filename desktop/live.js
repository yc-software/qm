import { grid } from "./live-actions.mjs";
import { liveLoop } from "./live-loop.mjs";

const byId = (id) => document.getElementById(id);
const apps = byId("apps");
const windows = byId("windows");
const start = byId("start");
const hold = byId("hold");
const once = byId("once");
const text = byId("text");
const status = (value) => (byId("status").textContent = value);
let pc;
let track;
let loop;
let ended = false;
let paused = false;

function end(error) {
  if (ended) return;
  ended = true;
  track?.stop();
  pc?.close();
  if (error) void window.live.failed(`${error.message} Check the app before retrying.`);
  else window.close();
}

function preview(image, action) {
  const point = byId("point");
  point.hidden = action?.x === undefined;
  paused = false;
  once.textContent = "Run once";
  once.disabled = !action;
  if (action || !hold.hasPointerCapture(pointer)) hold.hidden = action?.type !== "scroll";
  if (image) {
    document.querySelector("img").src = image;
    byId("shot").hidden = false;
  }
  if (!action) return;
  if (!point.hidden) {
    point.style.left = `${(action.x / grid) * 100}%`;
    point.style.top = `${(action.y / grid) * 100}%`;
  }
  if (action.type === "click") status("Click the marked point");
  else if (action.type === "scroll") status(`Scroll ${action.direction} at the marked point`);
  else if (action.type === "press_key") status(`Press ${action.key}`);
  else status(`Type “${action.text}”`);
}

let lastCapture;
async function step(action) {
  const png = await window.live.step(action);
  if (lastCapture?.png === png && lastCapture.held === hold.hasPointerCapture(pointer)) return lastCapture.image;
  const image = encode(png, pc.sctp.maxMessageSize);
  lastCapture = { png, image, held: hold.hasPointerCapture(pointer) };
  return image;
}

let lastSize;
async function encode(png, budget) {
  const source = new Image();
  source.src = `data:image/png;base64,${png}`;
  await source.decode();
  const canvas = document.createElement("canvas");
  const sameSize =
    hold.hasPointerCapture(pointer) && lastSize?.width === source.width && lastSize.height === source.height;
  let width = sameSize ? lastSize.encoded : source.width;
  while (width > 0) {
    canvas.width = width;
    canvas.height = Math.max(1, Math.round((width * source.height) / source.width));
    canvas.getContext("2d").drawImage(source, 0, 0, width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82));
    if (!blob) throw new Error("Window image could not be encoded.");
    if (4 * Math.ceil(blob.size / 3) + 256 <= budget) {
      lastSize = { width: source.width, height: source.height, encoded: width };
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
    }
    width = Math.floor(width * 0.75);
  }
  throw new Error("Window image exceeds the connection's message size.");
}

async function connect() {
  const mic = byId("mic").checked;
  const index = windows.selectedIndex;
  byId("setup").hidden = true;
  byId("control").hidden = false;
  byId("target").textContent = `${apps.selectedOptions[0].text.split(" · ")[0]} · ${windows.selectedOptions[0].text}`;
  text.disabled = true;
  byId("ask").querySelector("button").disabled = true;
  status("Connecting…");
  pc = new RTCPeerConnection();
  const audio = pc.addTransceiver("audio", { direction: mic ? "sendrecv" : "recvonly" });
  const channel = pc.createDataChannel("oai-events");
  loop = liveLoop({
    send: (message) => channel.send(JSON.stringify(message)),
    step,
    preview,
    status,
    interrupt: window.live.interrupt,
    async ready() {
      if (mic) {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        track = stream.getAudioTracks()[0];
        if (ended) return track.stop();
        track.enabled = document.hasFocus();
        track.onended = () => end(new Error("Microphone disconnected."));
        await audio.sender.replaceTrack(track);
        byId("target").toggleAttribute("data-mic", track.enabled);
      }
      text.disabled = false;
      byId("ask").querySelector("button").disabled = false;
      text.focus();
      status(mic ? "Speak or type a request." : "Type a request to share the first snapshot.");
    },
  });
  channel.onmessage = async ({ data }) => {
    if (ended) return;
    try {
      await loop.event(JSON.parse(data));
    } catch (error) {
      end(error);
    }
  };
  channel.onerror = (event) => end(event.error ?? new Error("Realtime data channel failed."));
  channel.onclose = () => end(new Error("Realtime connection closed."));
  pc.onconnectionstatechange = () => {
    if (["failed", "disconnected", "closed"].includes(pc.connectionState)) end(new Error("Realtime disconnected."));
  };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  const sdp = await window.live.connect(index, offer.sdp);
  await pc.setRemoteDescription({ type: "answer", sdp });
}

let pointer = -1;
hold.onpointerdown = (event) => {
  if (event.button !== 0 || !event.isPrimary) return;
  pointer = event.pointerId;
  hold.setPointerCapture(pointer);
  void loop.run(true).catch(end);
};
hold.onpointerup =
  hold.onpointercancel =
  hold.onlostpointercapture =
    () => {
      loop.pause();
      if (once.disabled) hold.hidden = true;
    };
function stop() {
  if (!loop || ended) return;
  void loop.cancel().catch(end);
  status("Stopped. Make a new request to continue.");
}
function microphone(on) {
  if (!track) return;
  track.enabled = on;
  byId("target").toggleAttribute("data-mic", on);
}
window.onfocus = () => microphone(true);
window.onblur = () => {
  microphone(false);
  if (!loop || ended || paused || text.disabled) return;
  const resume = loop.canResume();
  void loop.cancel().catch(end);
  if (!resume) return;
  paused = true;
  status("Paused. Resume to check the window again.");
  once.textContent = "Resume";
  once.disabled = false;
};
once.onclick = () => void (paused ? loop.ask() : loop.run()).catch(end);
byId("stop").onclick = stop;
byId("end").onclick = () => end();
window.onkeydown = (event) => {
  if (event.key === "Escape") end();
  if (event.repeat && (event.key === "Enter" || event.key === " ") && event.target !== text) event.preventDefault();
};
byId("ask").onsubmit = (event) => {
  event.preventDefault();
  if (!text.value.trim() || text.disabled) return;
  void loop.ask(text.value.trim()).catch(end);
  text.value = "";
};
byId("setup").onsubmit = (event) => {
  event.preventDefault();
  if (!start.disabled) void connect().catch(end);
};
apps.onchange = async () => {
  windows.disabled = start.disabled = true;
  windows.replaceChildren();
  if (!apps.value) return;
  apps.disabled = true;
  try {
    const titles = await window.live.windows(Number(apps.value));
    for (const title of titles) windows.add(new Option(title));
    windows.disabled = start.disabled = !titles.length;
    if (!titles.length) windows.add(new Option("No visible windows"));
  } catch (error) {
    end(error);
  } finally {
    apps.disabled = false;
  }
};
window.live
  .apps()
  .then((names) => names.forEach((name, index) => apps.add(new Option(name, String(index)))))
  .catch(end);
