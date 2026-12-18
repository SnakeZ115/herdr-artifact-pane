const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const ITALIC = "\x1b[3m";
const UNDERLINE = "\x1b[4m";
const STRIKE = "\x1b[9m";

const FG_RED = "\x1b[31m";
const FG_GREEN = "\x1b[32m";
const FG_YELLOW = "\x1b[33m";
const FG_BLUE = "\x1b[34m";
const FG_MAGENTA = "\x1b[35m";
const FG_CYAN = "\x1b[36m";
const FG_WHITE = "\x1b[37m";
const FG_GRAY = "\x1b[90m";
const BG_CODE = "\x1b[48;5;236m";

const ANSI_TOKEN_REGEX = /(\x1b\[[0-9;]*m)/g;
const ANSI_STRIP_REGEX = /\x1b\[[0-9;]*m/g;

export function stripAnsi(text) {
  return String(text).replace(ANSI_STRIP_REGEX, "");
}

export function visibleLength(text) {
  return stripAnsi(text).length;
}

function splitAnsiTokens(text) {
  return String(text).split(ANSI_TOKEN_REGEX).filter((t) => t.length > 0);
}

export function wrapAnsiLine(line, maxWidth, continuationPrefix = "") {
  const width = Math.max(10, maxWidth);
  if (visibleLength(line) <= width) {
    return [line];
  }

  const tokens = splitAnsiTokens(line);
  const output = [];
  let current = "";
  let currentVisible = 0;
  let activeCodes = [];
  let isFirstLine = true;

  function flushLine() {
    output.push(activeCodes.length > 0 ? `${current}${RESET}` : current);
    isFirstLine = false;
    current = continuationPrefix + activeCodes.join("");
    currentVisible = visibleLength(continuationPrefix);
  }

  function appendWord(word) {
    if (word.length === 0) return;
    const prefixLimit = isFirstLine ? 0 : visibleLength(continuationPrefix);
    const available = Math.max(4, width - prefixLimit);

    if (currentVisible > prefixLimit && currentVisible + word.length > width) {
      flushLine();
    }

    let remaining = word;
    while (remaining.length > 0) {
      const spaceLeft = width - currentVisible;
      if (remaining.length <= spaceLeft) {
        current += remaining;
        currentVisible += remaining.length;
        break;
      }
      const chunkLen = Math.max(1, Math.min(spaceLeft, available));
      current += remaining.slice(0, chunkLen);
      currentVisible += chunkLen;
      remaining = remaining.slice(chunkLen);
      if (remaining.length > 0) {
        flushLine();
      }
    }
  }

  for (const token of tokens) {
    if (token.startsWith("\x1b[") && token.endsWith("m")) {
      current += token;
      if (token === RESET) {
        activeCodes = [];
      } else {
        activeCodes.push(token);
      }
      continue;
    }

    const parts = token.split(/(\s+)/);
    for (const part of parts) {
      if (part.length === 0) continue;
      if (/^\s+$/.test(part)) {
        const prefixLimit = isFirstLine ? 0 : visibleLength(continuationPrefix);
        if (currentVisible === prefixLimit) {
          continue;
        }
        if (currentVisible + part.length <= width) {
          current += part;
          currentVisible += part.length;
        } else {
          flushLine();
        }
      } else {
        appendWord(part);
      }
    }
  }

  if (current.length > 0 || output.length === 0) {
    output.push(activeCodes.length > 0 ? `${current}${RESET}` : current);
  }

  return output;
}

export function formatInline(text) {
  let result = String(text);

  // Protect inline code spans first using placeholders.
  const codeSpans = [];
  result = result.replace(/`([^`]+)`/g, (_match, code) => {
    const idx = codeSpans.length;
    codeSpans.push(`${BG_CODE}${FG_CYAN} ${code} ${RESET}`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Links: [text](url)
  result = result.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_match, label, url) => {
    return `${UNDERLINE}${FG_CYAN}${label}${RESET} ${DIM}(${url})${RESET}`;
  });

  // Bold: **text** or __text__
  result = result.replace(/\*\*([^*]+)\*\*/g, `${BOLD}$1${RESET}`);
  result = result.replace(/__([^_]+)__/g, `${BOLD}$1${RESET}`);

  // Strikethrough: ~~text~~
  result = result.replace(/~~([^~]+)~~/g, `${STRIKE}${DIM}$1${RESET}`);

  // Italic: *text*
  result = result.replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, `$1${ITALIC}$2${RESET}`);

  // Restore inline code spans.
  result = result.replace(/\u0000CODE(\d+)\u0000/g, (_match, idx) => codeSpans[Number(idx)]);

  return result;
}

function isTableSeparator(line) {
  return /^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
}

function parseTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function padVisible(text, targetWidth) {
  const len = visibleLength(text);
  if (len >= targetWidth) {
    return text;
  }
  return text + " ".repeat(targetWidth - len);
}

function renderTable(rows, maxWidth) {
  const parsedRows = rows.map((row) => parseTableRow(row).map((cell) => formatInline(cell)));
  const colCount = Math.max(...parsedRows.map((r) => r.length));
  const colWidths = Array.from({ length: colCount }, () => 3);

  for (const row of parsedRows) {
    for (let c = 0; c < colCount; c += 1) {
      const cell = row[c] ?? "";
      colWidths[c] = Math.max(colWidths[c], visibleLength(cell));
    }
  }

  // Constrain total table width to terminal width.
  const borderOverhead = colCount * 3 + 1;
  const availableForCells = Math.max(colCount * 4, maxWidth - borderOverhead);
  const totalCellWidth = colWidths.reduce((sum, w) => sum + w, 0);
  if (totalCellWidth > availableForCells) {
    const scale = availableForCells / totalCellWidth;
    for (let c = 0; c < colCount; c += 1) {
      colWidths[c] = Math.max(4, Math.floor(colWidths[c] * scale));
    }
  }

  const lines = [];
  const sep = `${FG_GRAY}├${colWidths.map((w) => "─".repeat(w + 2)).join("┼")}┤${RESET}`;
  const top = `${FG_GRAY}┌${colWidths.map((w) => "─".repeat(w + 2)).join("┬")}┐${RESET}`;
  const bottom = `${FG_GRAY}└${colWidths.map((w) => "─".repeat(w + 2)).join("┴")}┘${RESET}`;

  lines.push(top);

  parsedRows.forEach((row, rowIndex) => {
    const wrappedCols = Array.from({ length: colCount }, (_, c) => {
      const cell = row[c] ?? "";
      return wrapAnsiLine(cell, colWidths[c]);
    });
    const rowHeight = Math.max(...wrappedCols.map((w) => w.length));

    for (let lineIdx = 0; lineIdx < rowHeight; lineIdx += 1) {
      const cells = wrappedCols.map((colLines, c) => {
        const piece = colLines[lineIdx] ?? "";
        const formatted = rowIndex === 0 ? `${BOLD}${piece}${RESET}` : piece;
        return ` ${padVisible(formatted, colWidths[c])} `;
      });
      lines.push(`${FG_GRAY}│${RESET}${cells.join(`${FG_GRAY}│${RESET}`)}${FG_GRAY}│${RESET}`);
    }

    if (rowIndex === 0) {
      lines.push(sep);
    }
  });

  lines.push(bottom);
  return lines;
}

const ALERT_STYLES = {
  NOTE: { color: FG_CYAN, label: "NOTE" },
  TIP: { color: FG_GREEN, label: "TIP" },
  IMPORTANT: { color: FG_MAGENTA, label: "IMPORTANT" },
  WARNING: { color: FG_YELLOW, label: "WARNING" },
  CAUTION: { color: FG_RED, label: "CAUTION" },
};

export function renderMarkdown(content, options = {}) {
  const width = Math.max(20, options.width ?? 80);
  const rawLines = String(content ?? "").replace(/\r\n/g, "\n").split("\n");
  const out = [];

  let inCodeBlock = false;
  let activeAlert = null;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];

    // Fenced code blocks
    const fenceMatch = line.match(/^\s*```(.*)$/);
    if (fenceMatch) {
      if (!inCodeBlock) {
        inCodeBlock = true;
        activeAlert = null;
        const lang = fenceMatch[1].trim();
        const header = lang ? ` ${lang} ` : " code ";
        const ruleLen = Math.max(2, width - header.length - 3);
        out.push(`${FG_GRAY}╭─${RESET}${DIM}${FG_CYAN}${header}${RESET}${FG_GRAY}${"─".repeat(ruleLen)}${RESET}`);
      } else {
        inCodeBlock = false;
        out.push(`${FG_GRAY}╰${"─".repeat(Math.max(4, width - 2))}${RESET}`);
      }
      continue;
    }

    if (inCodeBlock) {
      const codePrefix = `${FG_GRAY}│ ${RESET}`;
      const wrapped = wrapAnsiLine(`${FG_WHITE}${line}${RESET}`, width - 2, "");
      for (const wLine of wrapped) {
        out.push(`${codePrefix}${wLine}`);
      }
      continue;
    }

    // Blank line resets active alert context.
    if (line.trim() === "") {
      activeAlert = null;
      out.push("");
      continue;
    }

    // GFM tables
    if (line.includes("|") && i + 1 < rawLines.length && isTableSeparator(rawLines[i + 1])) {
      activeAlert = null;
      const tableRows = [line];
      i += 2;
      while (i < rawLines.length && rawLines[i].includes("|") && rawLines[i].trim() !== "") {
        tableRows.push(rawLines[i]);
        i += 1;
      }
      i -= 1;
      out.push(...renderTable(tableRows, width));
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(line)) {
      activeAlert = null;
      out.push(`${FG_GRAY}${"─".repeat(width)}${RESET}`);
      continue;
    }

    // Headings
    const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      activeAlert = null;
      const level = headingMatch[1].length;
      const text = formatInline(headingMatch[2]);
      const color = level === 1 ? FG_CYAN : level === 2 ? FG_BLUE : FG_MAGENTA;
      const wrapped = wrapAnsiLine(`${BOLD}${color}${text}${RESET}`, width);
      out.push(...wrapped);
      if (level <= 2) {
        const underlineChar = level === 1 ? "═" : "─";
        const underlineLen = Math.min(width, Math.max(8, visibleLength(text)));
        out.push(`${FG_GRAY}${underlineChar.repeat(underlineLen)}${RESET}`);
      }
      continue;
    }

    // Blockquotes and GitHub Alerts
    const quoteMatch = line.match(/^\s*>\s?(.*)$/);
    if (quoteMatch) {
      const inner = quoteMatch[1];
      const alertMatch = inner.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i);
      if (alertMatch) {
        activeAlert = ALERT_STYLES[alertMatch[1].toUpperCase()];
        out.push(`${activeAlert.color}┃ ${BOLD}[${activeAlert.label}]${RESET}`);
        continue;
      }
      const barColor = activeAlert ? activeAlert.color : FG_GRAY;
      const prefix = `${barColor}┃ ${RESET}`;
      const wrapped = wrapAnsiLine(formatInline(inner), width - 2, "");
      for (const wLine of wrapped) {
        out.push(`${prefix}${wLine}`);
      }
      continue;
    }

    activeAlert = null;

    // Checklists
    const checkMatch = line.match(/^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/);
    if (checkMatch) {
      const indent = checkMatch[1];
      const checked = checkMatch[2].toLowerCase() === "x";
      const marker = checked ? `${FG_GREEN}☑${RESET}` : `${FG_GRAY}☐${RESET}`;
      const body = formatInline(checkMatch[3]);
      const firstLine = `${indent}${marker} ${body}`;
      const contPrefix = `${indent}  `;
      out.push(...wrapAnsiLine(firstLine, width, contPrefix));
      continue;
    }

    // Unordered lists
    const ulMatch = line.match(/^(\s*)[-*+]\s+(.*)$/);
    if (ulMatch) {
      const indent = ulMatch[1];
      const body = formatInline(ulMatch[2]);
      const firstLine = `${indent}${FG_CYAN}•${RESET} ${body}`;
      const contPrefix = `${indent}  `;
      out.push(...wrapAnsiLine(firstLine, width, contPrefix));
      continue;
    }

    // Ordered lists
    const olMatch = line.match(/^(\s*)(\d+)\.\s+(.*)$/);
    if (olMatch) {
      const indent = olMatch[1];
      const num = olMatch[2];
      const body = formatInline(olMatch[3]);
      const firstLine = `${indent}${FG_CYAN}${num}.${RESET} ${body}`;
      const contPrefix = `${indent}${" ".repeat(num.length + 2)}`;
      out.push(...wrapAnsiLine(firstLine, width, contPrefix));
      continue;
    }

    // Normal paragraph line
    out.push(...wrapAnsiLine(formatInline(line), width));
  }

  return out;
}
