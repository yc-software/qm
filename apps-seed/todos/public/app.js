const theme = new URLSearchParams(location.search).get("theme");
const prefersDark = matchMedia("(prefers-color-scheme: dark)");
const applyTheme = () =>
  document.documentElement.classList.toggle("dark", theme ? theme === "dark" : prefersDark.matches);
applyTheme();
prefersDark.addEventListener("change", applyTheme);

const status = document.querySelector(".todos-status");
const list = document.querySelector(".todos-list");
const framed = window.parent !== window;
let todos = null;
let poll = 0;

const svg = (size, paths) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
const ARROW = svg(13, '<path d="M7 7h10v10"/><path d="M7 17 17 7"/>');
const CLOSE = svg(14, '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>');

const ask = (message) => window.parent.postMessage(message, "*");

function row(todo) {
  const item = document.createElement("div");
  item.className = "todo-row";
  item.innerHTML = `<button type="button" class="todo">
      <span class="todo-icon" aria-hidden="true"></span>
      <span class="todo-title"></span>
      <span class="todo-source"></span>
      <span class="todo-go">${ARROW}</span>
    </button>
    <button type="button" class="todo-dismiss" title="Dismiss">${CLOSE}</button>`;
  item.querySelector(".todo-icon").textContent = todo.icon;
  item.querySelector(".todo-title").textContent = todo.title;
  item.querySelector(".todo-source").textContent = `from ${todo.source}`;
  item.querySelector(".todo-dismiss").setAttribute("aria-label", `Dismiss: ${todo.title}`);
  item.querySelector(".todo").addEventListener("click", () => ask({ type: "qm:todo-open", id: todo.id }));
  item.querySelector(".todo-dismiss").addEventListener("click", () => {
    todos = todos.filter((candidate) => candidate.id !== todo.id);
    draw(false);
    ask({ type: "qm:todo-close", id: todo.id, status: "dismissed" });
  });
  return item;
}

function draw(pending) {
  list.replaceChildren(...(todos ?? []).map(row));
  if (!framed) status.textContent = "Open To-dos from QM's sidebar to see what's waiting on you.";
  else if (todos === null || (pending && !todos.length)) status.textContent = "Looking across your conversations…";
  else status.textContent = todos.length ? "" : "Nothing is waiting on you.";
}

window.addEventListener("message", (event) => {
  if (event.source !== window.parent || event.data?.type !== "qm:todos") return;
  todos = Array.isArray(event.data.todos) ? event.data.todos : [];
  draw(event.data.pending === true);
  clearTimeout(poll);
  if (event.data.pending === true) poll = setTimeout(() => ask({ type: "qm:todos" }), 5000);
});

draw(false);
if (framed) ask({ type: "qm:todos" });
