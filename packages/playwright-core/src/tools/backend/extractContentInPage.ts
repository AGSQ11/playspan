/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

export type ExtractFormat = 'markdown' | 'text' | 'tables';

export type ExtractedTable = {
  caption?: string;
  headers: string[];
  rows: string[][];
};

export type PageExtractResult = {
  // Human-readable description of the element the content was read from.
  root: string;
  // Markdown or plain text. A child frame is a placeholder, see frameMarkerRegex.
  content: string;
  // Tables in document order. A child frame is `{ frame: index }`.
  tables: (ExtractedTable | { frame: number })[];
};

// Matches the placeholder block that extractContentInPage leaves for a child frame, together with the
// separator before it. The groups are the separator and the index of the frame.
// Private use characters, so that page text does not produce it.
export const frameMarkerRegex = /(\n*)\uE000(\d+)\uE001/g;

// Runs in the page. It is serialized, so it must not use anything from the outer scope.
// The elements are typed as nodes, because that is what element handles unwrap to.
export function extractContentInPage(arg: { root: Node | null, bodyOnly: boolean, format: ExtractFormat, frames: (Node | null)[] }): PageExtractResult {
  type Block = { text: string, kind: 'p' | 'li' | 'list' | 'other' };
  type Writer = {
    blocks: Block[];
    run: string;
    // Flat writers produce one line of inline text, block elements become spaces.
    flat: boolean;
    // False inside `visibility: hidden`, a descendant can turn it on again.
    visible: boolean;
    // URL of the enclosing link that wraps block content.
    link: string;
    list?: { ordered: boolean, index: number };
  };

  const md = arg.format !== 'text';
  const tables: PageExtractResult['tables'] = [];

  const skippedTags = new Set(['script', 'style', 'template', 'noscript', 'head', 'title', 'meta', 'link', 'svg', 'canvas', 'audio', 'video', 'object', 'embed', 'map', 'select', 'datalist', 'textarea', 'input']);
  const blockSelector = 'h1,h2,h3,h4,h5,h6,p,div,ul,ol,li,dl,table,blockquote,pre,section,article,header,footer,figure';

  const collapse = (text: string) => text.replace(/[\s\u00A0]+/g, ' ');
  const escapeText = (text: string) => md ? text.replace(/[\\`*\[\]]/g, '\\$&') : text;
  const escapeLineStart = (text: string) => text.replace(/^(\d+)([.)]\s)/, '$1\\$2').replace(/^(#{1,6}\s|[-+]\s|>)/, '\\$1');
  const linkTarget = (url: string) => url.replace(/[()\s]/g, c => c === '(' ? '%28' : c === ')' ? '%29' : encodeURIComponent(c));
  const fence = (text: string) => '`'.repeat(Math.max(3, ...(text.match(/`+/g) || []).map(run => run.length + 1)));

  const isHidden = (element: Element, style: CSSStyleDeclaration) => {
    if (element.hasAttribute('hidden') || style.display === 'none' || style.contentVisibility === 'hidden')
      return true;
    if (element.getAttribute('aria-hidden') === 'true') {
      // Rendered `aria-hidden` content is what a reader sees, skip it only when it is not painted.
      const rect = element.getBoundingClientRect();
      return rect.width <= 1 || rect.height <= 1 || style.opacity === '0';
    }
    return false;
  };

  const childNodes = (element: Element): Node[] => {
    if (element.localName === 'slot') {
      const assigned = (element as HTMLSlotElement).assignedNodes({ flatten: true });
      return assigned.length ? assigned : [...element.childNodes];
    }
    if (element.shadowRoot)
      return [...element.shadowRoot.childNodes];
    if (element.localName === 'details' && !(element as HTMLDetailsElement).open)
      return [...element.children].filter(child => child.localName === 'summary').slice(0, 1);
    return [...element.childNodes];
  };

  const createWriter = (parent: Writer | undefined, flat: boolean): Writer => ({ blocks: [], run: '', flat, visible: parent?.visible ?? true, link: flat ? '' : parent?.link ?? '' });

  const flush = (writer: Writer) => {
    let text = writer.run.replace(/ *\n */g, '\n').replace(/ {2,}/g, ' ').trim();
    writer.run = '';
    if (!text)
      return;
    if (md) {
      text = text.split('\n').map(escapeLineStart).join('\n');
      if (writer.link && !text.includes(']('))
        text = `[${text.replace(/\n/g, ' ')}](${writer.link})`;
    }
    writer.blocks.push({ text, kind: 'p' });
  };

  const pushBlock = (writer: Writer, text: string, kind: Block['kind']) => {
    flush(writer);
    if (text)
      writer.blocks.push({ text, kind });
  };

  const joinBlocks = (blocks: Block[], tight: boolean) => {
    let result = '';
    for (let i = 0; i < blocks.length; i++) {
      if (i)
        result += (blocks[i - 1].kind === 'li' && blocks[i].kind === 'li') || (tight && blocks[i].kind === 'list') ? '\n' : '\n\n';
      result += blocks[i].text;
    }
    return result;
  };

  const walkChildren = (element: Element, writer: Writer) => {
    for (const child of childNodes(element))
      walk(child, writer);
  };

  // Inline text of the element on one line, edge spaces are kept.
  const inlineText = (element: Element, parent: Writer) => {
    const writer = createWriter(parent, true);
    walkChildren(element, writer);
    return writer.run.replace(/\s+/g, ' ');
  };

  // Block content of the element as a separate document.
  const nestedBlocks = (element: Element, parent: Writer, list?: Writer['list']) => {
    const writer = createWriter(parent, false);
    writer.list = list;
    walkChildren(element, writer);
    flush(writer);
    return writer.blocks;
  };

  const appendWrapped = (writer: Writer, text: string, before: string, after: string) => {
    const core = text.trim();
    if (!core) {
      writer.run += text ? ' ' : '';
      return;
    }
    writer.run += (/^\s/.test(text) ? ' ' : '') + before + core + after + (/\s$/.test(text) ? ' ' : '');
  };

  const tableData = (table: HTMLTableElement, writer: Writer): ExtractedTable => {
    const grid: string[][] = [];
    const headerRows: boolean[] = [];
    const hasHead = !!table.tHead;
    let rowCount = 0;
    let sawDataRow = false;
    for (const row of table.rows) {
      if (isHidden(row, getComputedStyle(row)) || isHidden(row.parentElement!, getComputedStyle(row.parentElement!)))
        continue;
      const rowIndex = rowCount++;
      const gridRow = grid[rowIndex] = grid[rowIndex] || [];
      let column = 0;
      let allHeaderCells = row.cells.length > 0;
      for (const cell of row.cells) {
        if (isHidden(cell, getComputedStyle(cell)))
          continue;
        allHeaderCells = allHeaderCells && cell.localName === 'th';
        while (gridRow[column] !== undefined)
          column++;
        const text = inlineText(cell, writer).trim();
        // A spanned cell repeats its text in every position that it covers.
        const colSpan = Math.min(Math.max(cell.colSpan || 1, 1), 100);
        const rowSpan = Math.min(Math.max(cell.rowSpan || 1, 1), 1000);
        for (let r = 0; r < rowSpan; r++) {
          const target = grid[rowIndex + r] = grid[rowIndex + r] || [];
          for (let c = 0; c < colSpan; c++)
            target[column + c] = text;
        }
        column += colSpan;
      }
      const isHeader: boolean = hasHead ? row.parentElement === table.tHead : allHeaderCells && !sawDataRow;
      headerRows[rowIndex] = isHeader;
      sawDataRow = sawDataRow || !isHeader;
    }
    grid.length = rowCount;
    const width = Math.max(0, ...grid.map(row => row.length));
    const result: ExtractedTable = { headers: [], rows: [] };
    const caption = table.caption ? inlineText(table.caption, writer).trim() : '';
    if (caption)
      result.caption = caption;
    const headerParts: string[][] = [];
    for (let r = 0; r < grid.length; r++) {
      const cells: string[] = [];
      for (let c = 0; c < width; c++)
        cells.push(grid[r][c] ?? '');
      if (!headerRows[r]) {
        result.rows.push(cells);
        continue;
      }
      // Several header rows are joined per column, for example "2024 / Q1".
      cells.forEach((cell, c) => {
        const parts = headerParts[c] = headerParts[c] || [];
        if (cell && parts[parts.length - 1] !== cell)
          parts.push(cell);
      });
    }
    if (headerRows.some(Boolean)) {
      for (let c = 0; c < width; c++)
        result.headers.push((headerParts[c] || []).join(' / '));
    }
    return result;
  };

  const renderTable = (data: ExtractedTable) => {
    const width = Math.max(data.headers.length, ...data.rows.map(row => row.length));
    if (!width)
      return data.caption || '';
    const lines: string[] = [];
    if (data.caption)
      lines.push(data.caption, '');
    if (!md) {
      if (data.headers.length)
        lines.push(data.headers.join('\t'));
      for (const row of data.rows)
        lines.push(row.join('\t'));
      return lines.join('\n');
    }
    const renderRow = (cells: string[]) => '| ' + Array.from({ length: width }, (_, i) => (cells[i] ?? '').replace(/\|/g, '\\|')).join(' | ') + ' |';
    lines.push(renderRow(data.headers));
    lines.push(renderRow(Array.from({ length: width }, () => '---')));
    for (const row of data.rows)
      lines.push(renderRow(row));
    return lines.join('\n');
  };

  const handleElement = (element: Element, style: CSSStyleDeclaration, writer: Writer) => {
    const tag = element.localName;
    const role = element.getAttribute('role');
    const display = style.display;
    const isBlock = !(display === 'inline' || display === 'contents' || display.startsWith('inline-') || display.startsWith('ruby'));

    // Inline constructs, they work the same way in block and flat writers.
    switch (tag) {
      case 'br':
        writer.run += writer.flat ? ' ' : '\n';
        return;
      case 'img': {
        if (!writer.visible)
          return;
        const image = element as HTMLImageElement;
        const alt = collapse(image.getAttribute('alt') || '').trim();
        if (!md) {
          writer.run += alt ? ` ${alt} ` : '';
          return;
        }
        let source = image.currentSrc || image.src || '';
        const rect = image.getBoundingClientRect();
        if (!alt && (!source || (rect.width <= 1 && rect.height <= 1)))
          return;
        // The payload of a data URL is of no use to the reader.
        if (source.startsWith('data:'))
          source = source.substring(0, source.indexOf(',') + 1) + '...';
        writer.run += `![${escapeText(alt)}](${linkTarget(source)})`;
        return;
      }
      case 'strong':
      case 'b':
        appendWrapped(writer, inlineText(element, writer), md ? '**' : '', md ? '**' : '');
        return;
      case 'em':
      case 'i':
        appendWrapped(writer, inlineText(element, writer), md ? '*' : '', md ? '*' : '');
        return;
      case 'del':
      case 's':
      case 'strike':
        appendWrapped(writer, inlineText(element, writer), md ? '~~' : '', md ? '~~' : '');
        return;
      case 'code':
      case 'kbd':
      case 'samp':
      case 'tt': {
        const text = collapse(element.textContent || '');
        const ticks = md ? '`'.repeat(Math.max(1, ...(text.match(/`+/g) || []).map(run => run.length + 1))) : '';
        const pad = ticks.length > 1 ? ' ' : '';
        if (writer.visible)
          appendWrapped(writer, text, ticks + pad, pad + ticks);
        return;
      }
      case 'a': {
        const anchor = element as HTMLAnchorElement;
        const href = md && anchor.hasAttribute('href') && /^(https?|ftp|mailto|tel):/i.test(anchor.href) ? linkTarget(anchor.href) : '';
        if (!href)
          break;
        if (!writer.flat && element.querySelector(blockSelector)) {
          // The link wraps block content, each block inside becomes a link.
          flush(writer);
          const previousLink = writer.link;
          writer.link = href;
          walkChildren(element, writer);
          flush(writer);
          writer.link = previousLink;
          return;
        }
        let text = inlineText(element, writer);
        if (!text.trim())
          text = escapeText(collapse(element.getAttribute('aria-label') || element.getAttribute('title') || ''));
        appendWrapped(writer, text, '[', `](${href})`);
        return;
      }
    }

    const headingLevel = /^h[1-6]$/.test(tag) ? +tag[1] : role === 'heading' ? Math.min(Math.max(+(element.getAttribute('aria-level') || 2) || 2, 1), 6) : 0;
    const isTable = tag === 'table' && role !== 'presentation' && role !== 'none';

    if (isTable) {
      const index = tables.length;
      tables.push({ headers: [], rows: [] });
      const data = tableData(element as HTMLTableElement, writer);
      tables[index] = data;
      if (writer.flat)
        writer.run += ' ' + [data.caption || '', ...data.headers, ...data.rows.flat()].join(' ') + ' ';
      else
        pushBlock(writer, renderTable(data), 'other');
      return;
    }

    if (writer.flat) {
      const pad = isBlock || display.startsWith('inline-') ? ' ' : '';
      writer.run += pad;
      walkChildren(element, writer);
      writer.run += pad;
      return;
    }

    if (headingLevel) {
      let text = inlineText(element, writer).trim();
      if (text && md && writer.link && !text.includes(']('))
        text = `[${text}](${writer.link})`;
      pushBlock(writer, text && md ? '#'.repeat(headingLevel) + ' ' + text : text, 'other');
      return;
    }

    switch (tag) {
      case 'hr':
        pushBlock(writer, md ? '---' : '', 'other');
        return;
      case 'ul':
      case 'ol':
      case 'menu': {
        const start = tag === 'ol' ? parseInt(element.getAttribute('start') || '1', 10) : 1;
        const blocks = nestedBlocks(element, writer, { ordered: tag === 'ol', index: isNaN(start) ? 1 : start });
        pushBlock(writer, joinBlocks(blocks, false), 'list');
        return;
      }
      case 'li': {
        flush(writer);
        const body = joinBlocks(nestedBlocks(element, writer), true);
        if (!body)
          return;
        const marker = writer.list?.ordered ? `${writer.list.index++}. ` : '- ';
        pushBlock(writer, marker + body.replace(/\n(?=[^\n])/g, '\n' + ' '.repeat(marker.length)), 'li');
        return;
      }
      case 'blockquote': {
        const body = joinBlocks(nestedBlocks(element, writer), false);
        if (body)
          pushBlock(writer, md ? body.replace(/^/gm, '> ').replace(/^> $/gm, '>') : body, 'other');
        return;
      }
      case 'pre': {
        const code = element.querySelector('code');
        const language = /(?:^|\s)(?:language|lang)-([\w+#.-]+)/.exec((code || element).className || '')?.[1] ?? '';
        const text = ((element as HTMLElement).innerText || element.textContent || '').replace(/^\n+/, '').replace(/\s+$/, '');
        if (text)
          pushBlock(writer, md ? `${fence(text)}${language}\n${text}\n${fence(text)}` : text, 'other');
        return;
      }
      case 'dt': {
        const text = inlineText(element, writer).trim();
        pushBlock(writer, text && md ? `**${text}**` : text, 'other');
        return;
      }
    }

    if (isBlock) {
      flush(writer);
      walkChildren(element, writer);
      flush(writer);
      return;
    }
    const pad = display.startsWith('inline-') ? ' ' : '';
    writer.run += pad;
    walkChildren(element, writer);
    writer.run += pad;
  };

  const walk = (node: Node, writer: Writer) => {
    if (node.nodeType === 3 /* Node.TEXT_NODE */) {
      if (writer.visible)
        writer.run += escapeText(collapse(node.nodeValue || ''));
      return;
    }
    if (node.nodeType !== 1 /* Node.ELEMENT_NODE */)
      return;
    const element = node as Element;
    const tag = element.localName;
    if (skippedTags.has(tag))
      return;
    const style = getComputedStyle(element);
    if (isHidden(element, style))
      return;
    if (tag === 'iframe' || tag === 'frame') {
      const index = arg.frames.indexOf(element);
      if (index === -1 || writer.flat || style.visibility !== 'visible')
        return;
      tables.push({ frame: index });
      pushBlock(writer, `\uE000${index}\uE001`, 'other');
      return;
    }
    const wasVisible = writer.visible;
    writer.visible = style.visibility === 'visible';
    try {
      handleElement(element, style, writer);
    } finally {
      writer.visible = wasVisible;
    }
  };

  const describe = (element: Element) => {
    let result = element.localName;
    if (element.id)
      result += '#' + element.id;
    const role = element.getAttribute('role');
    if (role)
      result += `[role=${role}]`;
    return result;
  };

  let root = arg.root as Element | null;
  let rootDescription: string;
  if (root) {
    rootDescription = `${describe(root)} (the target element)`;
  } else {
    const body = document.body || document.documentElement;
    const hasContent = (element: Element) => !isHidden(element, getComputedStyle(element)) && !!((element as HTMLElement).innerText || '').trim();
    const outermost = (elements: Element[]) => elements.filter(element => !elements.some(other => other !== element && other.contains(element)));
    const mains = arg.bodyOnly ? [] : outermost([...document.querySelectorAll('main, [role="main"]')].filter(hasContent));
    const articles = arg.bodyOnly || mains.length ? [] : outermost([...document.querySelectorAll('article')].filter(hasContent));
    if (mains.length === 1) {
      root = mains[0];
      rootDescription = `${describe(root)} (the only main landmark of the page)`;
    } else if (articles.length === 1) {
      root = articles[0];
      rootDescription = `${describe(root)} (the only article of the page)`;
    } else {
      root = body;
      const reason = mains.length > 1 ? `the page has ${mains.length} main landmarks` : articles.length > 1 ? `the page has no main landmark and ${articles.length} articles` : 'the page has no main landmark and no article';
      rootDescription = `${describe(root)} (${reason})`;
    }
  }

  const writer = createWriter(undefined, false);
  walk(root, writer);
  flush(writer);
  return { root: rootDescription, content: joinBlocks(writer.blocks, false), tables };
}
