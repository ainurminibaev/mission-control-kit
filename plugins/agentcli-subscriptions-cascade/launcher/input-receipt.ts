const marker = /\[\[bb-cascade-input:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\]\]/u;

export function inputReceiptItem(receipt: string) {
  return { type: 'text', text: `[[bb-cascade-input:${receipt}]]` };
}

/** BB 0.50.1 joins Claude prompt items with LF. Also accept a space from older bridges. */
const claudeMarker = new RegExp(`(?:\\r?\\n| )${marker.source}$`, 'u');
const codexMarker = new RegExp(`^${marker.source}$`, 'u');

export function claudeInputReceipt(message: Record<string, unknown>, line: string) {
  const user = message.message as { content?: unknown } | undefined;
  const content = user?.content;
  if (typeof content !== 'string') return { line };
  const match = claudeMarker.exec(content);
  if (!match) return { line };
  return {
    line: JSON.stringify({ ...message, message: { ...user, content: content.slice(0, match.index) } }),
    receipt: match[1],
  };
}

/** The native Codex bridge passes the marker as a separate app-server input item. */
export function codexInputReceipt(params: Record<string, unknown>) {
  if (!Array.isArray(params.input)) return null;
  const items = params.input as ({ type?: string; text?: string } | null)[];
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    const match = item?.type === 'text' && typeof item.text === 'string' ? codexMarker.exec(item.text) : null;
    if (match) return { receipt: match[1], input: [...items.slice(0, index), ...items.slice(index + 1)] as unknown[] };
  }
  return null;
}
