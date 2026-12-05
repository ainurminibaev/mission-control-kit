#!/usr/bin/env python3
"""Run the same memory defaults implementation that BB deploys to execution hosts."""
from pathlib import Path
import runpy

if __name__ == '__main__':
    runpy.run_path(str(Path(__file__).resolve().parents[1] /
                       'plugins/agent-memory-rollout/defaults.py'), run_name='__main__')
