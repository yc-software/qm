import { Menu, Tray, nativeImage } from "electron";
import path from "node:path";
import { changingCommands, onChangingCommands, stopShell } from "./shell.mjs";

const icon = path.join(import.meta.dirname, "assets", "trayTemplate.png");
let tray;

function draw() {
  const commands = changingCommands();
  if (!commands.length) {
    tray?.destroy();
    tray = undefined;
    return;
  }
  if (!tray) {
    const image = nativeImage.createFromPath(icon);
    image.setTemplateImage(true);
    tray = new Tray(image);
    tray.setTitle("Running");
    tray.setToolTip("QM is running a command on this Mac");
  }
  tray.setContextMenu(
    Menu.buildFromTemplate([
      ...commands.map(({ command, cwd }) => ({ label: command.split("\n")[0], sublabel: cwd, enabled: false })),
      { type: "separator" },
      { label: "Stop", click: stopShell },
    ]),
  );
}

export function showShellTray() {
  onChangingCommands(draw);
}
