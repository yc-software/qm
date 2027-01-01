const api = window.permissions;
const message = document.getElementById("message");
const enable = document.getElementById("enable");
const proceed = document.getElementById("continue");
const guide = document.getElementById("guide");
const names = {
  accessibility: "Accessibility",
  screen_recording: "Screen & System Audio Recording",
  input_monitoring: "Input Monitoring",
};
let selected;
let state = {};
let checking = false;
let requesting = false;
function render() {
  const missing = Object.keys(names).filter((permission) => !state[permission]);
  const active = missing.includes(selected) ? selected : missing[0];
  for (const step of document.querySelectorAll(".step")) {
    const permission = step.dataset.permission;
    step.classList.toggle("done", state[permission] === true);
    step.classList.toggle("active", permission === active);
    step.querySelector("[data-settings]").classList.toggle("primary", permission === active);
    if (permission === active) step.append(guide);
  }
  guide.hidden = !active;
  if (active) {
    const destination = document.getElementById("destination");
    destination.textContent = `Turn on ${state.name ?? "QM"} in the ${names[active]} list.`;
  }
}
async function refresh() {
  if (checking || requesting) return;
  checking = true;
  try {
    state = await api.status();
    document.querySelectorAll("[data-name]").forEach((node) => {
      node.textContent = state.name;
    });
    if (state.icon) document.querySelectorAll("[data-icon]").forEach((node) => (node.src = state.icon));
    document.getElementById("location").hidden = !state.misplaced;
    for (const permission of Object.keys(names)) {
      const label = document.getElementById(`${permission}-status`);
      label.textContent = state[permission] ? "Allowed" : "Needs access";
      label.classList.toggle("ready", state[permission]);
      label.classList.toggle("pending", !state[permission]);
    }
    const granted = Object.keys(names).filter((permission) => state[permission]).length;
    const total = Object.keys(names).length;
    const ready = granted === total;
    enable.hidden = ready;
    proceed.hidden = !ready;
    document.querySelector(".help").hidden = ready;
    document.getElementById("check").hidden = ready;
    message.textContent = ready ? "All set." : `${granted} of ${total} allowed · checking automatically`;
    render();
  } catch (error) {
    message.textContent = error.message;
  } finally {
    checking = false;
  }
}
async function action(callback) {
  try {
    await callback();
  } catch (error) {
    message.textContent = error.message;
  }
}
document.querySelectorAll("[data-settings]").forEach((button) => {
  button.addEventListener("click", () =>
    action(async () => {
      selected = button.dataset.settings;
      render();
      await api.settings(selected);
    }),
  );
});
document.getElementById("finder").addEventListener("click", () => action(() => api.finder()));
document.getElementById("move").addEventListener("click", () =>
  action(async () => {
    if (!(await api.move()))
      message.textContent = "Couldn't move the app. Drag it into Applications in Finder, then reopen it.";
  }),
);
document.getElementById("drag").addEventListener("dragstart", (event) => {
  event.preventDefault();
  api.drag();
});
document.getElementById("later").addEventListener("click", () => action(() => api.close(false)));
proceed.addEventListener("click", () =>
  action(async () => {
    if (!(await api.close(true))) {
      message.textContent = "Access changed. Allow all three to continue.";
      await refresh();
    }
  }),
);
enable.addEventListener("click", async () => {
  requesting = true;
  enable.disabled = true;
  await action(() => api.prompt());
  requesting = false;
  enable.disabled = false;
  await refresh();
});
document.getElementById("check").addEventListener("click", refresh);
window.addEventListener("focus", refresh);
const timer = setInterval(refresh, 2000);
window.addEventListener("pagehide", () => clearInterval(timer));
void refresh();
