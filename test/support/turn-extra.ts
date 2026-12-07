import type { SurfaceClient } from "../../plugins/chassis/src/client-surface.ts";
import type { OrchestratorInput } from "../../src/core/orchestrator.ts";
import type { TurnRequest, TurnRequestFields } from "../../src/types.ts";

export type TurnExtra = Partial<TurnRequestFields> & SurfaceClient;
export type InputExtra = Partial<Omit<OrchestratorInput, "surface" | "clientSurface">> & SurfaceClient;
export type NonWebTurn = Omit<TurnRequest, "clientSurface"> & { clientSurface?: never };
export type NonWebInput = Omit<OrchestratorInput, "clientSurface"> & { clientSurface?: never };

export const withoutClient = <T extends { clientSurface?: unknown }>({ clientSurface: _client, ...rest }: T) => rest;
