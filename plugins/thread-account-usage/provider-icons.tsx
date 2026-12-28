// Both Antigravity CLI providers get the Antigravity arc with a small corner
// badge: «EN» — the CLI straight to Google (acp-antigravity-acp, «Прямой
// Gemini»), «RU» — through the antig.ru gateway (acp-gemini-antig, «Русский
// Gemini»). BB lets any plugin draw a provider's mark
// (app.slots.experimental_providerIcon), so provider-acp stays untouched.
// Monochrome: currentColor only; the letters are cut out of a solid badge.
import { useId, type ComponentType } from 'react';

const ARC = 'M14.1452 14.6818C14.9937 15.3182 16.2664 14.894 15.0997 13.7273C11.5998 10.3333 12.3421 1 7.99366 1C3.64518 1 4.3876 10.3333 0.887603 13.7273C-0.385123 15 0.993664 15.3182 1.84215 14.6818C5.13002 12.4545 4.9179 8.5303 7.99366 8.5303C11.0694 8.5303 10.8573 12.4545 14.1452 14.6818Z';

function BadgedArc({ label, className }: { label: string; className?: string }) {
  const id = useId().replace(/:/g, '');
  return <svg className={className} width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <mask id={`arc-${id}`} maskUnits="userSpaceOnUse" x="0" y="0" width="16" height="16">
      <rect width="16" height="16" fill="white" />
      <rect x="6.2" y="8.4" width="10.8" height="8.6" rx="2.4" fill="black" />
    </mask>
    <mask id={`badge-${id}`} maskUnits="userSpaceOnUse" x="0" y="0" width="16" height="16">
      <rect width="16" height="16" fill="white" />
      <text x="11.6" y="14.75" textAnchor="middle" fontFamily="system-ui,-apple-system,'Segoe UI',sans-serif" fontSize="5.4" fontWeight="800" letterSpacing="-0.2" fill="black">{label}</text>
    </mask>
    <path d={ARC} fill="currentColor" mask={`url(#arc-${id})`} />
    <rect x="7.2" y="9.4" width="8.8" height="6.6" rx="1.7" fill="currentColor" mask={`url(#badge-${id})`} />
  </svg>;
}

export const DirectGeminiIcon = ({ className }: { className?: string }) => <BadgedArc label="EN" className={className} />;
export const RussianGeminiIcon = ({ className }: { className?: string }) => <BadgedArc label="RU" className={className} />;

/** Provider ids drawn inline by this plugin, here and in BB's provider pickers. */
export const inlineMarks: Record<string, ComponentType<{ className?: string }>> = {
  'acp-antigravity-acp': DirectGeminiIcon,
  'acp-gemini-antig': RussianGeminiIcon,
};

/**
 * VClaude (0.3.2): своя простая отметка — «V» шлюза с точкой, не логотип сервиса
 * (официального SVG нет). Монохром, currentColor.
 */
export const VClaudeIcon = ({ className }: { className?: string }) =>
  <svg className={className} width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <path d="M1.2 2.6h3.4L8 11.1l3.4-8.5h3.4L9.7 14.4H6.3Z" fill="currentColor" />
    <circle cx="8" cy="3.6" r="1.6" fill="currentColor" />
  </svg>;

/** Знаки OpenAI и Gemini — те же, что BB рисует у своих провайдеров. */
const OPENAI_MARK = 'M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.8956zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z';
const GEMINI_MARK = 'M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81';
const SMALL_F = 'M15.6 23.2V12.8h7.6M15.6 18h6';

/** Freehand: крупный знак семейства моделей и маленькая зелёная «F» в углу; читается в 16px. */
function FreehandMark({ mark, label, className }: { mark: string; label: string; className?: string }) {
  const id = `fh-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return <svg className={className} width="16" height="16" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" role="img" aria-label={label}>
    <mask id={id} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
      <rect width="24" height="24" fill="white" />
      <path d={SMALL_F} fill="none" stroke="black" strokeWidth="6.4" strokeLinejoin="round" strokeLinecap="round" />
    </mask>
    <g mask={`url(#${id})`}><path d={mark} transform="scale(.86)" fill="currentColor" fillRule="evenodd" /></g>
    <path d={SMALL_F} fill="none" stroke="#10B981" strokeWidth="2.9" strokeLinejoin="round" />
  </svg>;
}
export const FreehandCodexIcon = ({ className }: { className?: string }) => <FreehandMark mark={OPENAI_MARK} label="Freehand Codex" className={className} />;
export const FreehandGeminiIcon = ({ className }: { className?: string }) => <FreehandMark mark={GEMINI_MARK} label="Freehand Gemini" className={className} />;

/** Marks not registered as provider icons here: VClaude is not a BB provider, Freehand's are registered by freehand-icons. */
export const accountMarks: Record<string, ComponentType<{ className?: string }>> = { vclaude: VClaudeIcon,
  'acp-freehand-codex': FreehandCodexIcon, 'acp-freehand-gemini': FreehandGeminiIcon };
export const markOf = (id: string) => inlineMarks[id] ?? accountMarks[id];

/** A provider's mark: inline for the ids above, else BB's masked logo asset. */
export function ProviderMark({ providerId, src, className }: { providerId: string; src?: string | null; className?: string }) {
  const Mark = markOf(providerId);
  if (Mark) return <span className={`tau-agent-logo-inline ${className ?? ''}`} aria-hidden="true"><Mark /></span>;
  if (!src) return null;
  const url = `url("${src.replace(/"/g, '%22')}")`;
  return <span className={`tau-agent-logo ${className ?? ''}`} aria-hidden="true" style={{ WebkitMaskImage: url, maskImage: url }} />;
}
