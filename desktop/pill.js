{
  const { pillHost: host } = window;
  const pill = document.getElementById("pill");
  const time = document.getElementById("time");
  const line = document.getElementById("line");
  const stop = document.getElementById("stop");
  const prompt = document.getElementById("prompt");
  const title = document.getElementById("title");
  const detail = document.getElementById("detail");
  const bars = Array.from({ length: 14 }, () => document.createElement("i"));
  document.getElementById("wave").append(...bars);
  const levels = { me: 0, others: 0 };
  const heights = bars.map(() => 3);
  let state;

  const startsIn = (start) => {
    const minutes = Math.round((start - Date.now()) / 60_000);
    if (minutes > 0) return `Starts in ${minutes} min`;
    return minutes === 0 ? "Starting now" : `Started ${-minutes} min ago`;
  };

  const tick = () => {
    if (state?.prompt) {
      detail.textContent = state.prompt.detail ?? startsIn(state.prompt.start);
      return;
    }
    if (!state) return;
    const seconds = Math.max(0, Math.floor(((state.endedAt ?? Date.now()) - state.startedAt) / 1000));
    time.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  };
  setInterval(tick, 1000);
  setInterval(() => {
    const level = state?.stopping ? 0 : Math.max(levels.me, levels.others);
    heights.shift();
    heights.push(3 + 15 * Math.min(1, Math.sqrt(level * 10)));
    bars.forEach((bar, index) => (bar.style.height = `${heights[index]}px`));
  }, 100);

  host.onLevel((speaker, level) => (levels[speaker] = level));
  host.onState((next) => {
    state = next;
    prompt.hidden = !state.prompt;
    pill.hidden = Boolean(state.prompt);
    if (state.prompt) {
      title.textContent = state.prompt.title;
      return tick();
    }
    pill.classList.toggle("stopping", state.stopping);
    const skip = state.stopping && state.draining;
    const action = skip ? "Finish without remaining audio…" : "Stop recording";
    stop.hidden = state.stopping && !skip;
    stop.classList.toggle("skip", skip);
    stop.textContent = skip ? action : "";
    stop.title = action;
    stop.setAttribute("aria-label", action);
    const problem = state.stopping ? state.retry : state.problem;
    line.classList.toggle("problem", Boolean(problem));
    line.title = problem || "";
    if (!state.stopping) line.textContent = problem || state.line || "Listening…";
    else if (problem) line.textContent = "Retrying…";
    else line.textContent = skip ? "Transcribing remaining audio…" : "Saving…";
    tick();
  });
  pill.addEventListener("click", () => host.open());
  document.getElementById("take").addEventListener("click", () => host.take());
  document.getElementById("dismiss").addEventListener("click", () => host.dismiss());
  stop.addEventListener("click", (event) => {
    event.stopPropagation();
    host.stop();
  });
}
