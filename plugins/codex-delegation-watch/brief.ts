// Проверка задания Codex-ребёнка (0.4.0). Чистые функции, без вызовов BB.
//
// Механическая и терпимая к формату: ищем цель (`/goal …` первой строкой
// сообщения или заголовок «Цель»), разделы «Контекст», «Допущения»/«Границы»
// и «Критерии приёмки» по заголовкам (рус/англ, регистр и «ё» не важны):
// `## Контекст`, `**Контекст**`, `Контекст:`, `1. Контекст (что есть):`.
// У раздела должно быть содержание — текст после двоеточия или строки ниже.
// Свой код, а не импорт из каскада: плагины не связаны сборкой.

export type BriefPart = "goal" | "context" | "limits" | "acceptance";
type Section = Exclude<BriefPart, "goal"> | "goalHeading";

/** Короче — поручение мелкое, полное задание для него не требуется. */
export const SHORT_BRIEF_CHARS = 300;

export const PART_NAMES: Record<BriefPart, string> = {
  goal: "цели (`/goal …` первой строкой)",
  context: "контекста",
  limits: "допущений и границ",
  acceptance: "критериев приёмки",
};

const TEMPLATE: Record<BriefPart, string> = {
  goal: "/goal <результат одной фразой>; готово, когда <проверяемое условие>",
  context: "## Контекст\n- файлы, ветка, что уже известно или исключено",
  limits:
    "## Допущения\n- что я предполагаю и не проверил; если не так — остановись и скажи\n" +
    "## Границы\n- что не трогать; отход от способа, новая зависимость, заглушка или отключённый тест — только после согласования со мной",
  acceptance: "## Критерии приёмки\n- [ ] <команда или проверка> → <ожидаемый результат>",
};

/** Названия разделов после нормализации; длинные раньше коротких. */
const HEADINGS: Record<Section, readonly string[]> = {
  goalHeading: ["цель", "goal", "objective"],
  context: ["контекст", "исходные данные", "context", "background"],
  limits: [
    "допущения", "предположения", "границы", "ограничения", "не трогать", "запреты", "вне задачи",
    "assumptions", "constraints", "boundaries", "out of scope", "non-goals", "guardrails",
  ],
  acceptance: [
    "критерии приемки", "критерии готовности", "критерии", "приемка", "готово, когда", "готово когда",
    "acceptance criteria", "definition of done", "acceptance", "done when",
  ],
};

const normalize = (s: string) => s.toLowerCase().replace(/ё/gu, "е").replace(/\s+/gu, " ").trim();

/** Служебные строки BB, которые не относятся к заданию. */
const SERVICE_LINE = /^\s*\[(?:bb message from [^\]]*|bb-[a-z-]+:[^\]]*)\]\s*$/iu;

/** Строка как заголовок раздела или null. Обычная строка — заголовок, только если после названия двоеточие/тире или больше ничего. */
export function headingOf(line: string): { section: Section; rest: string } | null {
  const raw = line.trim();
  if (!raw) return null;
  const markdown = /^#{1,6}\s/u.test(raw);
  let s = raw.replace(/^#{1,6}\s+/u, "").replace(/^(?:\d+[.)]|[-*])\s+/u, "");
  const bold = /^(\*\*|__)/u.test(s);
  s = normalize(s.replace(/^(\*\*|__)\s*/u, ""));
  for (const section of Object.keys(HEADINGS) as Section[]) {
    for (const name of HEADINGS[section]) {
      if (!s.startsWith(name)) continue;
      let tail = s.slice(name.length);
      if (tail !== "" && !/^[\s:：—–(*_/]/u.test(tail)) continue; // «планы» — не «план»
      tail = tail.replace(/^\s*\([^)]*\)/u, "").replace(/^\s*\/[^:：—–*]*/u, ""); // «Допущения / границы:»
      const closed = bold ? tail.replace(/^\s*(\*\*|__)/u, "") : tail;
      const t = closed.replace(/^\s+/u, "");
      if (/^[:：—–]/u.test(t)) return { section, rest: t.slice(1).replace(/^[\s*_]+/u, "").trim() };
      if (markdown) return { section, rest: "" };
      if (bold) return { section, rest: closed !== tail ? t.trim() : "" };
      if (t === "") return { section, rest: "" };
    }
  }
  return null;
}

const firstLine = (text: string) => text.split(/\r?\n/u).find((l) => l.trim() !== "" && !SERVICE_LINE.test(l));

export interface BriefCheck {
  /** Длина задания без служебных строк. */
  length: number;
  short: boolean;
  missing: BriefPart[];
}

/** Проверка задания из одного или нескольких сообщений (родитель мог дописать задание вторым). */
export function checkBrief(messages: readonly string[]): BriefCheck {
  const texts = messages.map((m) => m.split(/\r?\n/u).filter((l) => !SERVICE_LINE.test(l)).join("\n").trim()).filter(Boolean);
  const length = texts.join("\n").length;
  const found = new Map<Section, boolean>();
  for (const text of texts) {
    let current: Section | null = null;
    for (const line of text.split(/\r?\n/u)) {
      const h = headingOf(line);
      if (h) {
        current = h.section;
        found.set(h.section, (found.get(h.section) ?? false) || h.rest !== "");
        continue;
      }
      if (/^\s*#{1,6}\s+\S/u.test(line)) { current = null; continue; }
      if (current && line.trim() !== "") found.set(current, true);
    }
  }
  const goal = texts.some((t) => /^\s*\/goal\s+\S/iu.test(firstLine(t) ?? "")) || found.get("goalHeading") === true;
  const missing: BriefPart[] = [];
  if (!goal) missing.push("goal");
  for (const part of ["context", "limits", "acceptance"] as const) if (found.get(part) !== true) missing.push(part);
  return { length, short: length < SHORT_BRIEF_CHARS, missing };
}

/** Сообщение родителю о слабом задании (без префикса «[Надзор Codex]» — его добавляет отправка). */
export function weakBriefText(missing: readonly BriefPart[], title: string, threadId: string): string {
  return [
    `Задание слабое: нет ${missing.map((p) => PART_NAMES[p]).join(", ")} — тред «${title}» (@thread:${threadId}). ` +
      `Допиши ребёнку (bb thread tell ${threadId}):`,
    "",
    ...missing.map((p) => TEMPLATE[p]),
    "",
    "Порядок — навык codex-delegation.",
  ].join("\n");
}

/** Текст запроса из события `client/turn/requested`; автоповтор и сообщения самого надзора не считаются. */
export function requestTexts(rows: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null || Reflect.get(row, "type") !== "client/turn/requested") continue;
    const data: unknown = Reflect.get(row, "data");
    if (typeof data !== "object" || data === null) continue;
    if (typeof Reflect.get(data, "retryOfRequestId") === "string") continue;
    const input: unknown = Reflect.get(data, "input");
    const text = (Array.isArray(input) ? input : [])
      .filter((i: unknown) => typeof i === "object" && i !== null && Reflect.get(i, "type") === "text")
      .map((i: object) => String(Reflect.get(i, "text") ?? ""))
      .join("\n")
      .trim();
    if (!text || /^\s*(?:please\s+)?continue[.!]?\s*$/iu.test(text) || /^\s*\[Надзор Codex\]/u.test(text)) continue;
    out.push(text);
  }
  return out;
}
