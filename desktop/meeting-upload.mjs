import { setTimeout as sleep } from "node:timers/promises";
import { getSystemErrorMap } from "node:util";
import meetingClipErrors from "./meeting-clip-errors.json" with { type: "json" };

export const trackNames = { me: "Microphone", others: "Computer audio" };
export const geminiUnavailable =
  "Gemini transcription is unavailable. Choose another transcription option in the File menu.";
export const transient = new Set([408, 429, 500, 503, 504]);
const { invalidAudio, ...diagnosticCodes } = meetingClipErrors;
const recordingFailures = new Map([
  [meetingClipErrors.meetingsDisabled, "Meeting recording is disabled for this account."],
  [meetingClipErrors.notFound, "Meeting not found. Start a new recording."],
  [meetingClipErrors.transcriptionUnavailable, geminiUnavailable],
  [meetingClipErrors.transcriptionRefused, "Gemini refused transcription. Choose another option in the File menu."],
]);
const unusableSegment = new Set([
  meetingClipErrors.badRequest,
  invalidAudio,
  meetingClipErrors.unsupportedAudio,
  meetingClipErrors.audioTooLarge,
  meetingClipErrors.payloadTooLarge,
  meetingClipErrors.segmentRejected,
]);
const clipResponseCodes = new Set(Object.values(diagnosticCodes));
const clipTransportCodes = new Set([
  ...Array.from(getSystemErrorMap().values(), ([name]) => name),
  "ENOTFOUND",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_HAS_EXPIRED",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "ERR_STREAM_PREMATURE_CLOSE",
]);

function clipProblem(stage, error) {
  let type = "Error";
  if (error instanceof SyntaxError) type = "SyntaxError";
  else if (error instanceof TypeError) type = "TypeError";
  const code = [error?.code, error?.cause?.code].find((value) => clipTransportCodes.has(value));
  return `${stage} (${code ? `${type}, ${code}` : type})`;
}

export async function call(current, render, pathname, run, clip) {
  const audioSignal = clip?.signal;
  const signal = audioSignal ?? current.quitting.signal;
  const track = clip?.speaker ?? pathname;
  for (let delay = 1000; ; delay = Math.min(delay * 2, 60_000)) {
    audioSignal?.throwIfAborted();
    let wait = delay;
    let response;
    let problem;
    try {
      response = await run();
    } catch (error) {
      if (audioSignal?.aborted && error === audioSignal.reason) throw error;
      problem = clip ? `${clip.label}: ${clipProblem("request failed", error)}` : error.message;
    }
    const rejected = response && !response.ok && !transient.has(response.status);
    if ((response?.ok || rejected) && current.retries.delete(track)) render();
    if (response?.ok) return response;
    if (response) {
      const status = `${clip?.label ?? pathname}: HTTP ${response.status}`;
      let bodyProblem;
      const text = await response.text().catch((error) => {
        if (!clip) return `unreadable body: ${error.message}`;
        bodyProblem = clipProblem("error response could not be read", error);
        return "";
      });
      let code;
      let message;
      try {
        ({ error: code, message } = JSON.parse(text));
      } catch {
        code = undefined;
      }
      problem = clip
        ? [status, clipResponseCodes.has(code) && `(${code})`, bodyProblem].filter(Boolean).join(" ")
        : `${pathname} answered HTTP ${response.status}: ${message ?? text}`;
      if (rejected)
        throw Object.assign(new Error(problem), {
          confirmedFailure: true,
          notice: clip
            ? (recordingFailures.get(code) ??
              (response.status === 401 ? "Sign in to QM to record meetings." : undefined))
            : undefined,
          segmentOnly: unusableSegment.has(code) || (clip && response.status === 422),
        });
      if (audioSignal && response.status === 429) {
        const seconds = Number(response.headers.get("retry-after"));
        if (Number.isFinite(seconds) && seconds > 0) wait = Math.max(delay, seconds * 1000);
      }
    }
    if (!audioSignal?.aborted) {
      if (current.retries.get(track) !== problem) console.error("QM meeting upload retrying", problem);
      current.retries.set(track, problem);
      render();
    }
    await sleep(wait, undefined, { signal }).catch(() => {
      throw Object.assign(new Error(problem), { retryCancelled: Boolean(response) });
    });
  }
}

export async function uploadSegment(current, render, request, speaker, at, body) {
  const audioSignal = current.geminiAudio?.signal;
  const clip = audioSignal && { signal: audioSignal, speaker, label: `${trackNames[speaker]} clip at ${at}` };
  try {
    const local = current.provider === "local";
    const pathname = `/api/meetings/${current.id}/speech${audioSignal ? "/gemini" : ""}`;
    const query = new URLSearchParams({ speaker, at: String(at) });
    const response = await call(
      current,
      render,
      pathname,
      () => request(`${pathname}?${query}`, "POST", audioSignal, local ? "application/json" : "audio/webm", body),
      clip,
    );
    return await response.json().catch((error) => {
      if (!clip) throw error;
      const confirmedFailure = error instanceof SyntaxError;
      const stage = confirmedFailure ? "invalid JSON" : "response could not be read";
      throw Object.assign(new Error(`${clip.label}: HTTP ${response.status} ${clipProblem(stage, error)}`), {
        confirmedFailure,
      });
    });
  } catch (error) {
    if (audioSignal?.aborted && !error.confirmedFailure) {
      if (error.retryCancelled) {
        current.cancelledRetries++;
        return console.error("QM meeting retry cancelled after failed upload", error.message);
      }
      current.unconfirmed++;
      if (error !== audioSignal.reason)
        console.error("QM meeting upload unconfirmed after cancellation", error.message);
      return;
    }
    if (clip) error.notice ??= "Gemini transcription failed.";
    throw error;
  } finally {
    if (clip && current.retries.delete(speaker)) render();
  }
}
