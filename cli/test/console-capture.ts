const METHODS = ["log", "warn", "error"] as const;

export function captureConsole(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const saved = METHODS.map((method) => [method, console[method]] as const);
  for (const method of METHODS) console[method] = (...args: unknown[]): void => void lines.push(args.join(" "));
  return {
    lines,
    restore: () => {
      for (const [method, fn] of saved) console[method] = fn;
    },
  };
}

export function quiet<T>(fn: () => T): T {
  const { restore } = captureConsole();
  try {
    return fn();
  } finally {
    restore();
  }
}

export function captureOutput(fn: () => void): string {
  const { lines, restore } = captureConsole();
  try {
    fn();
  } finally {
    restore();
  }
  return lines.join("\n");
}

export async function captureOutputAsync(fn: () => Promise<unknown>): Promise<string[]> {
  const { lines, restore } = captureConsole();
  try {
    await fn();
  } finally {
    restore();
  }
  return lines;
}
