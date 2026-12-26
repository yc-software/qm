const CLIENT_SURFACES = ["browser", "desktop", "ios", "embedded"] as const;
export type ClientSurface = (typeof CLIENT_SURFACES)[number];
export const CLIENT_SURFACE_HEADER = "x-qm-client";
export const SURFACE_BRIEFING_STATE_MAX = 20_000;

const CLIENT_SURFACE_LABELS: Record<ClientSurface, string> = {
  browser: "Web UI",
  desktop: "Desktop",
  ios: "iOS",
  embedded: "Embedded chat",
};

export interface ClientSurfaceSnapshot {
  client: ClientSurface;
  sessionId: string;
  desktopClientId?: string;
  desktopName?: string;
}

export type MessageSource =
  { surface: "web"; client?: ClientSurface; spoken?: true } | { surface: string; client?: never; spoken?: never };

export type SurfaceClient =
  { surface: "web"; clientSurface?: ClientSurface } | { surface?: string; clientSurface?: never };

export function isClientSurface(value: unknown): value is ClientSurface {
  return typeof value === "string" && (CLIENT_SURFACES as readonly string[]).includes(value);
}

export function messageSource(request: SurfaceClient & { spoken?: boolean }): MessageSource | undefined {
  if (request.clientSurface)
    return { surface: request.surface, client: request.clientSurface, ...(request.spoken ? { spoken: true } : {}) };
  return request.surface ? { surface: request.surface } : undefined;
}

export function surfaceClient(surface: string, client: ClientSurface | undefined): SurfaceClient & { surface: string } {
  return surface === "web" && client ? { surface, clientSurface: client } : { surface };
}

export function readMessageSource(stored: unknown): MessageSource | undefined {
  if (!stored || typeof stored !== "object") return undefined;
  const { surface, client, spoken }: { surface?: unknown; client?: unknown; spoken?: unknown } = stored;
  if (typeof surface !== "string" || !surface) return undefined;
  return surface === "web" && isClientSurface(client)
    ? { surface, client, ...(spoken === true ? { spoken: true } : {}) }
    : { surface };
}

export function conversationSource(firstUserSource: unknown, surface: string | null | undefined) {
  return readMessageSource(firstUserSource) ?? messageSource({ surface: surface ?? undefined });
}

export function messageSourceLabel(source: MessageSource | undefined): string | null {
  if (!source) return null;
  if (source.client) return CLIENT_SURFACE_LABELS[source.client];
  if (source.surface === "web") return "Web";
  return source.surface.charAt(0).toUpperCase() + source.surface.slice(1);
}

export function clientSurfaceOf(headers: Record<string, string | string[] | undefined>): ClientSurface {
  const declared = headers[CLIENT_SURFACE_HEADER];
  if (isClientSurface(declared)) return declared;
  const ua = typeof headers["user-agent"] === "string" ? headers["user-agent"] : "";
  if (/\bCFNetwork\//.test(ua) && /\bDarwin\//.test(ua)) return "ios";
  return "browser";
}
