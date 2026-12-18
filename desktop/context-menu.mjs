function editItems({ selectionText, isEditable, editFlags = {} }) {
  if (isEditable) {
    return [
      { role: "cut", enabled: Boolean(editFlags.canCut) },
      { role: "copy", enabled: Boolean(editFlags.canCopy) },
      { role: "paste", enabled: Boolean(editFlags.canPaste) },
      { type: "separator" },
      { role: "selectAll", enabled: Boolean(editFlags.canSelectAll) },
    ];
  }
  return selectionText?.trim() ? [{ role: "copy" }] : [];
}

export function contextMenuTemplate(params, copyText) {
  const link = params.linkURL ? [{ label: "Copy Link", click: () => copyText(params.linkURL) }] : [];
  const editing = editItems(params);
  return link.length && editing.length ? [...link, { type: "separator" }, ...editing] : [...link, ...editing];
}
