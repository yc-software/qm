import type { IDockviewPanel, IGroupHeaderProps, IHeaderActionsRenderer } from "dockview-core";
import { render, type nothing, type TemplateResult } from "lit";
import "./bot-header.css";

type PaneLead = (panel: IDockviewPanel | null) => TemplateResult | typeof nothing;

export class BotChip implements IHeaderActionsRenderer {
  static readonly groups = new Map<string, BotChip>();
  readonly element = document.createElement("span");
  private groupId = "";
  private readonly leadFor: PaneLead;

  constructor(leadFor: PaneLead) {
    this.leadFor = leadFor;
  }

  init({ group }: IGroupHeaderProps): void {
    this.groupId = group.id;
    BotChip.groups.set(group.id, this);
    this.draw(group.activePanel ?? group.panels[0] ?? null);
  }

  draw(panel: IDockviewPanel | null): void {
    render(this.leadFor(panel), this.element);
  }

  dispose(): void {
    if (BotChip.groups.get(this.groupId) === this) BotChip.groups.delete(this.groupId);
  }
}
