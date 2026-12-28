import type { IDockviewPanel, IGroupHeaderProps, IHeaderActionsRenderer } from "dockview-core";
import { nothing, render } from "lit";
import { botHeaderTpl, type RailBot } from "./bot-details";
import "./bot-header.css";

export class BotChip implements IHeaderActionsRenderer {
  static readonly groups = new Map<string, BotChip>();
  readonly element = document.createElement("span");
  private groupId = "";
  private readonly botFor: (panel: IDockviewPanel | null) => RailBot | undefined;

  constructor(botFor: (panel: IDockviewPanel | null) => RailBot | undefined) {
    this.botFor = botFor;
  }

  init({ group }: IGroupHeaderProps): void {
    this.groupId = group.id;
    BotChip.groups.set(group.id, this);
    this.draw(group.activePanel ?? group.panels[0] ?? null);
  }

  draw(panel: IDockviewPanel | null): void {
    const bot = this.botFor(panel);
    render(bot ? botHeaderTpl(bot) : nothing, this.element);
  }

  dispose(): void {
    if (BotChip.groups.get(this.groupId) === this) BotChip.groups.delete(this.groupId);
  }
}
