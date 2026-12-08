import { api } from "./core-bridge";
import { sendInStartedChat, startPrivateChat } from "./new-chat";
import { onPinsChange, pinsState } from "./app-pins";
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

let todos: Todo[] = [];
let precomputed = false;

function fetchTodos(): Promise<{ todos: Todo[]; pending: boolean }> {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return api(`/api/todos?timezone=${encodeURIComponent(timezone)}`);
}

async function sendTodos(frame: HTMLIFrameElement): Promise<void> {
  const { src } = frame;
  const result = await fetchTodos();
  if (!frame.isConnected || frame.src !== src) return;
  todos = result.todos;
  frame.contentWindow?.postMessage({ type: "qm:todos", ...result }, new URL(src).origin);
}

onPinsChange(() => {
  if (precomputed || !pinsState.pins.some((pin) => pin.seed === "todos")) return;
  precomputed = true;
  fetchTodos().catch((cause) => reportHandledError("todos_precompute", cause));
});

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
