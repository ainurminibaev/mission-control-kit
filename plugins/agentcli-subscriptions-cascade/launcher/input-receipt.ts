const marker = /\[\[bb-cascade-input:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\]\]/u;

export function inputReceiptItem(receipt: string) {
  return { type: 'text', text: `[[bb-cascade-input:${receipt}]]` };
}

/**
 * 0.4.21: метки ищутся по всему тексту, а не только в конце. Штатный мост BB 0.50.1
 * склеивает элементы ввода Claude через LF, в одном вводе бывает несколько меток
 * (текущее сообщение и блок недоставленных), а сообщение с картинкой приходит
 * массивом блоков content. Каждая найденная метка вырезается и подтверждается.
 */
const anyMarker = new RegExp(`(?:\\r?\\n| )?${marker.source}`, 'gu');
const codexMarker = new RegExp(`^${marker.source}$`, 'u');

/**
 * Запись в stdin подтверждается одной квитанцией (кадр `D` агента несёт один UUID).
 * Остальные квитанции того же ввода подтверждаются вместе с ней.
 */
const grouped = new Map<string, string[]>();

function carrier(receipts: string[]): string | undefined {
  if (receipts.length === 0) return undefined;
  const primary = receipts[receipts.length - 1]!;
  if (receipts.length > 1) grouped.set(primary, [...new Set(receipts)]);
  return primary;
}

/** Все квитанции, которые подтверждает запись с этой квитанцией. */
export function expandReceipt(receipt: string): string[] {
  const all = grouped.get(receipt);
  grouped.delete(receipt);
  return all ?? [receipt];
}

function strip(text: string, receipts: string[]): string {
  return text.replace(anyMarker, (_whole, id: string) => { receipts.push(id); return ''; });
}

export function claudeInputReceipt(message: Record<string, unknown>, line: string) {
  const user = message.message as { content?: unknown } | undefined;
  const content = user?.content;
  const receipts: string[] = [];
  let next: unknown;
  if (typeof content === 'string') next = strip(content, receipts);
  else if (Array.isArray(content)) {
    next = content.map(block => {
      const b = block as { type?: unknown; text?: unknown } | null;
      return b && b.type === 'text' && typeof b.text === 'string' ? { ...b, text: strip(b.text, receipts) } : block;
    }).filter(block => {
      const b = block as { type?: unknown; text?: unknown } | null;
      return !(b && b.type === 'text' && b.text === '');
    });
  } else return { line };
  const receipt = carrier(receipts);
  if (!receipt) return { line };
  return { line: JSON.stringify({ ...message, message: { ...user, content: next } }), receipt };
}

/** The native Codex bridge passes each marker as a separate app-server input item. */
export function codexInputReceipt(params: Record<string, unknown>) {
  if (!Array.isArray(params.input)) return null;
  const receipts: string[] = [];
  const input = (params.input as ({ type?: string; text?: string } | null)[]).filter(item => {
    const match = item?.type === 'text' && typeof item.text === 'string' ? codexMarker.exec(item.text) : null;
    if (match) receipts.push(match[1]!);
    return !match;
  });
  const receipt = carrier(receipts);
  return receipt ? { receipt, input: input as unknown[] } : null;
}
