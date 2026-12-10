import { EditorState } from "@codemirror/state";
import { EditorView, lineNumbers, highlightSpecialChars, keymap } from "@codemirror/view";
import { HighlightStyle, foldGutter, LanguageDescription, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { languages } from "@codemirror/language-data";
import { search, searchKeymap } from "@codemirror/search";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";

function endsEveryLineWithCrlf(text: string): boolean {
  let at = text.indexOf("\n");
  if (at < 0) return false;
  for (; at >= 0; at = text.indexOf("\n", at + 1)) if (text[at - 1] !== "\r") return false;
  return true;
}

export async function mountFileEditor(
  parent: HTMLElement,
  text: string,
  name: string,
  mime: string,
  onEdit?: (draft: () => string, changed: boolean, saved: () => boolean) => void,
): Promise<() => void> {
  const language =
    LanguageDescription.matchFilename(languages, name) ??
    languages.find((entry) => entry.alias.includes(mime.replace(/^application\/(?:x-)?/, "")));
  const support = await language?.load().catch(() => undefined);
  if (!parent.isConnected) return () => {};
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: text,
      extensions: [
        EditorState.lineSeparator.of(endsEveryLineWithCrlf(text) ? "\r\n" : "\n"),
        ...(onEdit
          ? [
              EditorView.lineWrapping,
              history(),
              keymap.of([...defaultKeymap, ...historyKeymap]),
              EditorView.updateListener.of((update) => {
                const { state, view } = update;
                if (update.docChanged)
                  onEdit(
                    () => state.sliceDoc(),
                    !state.doc.eq(saved),
                    () => !view.state.doc.eq((saved = state.doc)),
                  );
              }),
            ]
          : [EditorState.readOnly.of(true), EditorView.editable.of(false)]),
        EditorView.contentAttributes.of({ "aria-label": `${name} contents`, tabindex: "0" }),
        lineNumbers(),
        highlightSpecialChars(),
        foldGutter(),
        syntaxHighlighting(
          HighlightStyle.define([
            { tag: [tags.keyword, tags.typeName], color: "var(--ultrafast-accent)" },
            { tag: [tags.string, tags.regexp], color: "var(--success)" },
            { tag: [tags.number, tags.bool, tags.atom], color: "var(--warning)" },
            { tag: [tags.propertyName, tags.function(tags.variableName)], color: "var(--markdown-link)" },
            { tag: tags.comment, color: "var(--muted-foreground)" },
          ]),
        ),
        search(),
        keymap.of(searchKeymap),
        EditorView.theme({
          "&": { height: "100%", color: "var(--foreground)", backgroundColor: "var(--background)" },
          ".cm-scroller": { overflow: "auto", fontFamily: "var(--font-mono)", fontSize: "var(--font-13)" },
          ".cm-content": { caretColor: "var(--foreground)" },
          ".cm-gutters": {
            backgroundColor: "var(--muted)",
            color: "var(--muted-foreground)",
            borderColor: "var(--border)",
          },
          ".cm-panels": { backgroundColor: "var(--background)", color: "var(--foreground)" },
        }),
        ...(support ? [support] : []),
      ],
    }),
  });
  let saved = view.state.doc;
  if (onEdit) view.focus();
  return () => view.destroy();
}
