/** A small XML reader, enough for SEC ownership forms and RSS or Atom feeds. */

export type XmlNode = { name: string; attrs: Record<string, string>; children: XmlNode[]; text: string };

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

/** Replaces XML codes such as `&amp;` with the characters they stand for. */
function decode(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|\w+);/g, (whole, name: string) => {
    if (name[0] !== "#") return ENTITIES[name] ?? whole;
    const code = name[1] === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

// Comments, declarations, CDATA, closing tags, opening tags, then plain text.
const TOKEN =
  /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<![^>]*>|<\/([^>\s]+)\s*>|<([^\s/>!?]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;

/** The root element of a document; a document that is not well formed is an error. */
export function parseXml(source: string): XmlNode {
  const top: XmlNode = { name: "", attrs: {}, children: [], text: "" };
  const open = [top];
  let read = 0;
  for (const match of source.matchAll(TOKEN)) {
    const [token, cdata, closing, opening, attributes, selfClosing, text] = match;
    if (match.index !== read) break;
    read += token.length;
    const current = open[open.length - 1] as XmlNode;
    if (opening) {
      const attrs: Record<string, string> = {};
      for (const [, name, double, single] of (attributes ?? "").matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        attrs[name as string] = decode(double ?? single ?? "");
      }
      const node: XmlNode = { name: opening, attrs, children: [], text: "" };
      current.children.push(node);
      if (!selfClosing) open.push(node);
    } else if (closing) {
      if (current.name !== closing) throw new Error(`Invalid XML: </${closing}> does not close <${current.name}>`);
      open.pop();
    } else if (cdata !== undefined) current.text += cdata;
    else if (text !== undefined) current.text += decode(text);
  }
  const root = top.children[0];
  if (read !== source.length || open.length !== 1 || !root) throw new Error("Invalid XML");
  return root;
}

/** Every child element with this name. */
export function children(node: XmlNode | undefined, name: string): XmlNode[] {
  return node?.children.filter((child) => child.name === name) ?? [];
}

/** The element reached by following the names, for example `find(root, "issuer", "issuerName")`. */
export function find(node: XmlNode | undefined, ...names: string[]): XmlNode | undefined {
  return names.reduce<XmlNode | undefined>((parent, name) => children(parent, name)[0], node);
}

/** The trimmed text of that element, or null when it is missing or empty. */
export function textOf(node: XmlNode | undefined, ...names: string[]): string | null {
  return find(node, ...names)?.text.trim() || null;
}
