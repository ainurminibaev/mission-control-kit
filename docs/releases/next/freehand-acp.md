# Freehand ACP (`freehand-acp-shim`, `freehand-web`, `context-mode` и скиллы)

Устанавливает на машину-исполнитель (и сервер BB) Microsoft Freehand из закреплённого коммита `51617ce7b2dd50bf6e340a920ecb166b28b30683` (с поддержкой `freehand acp`) и полный комплект «неурезанного» Freehand:

1. `~/.local/bin/freehand-acp-shim` (`v0.3.0`):
   - отдельные селекторы **Model** и **Reasoning (`thought_level`: Low / Medium / High / Extra)** как для Codex (`gpt-6.2-astra` и др.), так и для Gemini (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen` с автоматическим маппингом на `gemini-4-*-<effort>` в CLIProxyAPI);
   - чтение локального `~/.freehand/agent.env` (`0600`, прокси-переменные из `~/.codex/.env`, без секретов в Git и общих настройках BB).
2. `~/.local/bin/freehand-web` (`v0.2.0`):
   - `freehand-web search` — быстрый Google Search Grounding через локальный CLIProxyAPI (`/v1beta/models/gemini-3-flash:generateContent`, `--deep` → `gemini-4-neon`) с параллельным резолвом ссылок; на машинах без локального CLIProxyAPI (например, iTAB BI) автоматически релеится через `bb terminal run --machine Tru`, с fallback на DDG Lite;
   - `freehand-web fetch` — умное чтение страниц (direct → Jina Reader → Google Search fallback);
   - `freehand-web image` — нативная генерация и редактирование картинок через Gemini (`gemini-nano-banana-3` / `gemini-3.1-flash-image` на подписке Antigravity).
3. `~/.freehand/config.json` (`0600`) — `bash_timeout_s: 180` и `context-mode` MCP в режиме `"persistent": true` (если `context-mode` установлен на машине; пользовательские ключи сохраняются).
4. `~/.freehand/AGENTS.md` и `~/.freehand/skills/` (`web-search`, `context-mode` + симлинки на локальные `telegram-cli` и `security-audit`, если есть на машине).

## Проверка и применение

```bash
python3 plugins/freehand-acp/install.py --apply
python3 plugins/freehand-acp/install.py --check
freehand-acp-shim --check
freehand-web check
python3 -m unittest discover -s plugins/freehand-acp/tests -v
```
