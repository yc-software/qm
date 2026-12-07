import { api } from "./core-bridge";
import { sendInStartedChat, startPrivateChat } from "./new-chat";
import { onPinsChange, pinsState, refreshPins } from "./app-pins";
import { reportHandledError } from "./browser-errors";

interface Todo {
  id: string;
  title: string;
  prompt: string;
  icon: string;
  source: string;
}

type TodosMessage = { type?: unknown; id?: unknown; status?: unknown } | null;
type Failed = (message: string) => (cause: unknown) => void;

interface TodoList {
  todos: Todo[];
  pending: boolean;
}

let todos: Todo[] = [];
let cached: TodoList | null = null;
let primed = false;

async function fetchTodos(): Promise<TodoList> {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const result = await api<TodoList>(`/api/todos?timezone=${encodeURIComponent(timezone)}`);
  cached = result;
  return result;
}

function post(frame: HTMLIFrameElement, src: string, result: TodoList): void {
  if (!frame.isConnected || frame.src !== src) return;
  todos = result.todos;
  frame.contentWindow?.postMessage({ type: "qm:todos", ...result }, new URL(src).origin);
}

async function sendTodos(frame: HTMLIFrameElement): Promise<void> {
  const { src } = frame;
  if (cached) post(frame, src, cached);
  post(frame, src, await fetchTodos());
}

async function primeTodos(): Promise<void> {
  const pin = pinsState.pins.find((candidate) => candidate.seed === "todos");
  if (primed || !pin) return;
  primed = true;
  const warmApp = async () => {
    if (pin.state === "seed_pending") {
      await api("/api/seeded-apps/todos", { method: "POST", body: "{}" });
      await refreshPins();
    } else if (pin.state === "ok" && pin.app?.webUrl) {
      new Image().src = pin.app.webUrl;
    }
  };
  const results = await Promise.allSettled([fetchTodos(), warmApp()]);
  for (const result of results) if (result.status === "rejected") reportHandledError("todos_prime", result.reason);
}

onPinsChange(() => void primeTodos());

async function closeTodo(frame: HTMLIFrameElement, id: string, status: unknown, failed: Failed): Promise<void> {
  await api(`/api/todos/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify({ status }) }).catch(
    failed("Couldn't update this to-do."),
  );
  await sendTodos(frame).catch(failed("Couldn't load your to-dos."));
}

async function openTodo(id: string): Promise<void> {
  const todo = todos.find((candidate) => candidate.id === id);
  if (todo) await sendInStartedChat(await startPrivateChat(), todo.prompt);
}

export function handleTodosMessage(frame: HTMLIFrameElement, data: TodosMessage, failed: Failed): void {
  if (data?.type === "qm:todos") void sendTodos(frame).catch(failed("Couldn't load your to-dos."));
  if (data?.type === "qm:todo-open" && typeof data.id === "string")
    void openTodo(data.id).catch(failed("Couldn't start a chat for this to-do."));
  if (data?.type === "qm:todo-close" && typeof data.id === "string")
    void closeTodo(frame, data.id, data.status, failed);
}
