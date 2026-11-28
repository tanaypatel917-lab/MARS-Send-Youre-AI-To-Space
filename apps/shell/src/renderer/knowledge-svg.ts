import type { ShellDocument, ShellElement } from "./dom";

/** SVG stays namespace-correct in Chromium and uses text nodes, never markup. */
export function knowledgeSvg(
  doc: ShellDocument,
  tag: "svg" | "g" | "circle" | "line" | "text" | "title",
  attrs: Record<string, string | number>,
  ...children: (ShellElement | string)[]
): ShellElement {
  const namespaced = doc as ShellDocument & {
    createElementNS?(namespace: string, name: string): ShellElement;
  };
  const element = namespaced.createElementNS
    ? namespaced.createElementNS("http://www.w3.org/2000/svg", tag)
    : doc.createElement(tag);
  for (const [name, value] of Object.entries(attrs))
    element.setAttribute(name, String(value));
  for (const child of children)
    element.append(
      typeof child === "string" ? doc.createTextNode(child) : child,
    );
  return element;
}
