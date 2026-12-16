"""Windows terminal smoke: py scripts/smoke-conpty.py (requires pywinpty)."""
import json
from pathlib import Path
from queue import Empty, Queue
import re
import shutil
from subprocess import check_output
from tempfile import TemporaryDirectory
from threading import Thread
from time import monotonic, sleep

from winpty import Backend, PtyProcess

NODE = shutil.which('node')
assert NODE, 'Node.js must be on PATH'
ROOT = Path(__file__).resolve().parents[1]
SGR = re.compile(r'\x1b\[[0-9;]*m')


def smoke(work, tui):
    config = work / 'config.json'
    config.write_text('{}', encoding='utf-8')
    command = ['chat'] if tui else ['run', 'create a hello file']
    child = PtyProcess.spawn(
        [NODE, 'src/cli.ts', *command, '--script', 'examples/demo.script.json',
         '--config', str(config), '--cwd', str(work)],
        cwd=str(ROOT), dimensions=(25, 100), backend=Backend.ConPTY)
    chunks = Queue()
    transcript = ''
    cursor = 0

    def read():
        try:
            while True:
                chunks.put(child.read(8192))
        except (EOFError, OSError):
            chunks.put(None)

    Thread(target=read, daemon=True).start()

    def expect(pattern, raw=False):
        nonlocal transcript, cursor
        deadline = monotonic() + 15
        while monotonic() < deadline:
            tail = transcript[cursor:]
            match = re.search(pattern, tail if raw else SGR.sub('', tail))
            if match:
                # Drop the observed chunk. Later input or resize triggers fresh output.
                cursor = len(transcript)
                return
            try:
                chunk = chunks.get(timeout=max(0, deadline - monotonic()))
            except Empty:
                break
            if chunk is None:
                break
            transcript += chunk
        raise AssertionError(f'missing {pattern!r} in {transcript[-2000:]!r}')

    try:
        if tui:
            expect(r'Start a conversation')
            child.write('create a hello file\r')
        for tool in ('file_system', 'run_shell'):
            expect(rf'(?is)allow {tool}.*?\(1/2/3\)')
            child.write('1' if tui else '1\r')
        expect(r'Created hello\.txt')
        if tui:
            child.setwinsize(18, 68)
            expect(r'\x1b\[17;\d+H', raw=True)
            child.write('/exit\r')
            # ConPTY translates screen switches; check restored cursor, not the original escape sequence.
            expect(r'(?s)\x1b\[H\x1b\[K.*\x1b\[H\x1b\[\?25h', raw=True)
        deadline = monotonic() + 15
        while child.isalive() and monotonic() < deadline:
            sleep(0.05)
        assert not child.isalive(), 'CLI did not exit'
        assert child.exitstatus == 0, child.exitstatus
        assert (work / 'hello.txt').read_text(encoding='utf-8') == 'hello world!'
        log = check_output(
            [NODE, 'src/cli.ts', 'log', '--json', '--config', str(config), '--cwd', str(work)], cwd=ROOT, timeout=15)
        events = json.loads(log)
        assert events[-1]['payload']['reason'] == 'done'
        results = [e['payload'] for e in events if e['type'] == 'tool/result']
        assert [p['name'] for p in results] == ['file_system', 'load_capabilities', 'run_shell']
        assert all(not p['is_error'] for p in results)
        assert [p['meta'].get('approval') for p in results] == ['allowed', None, 'allowed']
    finally:
        child.close(force=True)


with TemporaryDirectory(prefix='yash-conpty-') as tmp:
    for mode in ('line', 'tui'):
        work = Path(tmp) / mode
        work.mkdir()
        smoke(work, mode == 'tui')
        print(f'ConPTY smoke passed: {mode}', flush=True)
