"""Pack once, cross-check npm's reports, then gate the real bytes."""
import base64
import hashlib
import json
from pathlib import Path
import subprocess
import sys

sys.path.insert(0, str(Path('.github/scripts').resolve()))
from pack_gate import validate


def require(ok, message):
    if not ok:
        raise SystemExit(message)


manifest = json.loads(Path('package.json').read_text())
lock = json.loads(Path('package-lock.json').read_text())
name, version = manifest['name'], manifest['version']
require(name == '@wuzicangjie/dsh-a2a', 'Unexpected package name')
require(manifest['repository']['url'] == 'git+https://github.com/WUZICANGJIE/dsh-a2a.git', 'Wrong repository')
require(not any(manifest.get(k) for k in ('dependencies', 'optionalDependencies', 'peerDependencies')), 'Runtime dependencies')
require(manifest['engines'].get('dsh') == '>=0.4.0-rc.1', 'Expected a DSH 0.4 minimum without an upper bound')
for record in [lock, lock['packages']['']]:
    require((record['name'], record['version']) == (name, version), 'Lock mismatch')
require(f"name: '{name}'" in Path(manifest['dsh']['bundle']['patch']).read_text(), 'Wrong Cordis mount')
require(name in Path('client.js').read_text(), 'Missing client module id')
for value in manifest['exports'].values():
    for lang in ('en','zh'):
        require(Path(value.replace('*', lang)).is_file(), 'Missing export: ' + value)

out = Path('.release')
out.mkdir(exist_ok=True)


def pack(*args):
    data = json.loads(subprocess.check_output(['npm','pack','--ignore-scripts','--json',
                                             '--pack-destination', str(out), *args]))
    records = data if isinstance(data,list) else list(data.values())
    require(len(records)==1 and isinstance(records[0], dict), 'Expected one npm record')
    record = records[0]
    require((record['name'],record['version'])==(name,version),'Unexpected pack identity')
    return record


dry = pack('--dry-run')
real = pack()
require(dry['files']==real['files'],'Dry-run and real package differ')
path = out / real['filename']
summary = validate('.',path,'v'+version)
require(sorted(f['path'] for f in real['files'])==summary['files'], 'Inventory mismatch')
sri = 'sha512-'+base64.b64encode(hashlib.sha512(path.read_bytes()).digest()).decode()
require(sri == real['integrity'], 'SRI mismatch')
print(json.dumps(summary,indent=2))
