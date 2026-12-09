import "./composer-voice.css";
import { html, nothing, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import { styleMap } from "lit/directives/style-map.js";
import { AudioLines, Check, Mic, MicOff, X } from "lucide";
import { icon } from "./icons";
import { can } from "./shell-state";
import { tip } from "./tooltip";
import { brandName, fieldSelect, sheenLabel } from "./ui";
import { voiceCallSupported, type VoiceCall } from "./voice/call";
import { createDictation, dictationSupported, type Dictation } from "./voice/dictation";

const BAR = 3;
const STEP = 5;
const SAMPLE_MS = 60;
const MARK_WEIGHTS = [0.55, 0.8, 1, 0.8, 0.55];

type Paint = (context: CanvasRenderingContext2D, width: number, height: number, now: number) => void;

function animated(paint: Paint): (canvas: Element | undefined) => void {
  let frame = 0;
  return (canvas) => {
    cancelAnimationFrame(frame);
    if (!(canvas instanceof HTMLCanvasElement)) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    const draw = (now: number) => {
      const ratio = window.devicePixelRatio || 1;
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (canvas.width !== Math.round(width * ratio)) canvas.width = Math.round(width * ratio);
      if (canvas.height !== Math.round(height * ratio)) canvas.height = Math.round(height * ratio);
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);
      context.fillStyle = getComputedStyle(canvas).color;
      paint(context, width, height, now);
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
  };
}

function pill(context: CanvasRenderingContext2D, x: number, middle: number, width: number, height: number): void {
  context.beginPath();
  context.roundRect(x, middle - height / 2, width, height, width / 2);
  context.fill();
}

function clamped(level: number): number {
  return Math.min(1, Math.max(0, level));
}

function wave(level: () => number): Paint {
  const heard: number[] = [];
  let smooth = 0;
  let sampled = 0;
  return (context, width, height, now) => {
    const target = clamped(level());
    smooth += (target - smooth) * (target > smooth ? 0.5 : 0.12);
    sampled ||= now;
    while (now - sampled >= SAMPLE_MS) {
      heard.push(smooth);
      sampled += SAMPLE_MS;
    }
    const slots = Math.ceil(width / STEP) + 1;
    if (heard.length > slots) heard.splice(0, heard.length - slots);
    const newest = now - sampled;
    for (let slot = 0; slot < slots; slot++) {
      const age = newest + slot * SAMPLE_MS;
      const x = width - BAR - (age / SAMPLE_MS) * STEP;
      if (x < -BAR) break;
      const value = (heard[heard.length - 1 - slot] ?? 0) * Math.min(1, age / 120);
      context.globalAlpha = (0.3 + 0.7 * Math.min(1, value * 3)) * Math.min(1, Math.max(0, x / 24));
      pill(context, x, height / 2, BAR, Math.max(BAR, value * (height - 6)));
    }
    context.globalAlpha = 1;
  };
}

function mark(call: () => VoiceCall | null): Paint {
  const heights = MARK_WEIGHTS.map(() => 0);
  const bar = 5;
  const gap = 4;
  return (context, width, height, now) => {
    const active = call();
    const live = active?.phase === "live";
    const level = live ? clamped(Math.max(active.outputLevel(), active.inputLevel())) : 0;
    const left = (width - MARK_WEIGHTS.length * bar - (MARK_WEIGHTS.length - 1) * gap) / 2;
    MARK_WEIGHTS.forEach((weight, index) => {
      let rest = 0.3 + 0.25 * Math.sin(now / 170 - index * 0.8);
      if (live) rest = active.muted ? 0 : 0.1 + 0.06 * Math.sin(now / 480 + index * 1.1);
      const target = Math.min(1, rest + weight * level * (0.75 + 0.25 * Math.sin(now / 90 + index * 2.3)));
      heights[index]! += (target - heights[index]!) * (target > heights[index]! ? 0.4 : 0.14);
      pill(context, left + index * (bar + gap), height / 2, bar, Math.max(bar, heights[index]! * height));
    });
  };
}

export interface ComposerVoiceHost {
  redraw(): void;
  insert(text: string): void;
  focus(): void;
  restingHeight(): number;
  talkable(): boolean;
  call(onChange: () => void): VoiceCall;
}

export interface ComposerVoice {
  active(): boolean;
  buttons(blocked: boolean): TemplateResult | typeof nothing;
  panel(): TemplateResult | typeof nothing;
  notice(): TemplateResult | typeof nothing;
  reset(): void;
  dispose(): void;
}

export function composerVoice(host: ComposerVoiceHost): ComposerVoice {
  let dictation: Dictation | null = null;
  let call: VoiceCall | null = null;
  let height = 0;
  let waveRef = animated(wave(() => 0));
  const markRef = animated(mark(() => call));
  const focusPanel = (panel: Element | undefined) => {
    if (panel instanceof HTMLElement) requestAnimationFrame(() => panel.focus({ preventScroll: true }));
  };

  const phase = () => dictation?.state.phase ?? "idle";
  const dictating = () => phase() === "requesting" || phase() === "recording" || phase() === "transcribing";
  const calling = () => call?.phase === "connecting" || call?.phase === "live";

  async function dictate(): Promise<void> {
    if (dictating() || calling()) return;
    call = null;
    height = host.restingHeight();
    dictation ??= createDictation({ onChange: host.redraw });
    const recorder = dictation;
    waveRef = animated(wave(() => recorder.level()));
    await recorder.start();
  }

  async function finish(): Promise<void> {
    if (!dictation || phase() !== "recording") return;
    const text = await dictation.stop();
    if (text) host.insert(text);
    else host.focus();
  }

  function discard(): void {
    dictation?.cancel();
    host.redraw();
    host.focus();
  }

  async function talk(): Promise<void> {
    if (dictating() || calling()) return;
    dictation?.cancel();
    call?.dispose();
    height = host.restingHeight();
    call = host.call(host.redraw);
    await call.start();
  }

  function hangUp(): void {
    call?.finish();
    call?.dispose();
    call = null;
    host.redraw();
    host.focus();
  }

  function dictationKey(event: KeyboardEvent): void {
    if (event.key !== "Escape" && event.key !== "Enter") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") discard();
    else void finish();
  }

  function dictationPanel(): TemplateResult {
    const now = phase();
    let status = "";
    if (now === "requesting") status = "Waiting for the microphone…";
    if (now === "transcribing") status = "Transcribing…";
    return html`<div
      class="composer-toolbar composer-voice ${now}"
      style=${styleMap({ minHeight: `${height}px` })}
      role="group"
      aria-label="Dictation"
      tabindex="-1"
      ${ref(focusPanel)}
      @keydown=${dictationKey}
    >
      <button class="icon-btn subtle" type="button" aria-label="Discard recording" ${tip("Discard")} @click=${discard}>
        ${icon(X, 18)}
      </button>
      <div class="voice-track">
        <canvas class="voice-wave" aria-hidden="true" ${ref(waveRef)}></canvas>
        <span class="voice-status" role="status">${status ? sheenLabel(status, true) : nothing}</span>
      </div>
      <button
        class="send-btn"
        type="button"
        aria-label="Finish dictation"
        ${tip("Done")}
        ?disabled=${now !== "recording"}
        @click=${() => void finish()}
      >
        ${icon(Check, 16)}
      </button>
    </div>`;
  }

  function callStatus(active: VoiceCall): TemplateResult {
    if (active.phase === "connecting") return sheenLabel("Connecting…", true);
    if (active.muted) return sheenLabel("Muted", false);
    return active.working ? sheenLabel("Working on it…", true) : sheenLabel("Listening", false);
  }

  function callPanel(active: VoiceCall): TemplateResult {
    const live = active.phase === "live";
    return html`<div
      class="composer-toolbar composer-voice"
      style=${styleMap({ minHeight: `${height}px` })}
      role="group"
      aria-label=${`Talk to ${brandName()}`}
    >
      <canvas class="voice-mark" aria-hidden="true" ${ref(markRef)}></canvas>
      <div class="voice-call-text">
        <span class="voice-call-status" role="status">${callStatus(active)}</span>
        <span class="voice-call-note">Audio goes to OpenAI while connected. Tasks stay in ${brandName()}.</span>
      </div>
      ${
        active.voices.length > 1
          ? fieldSelect({
              ariaLabel: "Voice",
              compact: true,
              className: "voice-pick",
              value: active.voice ?? "",
              options: active.voices.map(
                (voice) => html`<option value=${voice.id} title=${voice.description}>${voice.name}</option>`,
              ),
              onChange: (id) => void active.chooseVoice(id),
            })
          : nothing
      }
      <button
        class="icon-btn"
        type="button"
        aria-label=${active.muted ? "Unmute" : "Mute"}
        aria-pressed=${active.muted ? "true" : "false"}
        ${tip(active.muted ? "Unmute" : "Mute")}
        ?disabled=${!live}
        @click=${() => active.setMuted(!active.muted)}
      >
        ${icon(active.muted ? MicOff : Mic, 18)}
      </button>
      <button class="stop-btn" type="button" aria-label="End voice" ${tip("End")} @click=${hangUp}>
        ${icon(X, 16)}
      </button>
    </div>`;
  }

  return {
    active: () => dictating() || calling(),
    buttons(blocked) {
      if (!can("voice")) return nothing;
      return html`${
        dictationSupported()
          ? html`<button
              class="icon-btn subtle composer-voice-btn"
              type="button"
              aria-label="Dictate"
              ${tip("Dictate")}
              ?disabled=${blocked}
              @click=${() => void dictate()}
            >
              ${icon(Mic, 18)}
            </button>`
          : nothing
      }${
        voiceCallSupported() && host.talkable()
          ? html`<button
              class="icon-btn subtle composer-voice-btn"
              type="button"
              aria-label=${`Talk to ${brandName()}`}
              ${tip(`Talk to ${brandName()}`)}
              ?disabled=${blocked}
              @click=${() => void talk()}
            >
              ${icon(AudioLines, 18)}
            </button>`
          : nothing
      }`;
    },
    panel() {
      if (call && calling()) return callPanel(call);
      return dictating() ? dictationPanel() : nothing;
    },
    notice() {
      const state = dictation?.state;
      if (state?.phase === "error") return html`<div class="composer-error" role="alert">${state.message}</div>`;
      if (!call?.message || calling()) return nothing;
      return call.phase === "failed"
        ? html`<div class="composer-error" role="alert">${call.message}</div>`
        : html`<div class="composer-note">${call.message}</div>`;
    },
    reset() {
      dictation?.cancel();
      call?.finish();
      call?.dispose();
      call = null;
    },
    dispose() {
      dictation?.dispose();
      call?.finish();
      call?.dispose();
      dictation = null;
      call = null;
    },
  };
}
