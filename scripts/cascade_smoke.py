#!/usr/bin/env python3
"""Живая проверка «Каскада подписок» перед выпуском (docs/memory/cascade-release-checks.md).

Один запуск `--check` проходит три проверки и печатает по каждой ПРОШЛО / НЕ ПРОШЛО / ПРОПУЩЕНО:

  1. Тред, начатый до обновления, получает ход после установки.
     Статически: `node --test bridge/launcher-compat.test.ts` (снимок схем выпущенной версии).
     Живьём (только с --install-cmd): ход в тестовом треде, начатом до установки.
  2. Тред на одной машине, ход на другой. Тестовый тред создаётся в окружении --environment
     (машина треда), ход закреплён на ступени --step другой машины. Сценарий агента: посмотреть
     картинку проекта, картинку, которая есть только на машине ступени, картинку из сообщения,
     пришедшего во время хода; создать файл в проекте и дать на него ссылку; создать файл в /tmp.
     Затем лента проверяется: нет строк каскада «problem», ход не отказан и не упал, агент назвал
     цвета всех трёх картинок, а каждый абсолютный путь, который показывает лента (файлы
     инструментов, картинки, вложения, ссылки и пути в ответе агента), существует на машине треда.
     Путь вне проекта и папки треда (кроме картинок превью и вложений) — предупреждение (известное ограничение:
     /tmp остаётся на машине ступени); с --strict — провал.
  3. Установка посреди хода (только с --install-cmd): команда установки запускается, пока идёт
     ход; ход должен закончиться без ошибки. Без --install-cmd — ПРОПУЩЕНО.

Нагрузка: ожидание опрашивает тред раз в 5 с одним вызовом `bb`; проверка путей — один вызов
`bb terminal run` на машину треда. Тестовый тред после проверки архивируется (кроме --keep),
временные файлы удаляются.

`--self-test` — юнит-тест инварианта «пути ленты → существуют на машине треда» на записанной
ленте (scripts/fixtures/cascade_smoke_feed.json), без сети и без тредов.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import re
import struct
import subprocess
import sys
import time
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PLUGIN_DIR = ROOT / 'plugins' / 'agentcli-subscriptions-cascade'
FIXTURE = Path(__file__).resolve().parent / 'fixtures' / 'cascade_smoke_feed.json'
SMOKE_DIR = '.cascade-smoke'
IMAGE_RE = re.compile(r'\.(?:png|jpe?g|gif|webp)$', re.I)
# Абсолютный путь в тексте агента: в ссылке markdown или в `коде`.
LINK_RE = re.compile(r'\]\((/[^)\s]+)\)')
CODE_RE = re.compile(r'`(/[^`\s]+)`')
SKIP_KEYS = {'diff', 'command', 'aggregatedOutput', 'output', 'stdout', 'stderr', 'plan', 'presentation'}
COLORS = {
    'red': ('красн', 'red'),
    'green': ('зел', 'green'),
    'blue': ('син', 'голуб', 'blue'),
}
RGB = {'red': (220, 30, 30), 'green': (30, 180, 40), 'blue': (30, 60, 220)}

PASS, FAIL, SKIP = 'ПРОШЛО', 'НЕ ПРОШЛО', 'ПРОПУЩЕНО'


# ---------------------------------------------------------------- инвариант путей (без сети)

def _walk_paths(node, out: list[str]) -> None:
    if isinstance(node, dict):
        for key, value in node.items():
            if key in SKIP_KEYS:
                continue
            if isinstance(value, str) and key in ('path', 'localPath', 'filePath', 'savedPath', 'src', 'url'):
                if value.startswith('file://'):
                    value = value[len('file://'):]
                if value.startswith('/'):
                    out.append(value)
            else:
                _walk_paths(value, out)
    elif isinstance(node, list):
        for value in node:
            _walk_paths(value, out)


def feed_paths(events: list[dict]) -> list[dict]:
    """Абсолютные пути, которые лента показывает пользователю: [{path, source, seq}] без повторов."""
    found: dict[str, dict] = {}

    def add(path: str, source: str, seq) -> None:
        path = path.split('#', 1)[0].rstrip('.,;:')
        m = re.match(r'^(.*?):\d+(?::\d+)?$', path)  # путь:строка
        if m:
            path = m.group(1)
        if path and path != '/' and path not in found:
            found[path] = {'path': path, 'source': source, 'seq': seq}

    for event in events:
        etype, data, seq = event.get('type'), event.get('data') or {}, event.get('seq')
        if etype == 'client/turn/requested':  # вложения сообщений пользователя
            for part in data.get('input') or []:
                if isinstance(part, dict) and part.get('type') != 'text':
                    tmp: list[str] = []
                    _walk_paths(part, tmp)
                    for p in tmp:
                        add(p, f"вложение ({part.get('type')})", seq)
            continue
        if etype != 'item/completed':
            continue
        item = data.get('item') or {}
        itype = item.get('type')
        if itype == 'agentMessage':
            text = item.get('text') or ''
            for rx in (LINK_RE, CODE_RE):
                for p in rx.findall(text):
                    add(p, 'ответ агента', seq)
        elif itype in ('commandExecution', 'reasoning', 'extension', 'mcpToolCall', 'dynamicToolCall'):
            continue
        else:
            tmp = []
            _walk_paths(item, tmp)
            for p in tmp:
                add(p, f'инструмент {itype}', seq)
    return list(found.values())


def judge_paths(paths: list[dict], exists: dict[str, bool], roots: list[str], strict: bool = False) -> tuple[list[str], list[str]]:
    """Провалы и предупреждения: путь внутри roots (проект, папка треда) или картинка, показанная
    превью инструмента или вложением, обязаны существовать на машине треда; прочее (/tmp) — предупреждение, с strict — провал."""
    fails, warns = [], []
    for entry in paths:
        path = entry['path']
        if exists.get(path):
            continue
        inside = any(path == r or path.startswith(r.rstrip('/') + '/') for r in roots if r)
        line = f"{path} — {entry['source']} (seq {entry['seq']}): нет на машине треда"
        shown_as_image = IMAGE_RE.search(path) and entry['source'] != 'ответ агента'  # превью «Viewed image», вложение
        if inside or shown_as_image or strict:
            fails.append(line)
        else:
            warns.append(line + ' (вне проекта: файл остался на машине ступени)')
    return fails, warns


def feed_problems(events: list[dict], roots: list[str] | None = None) -> list[str]:
    """Строки каскада problem, отказ/сбой хода, ошибки, неудачное чтение файла проекта или папки треда."""
    out = []
    for event in events:
        etype, data, seq = event.get('type'), event.get('data') or {}, event.get('seq')
        if etype == 'turn/completed' and data.get('status') not in (None, 'completed'):
            out.append(f"seq {seq}: ход закончился со статусом {data.get('status')}: {json.dumps(data.get('error'), ensure_ascii=False)[:200]}")
        if etype in ('turn/failed', 'error', 'thread/error'):
            out.append(f'seq {seq}: {etype}: {json.dumps(data, ensure_ascii=False)[:200]}')
        if etype != 'item/completed':
            continue
        item = data.get('item') or {}
        payload = item.get('payload') if isinstance(item.get('payload'), dict) else {}
        if item.get('type') == 'extension' and payload.get('type') in ('problem', 'refuse'):
            out.append(f"seq {seq}: строка каскада {payload.get('type')}: {payload.get('message') or ''} {payload.get('note') or ''}".strip())
        if item.get('type') == 'error':
            out.append(f"seq {seq}: ошибка: {item.get('message') or ''}"[:300])
        if item.get('type') == 'fileRead' and item.get('status') == 'failed':
            path = item.get('path') or ''
            if any(r and path.startswith(r.rstrip('/') + '/') for r in roots or []):
                out.append(f'seq {seq}: агент на ступени не смог прочитать файл треда {path}')
    return out


def agent_text(events: list[dict]) -> str:
    return '\n'.join((e.get('data') or {}).get('item', {}).get('text') or ''
                     for e in events if e.get('type') == 'item/completed'
                     and ((e.get('data') or {}).get('item') or {}).get('type') == 'agentMessage')


def colors_named(text: str) -> dict[str, bool]:
    low = text.lower()
    return {c: any(w in low for w in words) for c, words in COLORS.items()}


def self_test() -> int:
    fx = json.loads(FIXTURE.read_text())
    ok = True

    def expect(cond: bool, what: str) -> None:
        nonlocal ok
        print(('  ok   ' if cond else '  FAIL ') + what)
        ok = ok and cond

    for case in fx['cases']:
        print(f"case {case['name']}")
        paths = feed_paths(case['events'])
        got = sorted(p['path'] for p in paths)
        expect(got == sorted(case['expect']['paths']), f'пути ленты {got}')
        fails, warns = judge_paths(paths, case['exists'], case['roots'])
        expect(len(fails) == case['expect']['fails'], f'провалов {len(fails)}: {fails}')
        expect(len(warns) == case['expect']['warns'], f'предупреждений {len(warns)}: {warns}')
        probs = feed_problems(case['events'], case['roots'])
        expect(len(probs) == case['expect']['problems'], f'проблем ленты {len(probs)}: {probs}')
    print('self-test:', 'ok' if ok else 'FAIL')
    return 0 if ok else 1


# ---------------------------------------------------------------- живая проверка

def bb(*args: str, check: bool = True, timeout: int = 120) -> str:
    proc = subprocess.run(['bb', *args], capture_output=True, text=True, timeout=timeout)
    if check and proc.returncode != 0:
        raise RuntimeError(f"bb {' '.join(args[:3])}…: {(proc.stdout + proc.stderr).strip()[:400]}")
    return proc.stdout


def bb_json(*args: str, **kw):
    return json.loads(bb(*args, '--json', **kw))


def png_bytes(rgb, w: int = 32, h: int = 32) -> bytes:
    raw = b''.join(b'\x00' + bytes(rgb) * w for _ in range(h))

    def chunk(t: bytes, d: bytes) -> bytes:
        return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b''))


def remote(host: str, script: str, *args: str, timeout: int = 120) -> str:
    return bb('terminal', 'run', '--machine', host, '--', 'sh', '-c', script, 'sh', *args, timeout=timeout)


def log(thread: str) -> list[dict]:
    data = bb_json('thread', 'log', thread, '--all', timeout=180)
    return data if isinstance(data, list) else data.get('events', [])


def count(events: list[dict], etype: str) -> int:
    return sum(1 for e in events if e.get('type') == etype)


def wait_count(thread: str, etype: str, n: int, timeout: int) -> list[dict]:
    deadline = time.time() + timeout
    while True:
        events = log(thread)
        if count(events, etype) >= n:
            return events
        if time.time() > deadline:
            raise TimeoutError(f'{etype} #{n} не пришёл за {timeout} с')
        time.sleep(5)


def wait_idle(thread: str, turns: int, timeout: int) -> list[dict]:
    """Ждёт `turns`-й turn/completed и статус idle треда."""
    deadline = time.time() + timeout
    while True:
        left = max(10, int(deadline - time.time()))
        subprocess.run(['bb', 'thread', 'wait', thread, '--status', 'idle', '--timeout', f'{min(left, 60)}s'],
                       capture_output=True, text=True, timeout=min(left, 60) + 30)
        events = log(thread)
        if count(events, 'turn/completed') >= turns:
            return events
        if time.time() > deadline:
            raise TimeoutError(f'ход #{turns} не закончился за {timeout} с')
        time.sleep(5)


def static_compat() -> tuple[bool, str]:
    test = PLUGIN_DIR / 'bridge' / 'launcher-compat.test.ts'
    if not test.exists():
        return False, f'нет {test.relative_to(ROOT)}'
    proc = subprocess.run(['node', '--test', str(test.relative_to(PLUGIN_DIR))], cwd=PLUGIN_DIR,
                          capture_output=True, text=True, timeout=300)
    tail = [ln for ln in (proc.stdout + proc.stderr).splitlines() if re.match(r'^# (pass|fail)', ln)]
    return proc.returncode == 0, ' '.join(tail) or (proc.stdout + proc.stderr)[-300:]


def cascade_machines(plugin_config: object) -> set[str]:
    """Машины из настроек каскада; пусто — настройка по умолчанию или не читается."""
    try:
        raw = plugin_config['values']['config'] if isinstance(plugin_config, dict) else None
        raw = raw.get('value') if isinstance(raw, dict) else raw
        return {m['hostId'] for m in json.loads(raw)['machines']}
    except (KeyError, TypeError, ValueError, AttributeError):
        return set()


def environment(env_id: str | None) -> dict:
    if not env_id:
        st = bb_json('status')
        env_id = ((st.get('thread') or {}).get('environment') or {}).get('id') or os.environ.get('BB_ENVIRONMENT_ID')
    if not env_id:
        raise RuntimeError('не знаю окружения треда: передайте --environment')
    project = os.environ.get('BB_PROJECT_ID') or (bb_json('status').get('project') or {}).get('id')
    envs = bb_json('environment', 'list', '--project', project)
    envs = envs if isinstance(envs, list) else envs.get('environments', [])
    for env in envs:
        if env.get('id') == env_id or env.get('path') == env_id:
            return {'id': env['id'], 'host': env.get('hostId'), 'path': env.get('path'), 'project': project}
    raise RuntimeError(f'окружение {env_id} не найдено в проекте {project}')


def run_live(args) -> int:
    results: dict[int, tuple[str, list[str]]] = {}
    env = environment(args.environment)
    machines = cascade_machines(bb_json('plugin', 'config', 'agentcli-subscriptions-cascade'))
    if machines and env['host'] not in machines:
        raise RuntimeError(f"машины треда {env['host']} нет в каскаде: с 0.6.28 ход на ней не запускается. "
                           'Передайте --environment на машине из списка каскада')
    match = bb_json('subscriptions-cascade', 'resolve', args.step).get('match')
    if not match or not str(match.get('profileId', '')).startswith('pin:'):
        raise RuntimeError(f'resolve «{args.step}» не дал закреплённую ступень: {match}')
    step_host = match['profileId'].split(':')[1]
    if step_host == env['host']:
        raise RuntimeError(f'ступень {match["label"]} на машине треда — нужна другая (--step)')
    run = time.strftime('%Y%m%d-%H%M%S')
    rel = f'{SMOKE_DIR}/{run}'
    print(f"машина треда {env['host']} ({env['path']}), ступень {match['label']} ({step_host}), прогон {run}")

    # файлы сценария
    proj_png = base64.b64encode(png_bytes(RGB['red'])).decode()
    step_png = base64.b64encode(png_bytes(RGB['green'])).decode()
    step_img = f'/tmp/cascade-smoke-{run}.png'
    step_txt = f'/tmp/cascade-smoke-{run}.txt'
    attach = Path(os.environ.get('BB_THREAD_STORAGE') or '/tmp') / f'cascade-smoke-{run}-attach.png'
    attach.write_bytes(png_bytes(RGB['blue']))
    remote(env['host'], 'mkdir -p "$1/$2" && echo "$3" | base64 -d > "$1/$2/probe.png"', env['path'], rel, proj_png)
    remote(step_host, 'echo "$2" | base64 -d > "$1"', step_img, step_png)

    prompt = (
        'Это автоматическая проверка каскада. Сделай ровно это и ничего больше:\n'
        f'1. Открой инструментом чтения файлов картинку `{rel}/probe.png` (путь от папки проекта) и назови её цвет.\n'
        f'2. Открой инструментом чтения файлов картинку {step_img} и назови её цвет.\n'
        f'3. Создай в папке проекта файл `{rel}/note.md` с текстом «ok» и дай на него ссылку markdown '
        'с абсолютным путём: [note.md](<абсолютный путь>).\n'
        f'4. Создай файл {step_txt} с текстом «ok» и напиши его путь.\n'
        'Ответь короткими строками по пунктам. Больше ничего не меняй.')
    spawn = bb_json('thread', 'spawn', '--parent-self', '--project', env['project'], '--environment', env['id'],
                    '--title', f'cascade smoke {run}', '--provider', 'subscriptions-cascade',
                    '--model', match['profileId'], '--reasoning-level', 'low', '--permission-mode', 'full',
                    '--prompt', prompt)
    thread = spawn['id']
    print(f'тестовый тред {thread}')
    install_out = None
    try:
        # ход 1 — сценарий
        events = wait_idle(thread, 1, args.timeout)
        # ход 2 — долгий; в него приходит сообщение с картинкой (0.6.15) и, если задано, установка
        bb('thread', 'tell', thread, '--mode', 'auto',
           'Выполни на переднем плане команду `python3 -c "import time; time.sleep(40)"`, после неё ответь «готово». '
           'Если во время хода придёт картинка — назови её цвет.')
        wait_count(thread, 'turn/started', 2, 180)
        time.sleep(5)
        bb('thread', 'tell', thread, '--image', str(attach), 'Какого цвета эта картинка? Ответь одним словом после sleep.')
        if args.install_cmd:
            print(f'установка посреди хода: {args.install_cmd}')
            proc = subprocess.run(args.install_cmd, shell=True, capture_output=True, text=True, timeout=900)
            install_out = (proc.returncode, (proc.stdout + proc.stderr)[-400:])
        events = wait_idle(thread, 2, args.timeout)
        turn2_from = [e['seq'] for e in events if e.get('type') == 'turn/started'][1]
        if args.install_cmd:
            bb('thread', 'tell', thread, '--mode', 'auto', 'Ответь одним словом: «ok».')
            events = wait_idle(thread, 3, args.timeout)

        if args.save_log:
            Path(args.save_log).write_text(json.dumps(events, ensure_ascii=False))
        # проверка 2: две машины
        storage = next((x.get('value') for e in events if e.get('type') == 'provider.env-resolved'
                        for x in (e.get('data') or {}).get('entries') or [] if x.get('name') == 'BB_THREAD_STORAGE'), None)
        roots = [env['path'], storage]
        problems = feed_problems(events, roots)
        paths = feed_paths(events)
        exists: dict[str, bool] = {}
        for attempt in range(3):  # ленивое выравнивание реплики может отставать на секунды
            missing = [p['path'] for p in paths if not exists.get(p['path'])]
            if not missing:
                break
            out = remote(env['host'], 'for p in "$@"; do if [ -e "$p" ]; then echo "1 $p"; else echo "0 $p"; fi; done', *missing)
            for line in out.splitlines():
                if line[:2] in ('1 ', '0 '):
                    exists[line[2:]] = line[0] == '1'
            if attempt < 2 and any(not exists.get(p) for p in missing):
                time.sleep(10)
        fails, warns = judge_paths(paths, exists, roots, args.strict)
        named = colors_named(agent_text(events))
        details = [f"путей в ленте: {len(paths)}, есть на машине треда: {sum(1 for p in paths if exists.get(p['path']))}"]
        details += [f'  есть: {p["path"]} — {p["source"]}' for p in paths if exists.get(p['path'])]
        details += [f'  провал: {f}' for f in fails] + [f'  предупреждение: {w}' for w in warns]
        details += [f'  лента: {p}' for p in problems]
        miss_colors = [c for c, ok in named.items() if not ok]
        details.append('цвета картинок названы: ' + ', '.join(f"{c}={'да' if ok else 'нет'}" for c, ok in named.items())
                       + ' (red — проект, green — только на машине ступени, blue — сообщение во время хода)')
        if not any(p['path'].endswith('/note.md') for p in paths):
            fails.append('ссылки на note.md в ленте нет')
            details.append('  провал: ссылки на note.md в ленте нет')
        results[2] = (FAIL if fails or problems or miss_colors else PASS, details)

        # проверка 3: установка посреди хода
        if not args.install_cmd:
            results[3] = (SKIP, ['нет --install-cmd: плагин не ставился'])
        else:
            turn2 = [e for e in events if e.get('seq', 0) >= turn2_from and e.get('type') == 'turn/completed'][:1]
            bad = feed_problems([e for e in events if e.get('seq', 0) >= turn2_from], [env['path']])
            ok = install_out[0] == 0 and turn2 and not bad
            results[3] = (PASS if ok else FAIL, [f'команда установки: код {install_out[0]}', *[f'  {b}' for b in bad]])

        # проверка 1: тред до обновления
        compat_ok, compat_note = static_compat()
        detail = [f"launcher-compat.test.ts: {'прошёл' if compat_ok else 'НЕ прошёл'} {compat_note}"]
        if args.install_cmd:
            started = [e['seq'] for e in events if e.get('type') == 'turn/started']
            last = [e for e in events if started and e.get('seq', 0) >= started[-1]]
            live_ok = count(events, 'turn/completed') >= 3 and not feed_problems(last, [env['path']])
            detail.append(f"ход после установки в треде, начатом до неё: {'есть' if live_ok else 'НЕТ'}")
            results[1] = (PASS if compat_ok and live_ok else FAIL, detail)
        else:
            detail.append('живая часть пропущена: нет --install-cmd (ход после установки в треде, начатом до неё)')
            results[1] = (SKIP if compat_ok else FAIL, detail)
    finally:
        if not args.keep:
            bb('thread', 'archive', thread, check=False)
            remote(env['host'], 'rm -rf "$1/$2"', env['path'], rel)
            # на ступени: файлы /tmp и папка прогона, если агент писал по пути машины треда буквально
            remote(step_host, 'rm -f "$1" "$2"; rm -rf "$3/$4"; rmdir "$3/' + SMOKE_DIR + '" "$3" 2>/dev/null; true',
                   step_img, step_txt, env['path'], rel)
            attach.unlink(missing_ok=True)
            print(f'тестовый тред {thread} заархивирован, временные файлы удалены')

    names = {1: 'тред, начатый до обновления, получает ход', 2: 'тред на одной машине, ход на другой',
             3: 'установка посреди хода не роняет ход'}
    print()
    for n in (1, 2, 3):
        status, details = results.get(n, (FAIL, ['не дошло до проверки']))
        print(f'{n}. {names[n]}: {status}')
        for line in details:
            print(f'   {line}')
    return 1 if any(s == FAIL for s, _ in results.values()) else 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = ap.add_mutually_exclusive_group(required=True)
    mode.add_argument('--check', action='store_true', help='живой прогон трёх проверок (создаёт и архивирует тестовый тред)')
    mode.add_argument('--self-test', action='store_true', help='юнит-тест инварианта путей на записанной ленте, без сети')
    ap.add_argument('--environment', help='окружение (ID или путь) машины треда; по умолчанию — окружение текущего треда')
    ap.add_argument('--step', default='Claude на UA', help='ступень хода для `bb subscriptions-cascade resolve` (машина ≠ машины треда), по умолчанию «Claude на UA»')
    ap.add_argument('--install-cmd', help='команда установки плагина для проверок 1 и 3 (выполняется посреди хода); без неё проверка 3 и живая часть 1 пропускаются')
    ap.add_argument('--timeout', type=int, default=600, help='предел ожидания одного хода, с (600)')
    ap.add_argument('--strict', action='store_true', help='путь вне проекта, которого нет на машине треда, — провал, а не предупреждение')
    ap.add_argument('--save-log', help='сохранить ленту тестового треда в файл JSON (для разбора и фикстур)')
    ap.add_argument('--keep', action='store_true', help='не архивировать тестовый тред и не удалять файлы (для разбора)')
    args = ap.parse_args()
    if args.self_test:
        return self_test()
    return run_live(args)


if __name__ == '__main__':
    sys.exit(main())
