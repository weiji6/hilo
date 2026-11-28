import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  HeadingLevel,
  LevelFormat,
  Packer,
  PageOrientation,
  Paragraph,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  WidthType,
  type ILevelsOptions,
  type IRunOptions,
} from "docx";
import type { Element, ElementContent, RootContent } from "hast";
import rehypeRaw from "rehype-raw";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";

import {
  getKnowledgeCitationMeta,
  getKnowledgeCitationPageRef,
} from "@/core/knowledge/citation-meta";
import type { KnowledgeCitationRegistryItem } from "@/core/threads";

const markdownProcessor = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath)
  .use(remarkRehype, { allowDangerousHtml: true })
  .use(rehypeRaw);

const HEADINGS = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
] as const;
const REFERENCE_HEADING =
  /^(?:参考文献|参考资料|引用来源|引文来源|来源|References|Sources)\s*[:：]?$/i;
const CITATION_MARKER = /\[citation:\s*(\d+)\s*\]/gi;
const BLOCK_TAGS = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "pre",
  "table",
  "blockquote",
  "hr",
  "div",
  "section",
]);
const HIDDEN_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "template",
]);
const A4_WIDTH = 11906;
const A4_HEIGHT = 16838;
const PAGE_MARGIN = 1120;
const BASE_FONT = {
  ascii: "Calibri",
  hAnsi: "Calibri",
  eastAsia: "Songti SC",
  hint: "eastAsia",
};
const CODE_FONT = { ...BASE_FONT, ascii: "Consolas", hAnsi: "Consolas" };

type Inline = TextRun | ExternalHyperlink;
type Block = Paragraph | Table;
type Source = { label: string; href: string | null };
type WordContext = {
  origin: string;
  citations: Map<string, Source>;
  used: Set<string>;
  listed: Set<string>;
  inReferences: boolean;
  numbering: { reference: string; levels: ILevelsOptions[] }[];
  pageWidth: number;
};

function textOf(node: RootContent): string {
  if (node.type === "text") return node.value;
  if (node.type !== "element" || HIDDEN_TAGS.has(node.tagName)) return "";
  if (node.tagName === "img") return String(node.properties.alt ?? "");
  if (node.tagName === "br") return "\n";
  return node.children.map(textOf).join("");
}

function elements(nodes: RootContent[], tags: string[]) {
  return nodes.filter(
    (node): node is Element =>
      node.type === "element" && tags.includes(node.tagName),
  );
}

function httpUrl(value: unknown, origin: string) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value, origin);
    if (
      (url.protocol === "https:" || url.protocol === "http:") &&
      !url.username &&
      !url.password
    )
      return url;
  } catch {
    // A malformed URL can still be printed as ordinary text.
  }
  return null;
}

function sourceFor(label: string, value: unknown, origin: string): Source {
  const url = httpUrl(value, origin);
  const page = url ? getKnowledgeCitationPageRef(url.href) : null;
  if (
    url &&
    page?.startPage &&
    page.queryParam !== "page_no" &&
    /\.pdf$/i.test(url.pathname) &&
    !url.hash
  ) {
    url.hash = `page=${page.startPage}`;
  }
  const metadataTitle = url
    ? getKnowledgeCitationMeta(url.href).sourceTitle
    : null;
  let text = [label.trim(), metadataTitle, url?.href].find(Boolean) ?? "";
  if (url && page?.label && !/第\s*\d+/.test(text)) {
    const printed = url.searchParams.get("page_no");
    const printedPage =
      printed && /^\d+(?:-\d+)?$/.test(printed) ? `原书第 ${printed} 页` : null;
    const pdfPage = page.queryParam !== "page_no" ? `PDF ${page.label}` : null;
    text = [text, printedPage, pdfPage ?? (printedPage ? null : page.label)]
      .filter(Boolean)
      .join(" · ");
  }
  return { label: text, href: url?.href ?? null };
}

function linked(children: TextRun[], href: string | null): Inline[] {
  return href ? [new ExternalHyperlink({ link: href, children })] : children;
}

function toTextRuns(text: string, style: IRunOptions = {}) {
  return text
    .split(/\r?\n/)
    .map(
      (line, index) =>
        new TextRun({ ...style, text: line, break: index > 0 ? 1 : undefined }),
    );
}

function renderText(
  value: string,
  context: WordContext,
  style: IRunOptions,
  allowLinks: boolean,
): Inline[] {
  const runs: Inline[] = [];
  const text = value.replace(/\s+/gu, " ");
  let offset = 0;
  for (const match of text.matchAll(CITATION_MARKER)) {
    const id = match[1]!;
    const index = match.index;
    if (index > offset)
      runs.push(new TextRun({ ...style, text: text.slice(offset, index) }));
    const source = context.citations.get(id);
    if (source) context.used.add(id);
    if (context.inReferences && source?.label) context.listed.add(id);
    const label =
      context.inReferences && source?.label
        ? `[${id}] ${source.label}`
        : `[${id}]`;
    runs.push(
      ...linked(
        [
          new TextRun({
            ...style,
            text: label,
            color: source?.href ? "235779" : undefined,
            superScript: !context.inReferences,
          }),
        ],
        allowLinks ? (source?.href ?? null) : null,
      ),
    );
    offset = index + match[0].length;
  }
  if (offset < text.length)
    runs.push(new TextRun({ ...style, text: text.slice(offset) }));
  return runs;
}

function renderInline(
  nodes: ElementContent[],
  context: WordContext,
  style: IRunOptions = {},
  allowLinks = true,
): Inline[] {
  return nodes.flatMap((node): Inline[] => {
    if (node.type === "text")
      return renderText(node.value, context, style, allowLinks);
    if (node.type !== "element" || HIDDEN_TAGS.has(node.tagName)) return [];
    switch (node.tagName) {
      case "strong":
      case "b":
        return renderInline(
          node.children,
          context,
          { ...style, bold: true },
          allowLinks,
        );
      case "em":
      case "i":
        return renderInline(
          node.children,
          context,
          { ...style, italics: true },
          allowLinks,
        );
      case "s":
      case "del":
        return renderInline(
          node.children,
          context,
          { ...style, strike: true },
          allowLinks,
        );
      case "sup":
        return renderInline(
          node.children,
          context,
          { ...style, superScript: true },
          allowLinks,
        );
      case "sub":
        return renderInline(
          node.children,
          context,
          { ...style, subScript: true },
          allowLinks,
        );
      case "code":
        return toTextRuns(textOf(node), { ...style, font: CODE_FONT });
      case "br":
        return [new TextRun({ ...style, break: 1 })];
      case "input":
        return node.properties.type === "checkbox"
          ? [
              new TextRun({
                ...style,
                text: node.properties.checked ? "☑" : "☐",
              }),
            ]
          : [];
      case "a": {
        if (!allowLinks)
          return renderInline(node.children, context, style, false);
        const label = /^citation:\s*(.*)$/i.exec(textOf(node));
        if (label) {
          const source = sourceFor(
            label[1] ?? "",
            node.properties.href,
            context.origin,
          );
          return linked(
            [
              new TextRun({
                ...style,
                text: source.label || "来源",
                color: "235779",
              }),
            ],
            source.href,
          );
        }
        const href =
          httpUrl(node.properties.href, context.origin)?.href ?? null;
        const runs = renderInline(
          node.children,
          context,
          href ? { ...style, style: "Hyperlink" } : style,
          false,
        );
        return href
          ? [new ExternalHyperlink({ link: href, children: runs })]
          : runs;
      }
      case "img": {
        const label = String(node.properties.alt ?? "").trim() || "图片";
        const href = allowLinks
          ? (httpUrl(node.properties.src, context.origin)?.href ?? null)
          : null;
        return linked(
          [
            new TextRun({
              ...style,
              text: label,
              style: href ? "Hyperlink" : undefined,
            }),
          ],
          href,
        );
      }
      default:
        return renderInline(node.children, context, style, allowLinks);
    }
  });
}

function tableRows(table: Element) {
  return elements(table.children, ["thead", "tbody", "tfoot", "tr"]).flatMap(
    (group) =>
      group.tagName === "tr"
        ? [{ row: group, header: false }]
        : elements(group.children, ["tr"]).map((row) => ({
            row,
            header: group.tagName === "thead",
          })),
  );
}

function cellSpan(cell: Element, property: "rowSpan" | "colSpan") {
  const value = Number(cell.properties[property]);
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, 100) : 1;
}

function tableGrid(table: Element) {
  const occupiedUntil: number[] = [];
  return tableRows(table).map(({ row, header }, rowIndex) => {
    let column = 0;
    const cells = elements(row.children, ["th", "td"]).map((cell) => {
      const span = cellSpan(cell, "colSpan");
      while (
        occupiedUntil.slice(column, column + span).some((end) => end > rowIndex)
      )
        column++;
      const startColumn = column;
      const rowSpan = cellSpan(cell, "rowSpan");
      for (let index = 0; index < span; index++)
        occupiedUntil[column++] = rowIndex + rowSpan;
      return { cell, startColumn, span, rowSpan };
    });
    return {
      cells,
      header:
        header ||
        (rowIndex === 0 && cells.every(({ cell }) => cell.tagName === "th")),
      columns: occupiedUntil.length,
    };
  });
}

function renderTable(
  grid: ReturnType<typeof tableGrid>,
  context: WordContext,
): Table | null {
  const columns = grid.at(-1)?.columns ?? 0;
  if (!columns) return null;
  const weights = Array<number>(columns).fill(7);
  for (const { cells } of grid) {
    for (const { cell, span, startColumn } of cells) {
      if (span === 1)
        weights[startColumn] = Math.max(
          weights[startColumn]!,
          Math.min(24, Array.from(textOf(cell).trim()).length),
        );
    }
  }
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const widths = weights.map((weight) =>
    Math.floor((weight * context.pageWidth) / totalWeight),
  );
  widths[columns - 1] =
    context.pageWidth -
    widths.slice(0, -1).reduce((sum, width) => sum + width, 0);
  return new Table({
    rows: grid.map(
      ({ cells, header }) =>
        new TableRow({
          tableHeader: header || undefined,
          cantSplit: true,
          children: cells.map(({ cell, span, rowSpan, startColumn }) => {
            const align = String(
              cell.properties.align ?? cell.properties.style ?? "",
            );
            const alignment = /right/i.test(align)
              ? AlignmentType.RIGHT
              : /center/i.test(align)
                ? AlignmentType.CENTER
                : AlignmentType.LEFT;
            const children = renderInline(cell.children, context, {
              bold: cell.tagName === "th" || header,
              size: 20,
            });
            return new TableCell({
              columnSpan: span > 1 ? span : undefined,
              rowSpan: rowSpan > 1 ? rowSpan : undefined,
              width: {
                size: widths
                  .slice(startColumn, startColumn + span)
                  .reduce((sum, width) => sum + width, 0),
                type: WidthType.DXA,
              },
              shading:
                cell.tagName === "th" || header
                  ? { fill: "EFECE5" }
                  : undefined,
              children: [
                new Paragraph({
                  alignment,
                  spacing: { before: 45, after: 45, line: 276 },
                  children,
                }),
              ],
            });
          }),
        }),
    ),
    width: { size: context.pageWidth, type: WidthType.DXA },
    columnWidths: widths,
    layout: TableLayoutType.FIXED,
    margins: { top: 65, bottom: 65, left: 105, right: 105 },
  });
}

function renderList(
  list: Element,
  context: WordContext,
  depth: number,
): Block[] {
  const ordered = list.tagName === "ol";
  const items = elements(list.children, ["li"]);
  if (
    context.inReferences &&
    ordered &&
    items.every((item) => /^\[citation:\s*\d+\s*\]$/i.test(textOf(item).trim()))
  ) {
    return items.map(
      (item) =>
        new Paragraph({ children: renderInline(item.children, context) }),
    );
  }
  const reference = `list-${context.numbering.length + 1}`;
  const indent = 380 + depth * 360;
  const start = Number(list.properties.start ?? 1);
  context.numbering.push({
    reference,
    levels: [
      {
        level: 0,
        start: Number.isSafeInteger(start) ? start : 1,
        format: ordered ? LevelFormat.DECIMAL : LevelFormat.BULLET,
        text: ordered ? "%1." : "•",
        style: { paragraph: { indent: { left: indent, hanging: 270 } } },
      },
    ],
  });
  return items.flatMap((item) => {
    const contents = item.children.filter(
      (node) => node.type !== "text" || node.value.trim(),
    );
    const firstBlock = contents.findIndex(
      (node) => node.type === "element" && BLOCK_TAGS.has(node.tagName),
    );
    const first = contents[0];
    const firstIsParagraph = first?.type === "element" && first.tagName === "p";
    const end = firstIsParagraph
      ? 1
      : firstBlock < 0
        ? contents.length
        : firstBlock;
    return [
      new Paragraph({
        numbering: { reference, level: 0 },
        children: renderInline(
          firstIsParagraph ? first.children : contents.slice(0, end),
          context,
        ),
      }),
      ...renderBlocks(contents.slice(end), context, depth + 1),
    ];
  });
}

function renderBlocks(
  nodes: RootContent[],
  context: WordContext,
  depth = 0,
): Block[] {
  const blocks: Block[] = [];
  let pending: ElementContent[] = [];
  const flush = () => {
    if (pending.length) {
      const children = renderInline(pending, context);
      if (children.length) blocks.push(new Paragraph({ children }));
      pending = [];
    }
  };
  for (const node of nodes) {
    if (node.type !== "text" && node.type !== "element") continue;
    if (node.type === "text" || !BLOCK_TAGS.has(node.tagName)) {
      if (pending.length || node.type === "element" || node.value.trim())
        pending.push(node);
      continue;
    }
    flush();
    const tag = node.tagName;
    const heading = /^h([1-6])$/.exec(tag);
    const isReferences =
      (Boolean(heading) || tag === "p") &&
      REFERENCE_HEADING.test(textOf(node).trim());
    if (!depth && (heading || isReferences))
      context.inReferences = Boolean(isReferences);
    if (heading || isReferences) {
      blocks.push(
        new Paragraph({
          heading: isReferences
            ? HeadingLevel.HEADING_2
            : HEADINGS[Number(heading?.[1]) - 1],
          children: renderInline(node.children, context),
        }),
      );
    } else if (tag === "table") {
      const table = renderTable(tableGrid(node), context);
      if (table)
        blocks.push(
          table,
          new Paragraph({ spacing: { after: 55 }, run: { size: 6 } }),
        );
    } else if (tag === "ul" || tag === "ol") {
      blocks.push(...renderList(node, context, depth));
    } else if (tag === "pre") {
      blocks.push(
        new Paragraph({
          children: toTextRuns(textOf(node).trimEnd(), {
            font: CODE_FONT,
            size: 19,
          }),
        }),
      );
    } else if (tag === "hr") {
      blocks.push(
        new Paragraph({
          border: {
            bottom: { style: BorderStyle.SINGLE, color: "D9D3CA", size: 4 },
          },
        }),
      );
    } else if (tag === "p") {
      blocks.push(
        new Paragraph({
          indent: depth ? { left: depth * 360 } : undefined,
          children: renderInline(node.children, context),
        }),
      );
    } else {
      blocks.push(
        ...renderBlocks(
          node.children,
          context,
          tag === "blockquote" ? depth + 1 : depth,
        ),
      );
    }
  }
  flush();
  return blocks;
}

function widestTable(nodes: RootContent[]): number {
  return nodes.reduce((max, node) => {
    if (node.type !== "element") return max;
    if (node.tagName === "table")
      return Math.max(max, tableGrid(node).at(-1)?.columns ?? 0);
    return Math.max(max, widestTable(node.children));
  }, 0);
}

function safeTitle(value: string) {
  return Array.from(
    value
      .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim(),
  )
    .slice(0, 72)
    .join("");
}

export async function buildAnswerWord({
  markdown,
  question,
  registry,
  origin,
}: {
  markdown: string;
  question: string;
  registry: KnowledgeCitationRegistryItem[];
  origin: string;
}) {
  const root = markdownProcessor.runSync(markdownProcessor.parse(markdown));
  const leading = root.children.find(
    (node) =>
      node.type === "element" || (node.type === "text" && node.value.trim()),
  );
  const leadingHeading =
    leading?.type === "element" && leading.tagName === "h1" ? leading : null;
  const questionTitle = question.split(
    /\r?\n|[。！？]|[，,]\s*(?=然后|接着|请用|只写)/u,
    1,
  )[0];
  const titleCandidate =
    [leadingHeading ? textOf(leadingHeading) : null, questionTitle].find(
      Boolean,
    ) ?? "";
  const title = safeTitle(titleCandidate) || "对话回答";
  const adoptHeading =
    leadingHeading && title === textOf(leadingHeading).trim();
  const landscape = widestTable(root.children) >= 7;
  const context: WordContext = {
    origin,
    citations: new Map(
      registry
        .filter((item) => item?.id != null)
        .map((item) => [
          String(item.id).trim(),
          sourceFor(item.label ?? "", item.url, origin),
        ]),
    ),
    used: new Set(),
    listed: new Set(),
    inReferences: false,
    numbering: [],
    pageWidth: (landscape ? A4_HEIGHT : A4_WIDTH) - 2 * PAGE_MARGIN,
  };
  const body = renderBlocks(
    adoptHeading
      ? root.children.filter((node) => node !== leadingHeading)
      : root.children,
    context,
  );
  const sources: Paragraph[] = [];
  for (const id of context.used) {
    const source = context.citations.get(id);
    if (context.listed.has(id) || !source?.label) continue;
    sources.push(
      new Paragraph({
        children: linked(
          [
            new TextRun({
              text: `[${id}] ${source.label}`,
              style: source.href ? "Hyperlink" : undefined,
            }),
          ],
          source.href,
        ),
      }),
    );
  }
  if (sources.length)
    body.push(
      new Paragraph({ heading: HeadingLevel.HEADING_2, text: "引用来源" }),
      ...sources,
    );
  const document = new Document({
    title,
    styles: {
      default: {
        document: {
          run: {
            font: BASE_FONT,
            language: { eastAsia: "zh-CN" },
            size: 22,
            color: "202020",
          },
          paragraph: { spacing: { after: 130, line: 320 } },
        },
        title: {
          run: { font: BASE_FONT, bold: true, size: 39, color: "000000" },
          paragraph: { keepNext: true, spacing: { after: 300 } },
        },
        heading1: {
          run: { font: BASE_FONT, color: "252525", size: 30, bold: true },
          paragraph: { keepNext: true, spacing: { before: 240, after: 120 } },
        },
        heading2: {
          run: { font: BASE_FONT, color: "252525", size: 26, bold: true },
          paragraph: { keepNext: true, spacing: { before: 220, after: 100 } },
        },
      },
    },
    numbering: { config: context.numbering },
    sections: [
      {
        properties: {
          page: {
            size: {
              width: A4_WIDTH,
              height: A4_HEIGHT,
              orientation: landscape
                ? PageOrientation.LANDSCAPE
                : PageOrientation.PORTRAIT,
            },
            margin: {
              top: PAGE_MARGIN,
              bottom: PAGE_MARGIN,
              left: PAGE_MARGIN,
              right: PAGE_MARGIN,
            },
          },
        },
        children: [
          new Paragraph({ heading: HeadingLevel.TITLE, text: title }),
          ...body,
        ],
      },
    ],
  });
  const name = title
    .replace(/[<>:"/\\|?*]/g, " ")
    .replace(/^[. ]+|[. ]+$/g, "")
    .trim();
  const filename =
    (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
      ? `_${name}`
      : name || "对话回答") + ".docx";
  return { filename, bytes: await Packer.toArrayBuffer(document) };
}
