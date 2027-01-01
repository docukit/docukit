/**
 * Adapted from @lexical/yjs SyncCursors.ts
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 * MIT License
 */

import { createDOMRange, createRectsFromDOMRange } from "@lexical/selection";
import type { LexicalEditor } from "lexical";
import type { $spotOf } from "../selection.js";
import type { LexicalPresence } from "./types.js";

/** The height of the name of a cursor, which is over its caret. */
const NAME_HEIGHT = 18;

type Spot = NonNullable<ReturnType<typeof $spotOf>>;

function span(css: string, ...children: (Node | string)[]) {
  const element = document.createElement("span");
  element.style.cssText = `position:absolute;${css}`;
  element.append(...children);
  return element;
}

/**
 * The boxes that show a selection of another person, one for each line of it,
 * with the caret and the name in the last one. They go over `page`.
 */
export function drawCursor(
  editor: LexicalEditor,
  page: DOMRect,
  { name, color }: LexicalPresence,
  anchor: Spot,
  focus: Spot,
) {
  const { _nodeMap: nodes } = editor.getEditorState();
  const [from, to] = [nodes.get(anchor.key), nodes.get(focus.key)];
  const range =
    from && to && createDOMRange(editor, from, anchor.offset, to, focus.offset);
  const rects = range ? createRectsFromDOMRange(editor, range) : [];
  return rects.map(({ top, left, width, height }, index) => {
    const y = top - page.top;
    const size = `width:${width}px;height:${height}px;pointer-events:none;z-index:5;`;
    const box = span(
      `${size}top:${y}px;left:${left - page.left}px;`,
      span(`${size}top:0;left:0;background-color:${color};opacity:0.3;`),
    );
    if (index < rects.length - 1) return box;
    // Under it in the first line, if it fits there: the container hides what is
    // out of it.
    const isUnder = y < NAME_HEIGHT && y + height + NAME_HEIGHT <= page.height;
    box.append(
      span(
        `top:0;bottom:0;right:-1px;width:2px;background-color:${color};z-index:10;`,
        span(
          `left:-2px;top:${isUnder ? "100%" : `${-NAME_HEIGHT}px`};background-color:${color};color:#fff;line-height:12px;font-size:11px;padding:2px 4px;font-family:system-ui,sans-serif;font-weight:500;white-space:nowrap;border-radius:2px;pointer-events:none;`,
          name,
        ),
      ),
    );
    return box;
  });
}
