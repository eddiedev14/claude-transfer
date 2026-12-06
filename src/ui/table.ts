export interface TableOptions {
  indent?: string;
  gap?: string;
  /** Applied to each cell after padding is computed (colors). Receives row index, column and the plain text. */
  style?: (row: number, column: number, text: string) => string;
}

/** Plain-text table with aligned columns. Cells must not contain ANSI codes or wide characters. */
export function renderTable(rows: readonly (readonly string[])[], options: TableOptions = {}): string {
  const indent = options.indent ?? '  ';
  const gap = options.gap ?? '  ';
  const style = options.style ?? ((_row: number, _column: number, text: string) => text);
  const widths: number[] = [];
  for (const row of rows) row.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, cell.length)));
  return rows
    .map((row, r) => {
      const last = row.length - 1;
      const cells = row.map((cell, i) => {
        const pad = i === last ? '' : ' '.repeat((widths[i] ?? 0) - cell.length);
        return `${style(r, i, cell)}${pad}`;
      });
      return `${indent}${cells.join(gap)}`.trimEnd();
    })
    .join('\n');
}
