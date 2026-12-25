from pathlib import Path
import runpy
import sys

if __name__ == '__main__':
    windows = Path(__file__).resolve().parents[1] / 'deploy/orgalpha-v2/windows'
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(windows))
    runpy.run_path(str(windows / 'build.py'), run_name='__main__')
