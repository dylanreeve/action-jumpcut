const ENTITY_MAP = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

export function decodeEntities(str) {
  return str.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, code) => {
    if (code.startsWith('#x') || code.startsWith('#X')) {
      return String.fromCodePoint(Number.parseInt(code.slice(2), 16));
    }
    if (code.startsWith('#')) {
      return String.fromCodePoint(Number.parseInt(code.slice(1), 10));
    }
    return ENTITY_MAP[code] ?? full;
  });
}

export function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function parseAttributes(attrText) {
  const attrs = {};
  const attrRegex = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = attrRegex.exec(attrText)) !== null) {
    attrs[match[1]] = decodeEntities(match[2] ?? match[3] ?? '');
  }
  return attrs;
}

/**
 * Parse an XML string into a lightweight node tree.
 * Nodes have shape: { tag, attrs, children, text }.
 *
 * @param {string} xmlText
 * @returns {{ tag: string, attrs: Record<string, string>, children: Array, text: string }}
 */
export function parseXml(xmlText) {
  const len = xmlText.length;
  let pos = 0;

  const stack = [];
  let root = null;

  while (pos < len) {
    const lt = xmlText.indexOf('<', pos);
    if (lt === -1) break;

    if (lt > pos && stack.length > 0) {
      const chunk = xmlText.slice(pos, lt);
      if (chunk.trim().length > 0) {
        stack[stack.length - 1].text += decodeEntities(chunk);
      }
    }

    // Processing instruction <?...?>
    if (xmlText.startsWith('<?', lt)) {
      const end = xmlText.indexOf('?>', lt + 2);
      if (end === -1) throw new Error('Unterminated XML processing instruction');
      pos = end + 2;
      continue;
    }

    // Comment <!--...-->
    if (xmlText.startsWith('<!--', lt)) {
      const end = xmlText.indexOf('-->', lt + 4);
      if (end === -1) throw new Error('Unterminated XML comment');
      pos = end + 3;
      continue;
    }

    // CDATA <![CDATA[...]]>
    if (xmlText.startsWith('<![CDATA[', lt)) {
      const end = xmlText.indexOf(']]>', lt + 9);
      if (end === -1) throw new Error('Unterminated CDATA section');
      if (stack.length > 0) {
        stack[stack.length - 1].text += xmlText.slice(lt + 9, end);
      }
      pos = end + 3;
      continue;
    }

    // DOCTYPE / declaration <!...>
    if (xmlText.startsWith('<!', lt)) {
      const end = xmlText.indexOf('>', lt + 2);
      if (end === -1) throw new Error('Unterminated XML declaration');
      pos = end + 1;
      continue;
    }

    // Closing tag </tag>
    if (xmlText.startsWith('</', lt)) {
      const end = xmlText.indexOf('>', lt + 2);
      if (end === -1) throw new Error('Unterminated closing XML tag');
      const closeName = xmlText.slice(lt + 2, end).trim();
      const top = stack.pop();
      if (!top || top.tag !== closeName) {
        throw new Error(
          `Mismatched closing XML tag </${closeName}> (expected </${top ? top.tag : 'none'}>)`
        );
      }
      pos = end + 1;
      continue;
    }

    // Opening or self-closing tag
    let end = lt + 1;
    let quote = null;
    while (end < len) {
      const ch = xmlText[end];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      end += 1;
    }
    if (end >= len) throw new Error('Unterminated opening XML tag');

    let inside = xmlText.slice(lt + 1, end);
    const selfClosing = inside.endsWith('/');
    if (selfClosing) {
      inside = inside.slice(0, -1);
    }

    const spaceIdx = inside.search(/\s/);
    const tag = (spaceIdx === -1 ? inside : inside.slice(0, spaceIdx)).trim();
    const attrText = spaceIdx === -1 ? '' : inside.slice(spaceIdx + 1);
    const node = {
      tag,
      attrs: attrText ? parseAttributes(attrText) : {},
      children: [],
      text: '',
    };

    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node);
    } else {
      root = node;
    }

    if (!selfClosing) {
      stack.push(node);
    }

    pos = end + 1;
  }

  if (stack.length > 0) {
    throw new Error(`Unclosed XML tag <${stack[stack.length - 1].tag}>`);
  }
  if (!root) {
    throw new Error('Empty or invalid XML document');
  }
  return root;
}

export function findChild(node, tag) {
  if (!node || !node.children) return null;
  return node.children.find((c) => c.tag === tag) || null;
}

export function findChildren(node, tag) {
  if (!node || !node.children) return [];
  return node.children.filter((c) => c.tag === tag);
}

export function childText(node, tag, fallback = '') {
  const child = findChild(node, tag);
  return child ? child.text.trim() : fallback;
}

export function childInt(node, tag, fallback = 0) {
  const raw = childText(node, tag, '');
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function cloneNode(node) {
  return {
    tag: node.tag,
    attrs: { ...node.attrs },
    children: node.children.map(cloneNode),
    text: node.text,
  };
}

export function makeNode(tag, text = '', attrs = {}, children = []) {
  return { tag, attrs, children, text: String(text) };
}

export function setOrCreateChildText(node, tag, value) {
  const existing = findChild(node, tag);
  if (existing) {
    existing.text = String(value);
    existing.children = [];
    return existing;
  }
  const created = makeNode(tag, String(value));
  node.children.push(created);
  return created;
}

export function serializeNode(node, indent = '') {
  const attrParts = Object.entries(node.attrs || {}).map(
    ([k, v]) => ` ${k}="${escapeXml(v)}"`
  );
  const open = `${indent}<${node.tag}${attrParts.join('')}`;

  if ((!node.children || node.children.length === 0) && (!node.text || node.text === '')) {
    return `${open}/>`;
  }

  if (!node.children || node.children.length === 0) {
    return `${open}>${escapeXml(node.text)}</${node.tag}>`;
  }

  const inner = node.children.map((c) => serializeNode(c, `${indent}  `)).join('\n');
  return `${open}>\n${inner}\n${indent}</${node.tag}>`;
}
