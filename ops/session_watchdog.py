#!/usr/bin/env python3
"""One read-only SSH sample and, if needed, one idempotent Pi Web wake per tick."""
import argparse
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
import urllib.request

from watchdog_events import evaluate

HOME = Path.home()
PORTS = {'prod': 30142, 'staging': 30141}

# Run with python3 -IB - on the configured host. No environment, shell text,
# metrics, failure strings or training logs are exported from the remote node.
READER = '''
import json, time, datetime
from pathlib import Path
base = Path(settings['source'])
def read(path):
    with path.open('rb') as f:
        return json.loads(f.read(262145))
result = {'lanes': {}, 'dashboard_time': 0}
try:
    d = read(base/'progress.json')
    result['dashboard_time'] = datetime.datetime.fromisoformat(d['time_utc']).timestamp()
except Exception:
    pass
for lane in settings['lanes']:
    try:
        row = read(base/lane/'state.json')
        clean = {k: row.get(k) for k in ('phase','ids','status','active','started','time','verified_ckpt','last_step')}
        completed = row.get('completed')
        clean['completed'] = [{'table': x.get('table'), 'verified_step': x.get('verified_step')}
                              for x in completed if isinstance(x, dict)] if isinstance(completed, list) else []
        # Terminal state can precede the first training step.
        if clean['status'] in ('stopped', 'paused_before_next', 'formal_complete'):
            for k in ('last_step', 'verified_ckpt'):
                if clean[k] is None:
                    clean[k] = 0
        result['lanes'][lane] = clean
    except Exception:
        pass
result['observed'] = time.time()
print(json.dumps(result, allow_nan=False))
'''


def sample(config):
    host = config['host']
    if not re.fullmatch(r'[a-zA-Z0-9_][a-zA-Z0-9_.-]*@[a-zA-Z0-9_.-]+', host):
        raise ValueError('invalid destination')
    settings = dict(source=config['source'], lanes=list(config['lanes']))
    code = 'settings = ' + repr(settings) + '\n' + READER
    args = ['/usr/bin/ssh', '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
            '-o', 'ConnectTimeout=10', '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no',
            '-i', str(Path(config['identity']).expanduser()), host, 'python3 -IB -']
    try:
        proc = subprocess.run(args, input=code, text=True, capture_output=True, timeout=25, check=True)
        result = json.loads(proc.stdout)
        if not isinstance(result, dict) or not isinstance(result.get('lanes'), dict):
            return None
        return result
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError, AttributeError):
        return None


def encode(value):
    return (json.dumps(value, allow_nan=False, sort_keys=True, separators=(',', ':')) + '\n').encode()


def atomic(path, data):
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix='.next-')
    try:
        with os.fdopen(fd, 'wb') as out:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, path)
        parent = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
    finally:
        Path(tmp).unlink(missing_ok=True)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def deliver(role, sid, digest):
    pw = (HOME/'.piweb'/f'{role}.pw').read_text().strip()
    auth = base64.b64encode(('pi:' + pw).encode()).decode()
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    base = f'http://127.0.0.1:{PORTS[role]}/api/agent/'

    def call(path, body=None):
        req = urllib.request.Request(base + path, data=encode(body) if body else None,
                                     headers={'Authorization': 'Basic ' + auth, 'Content-Type': 'application/json'})
        with opener.open(req, timeout=25) as response:
            return json.loads(response.read(1024 * 1024))

    running = call('running')
    if any(sid in running[k] for k in ('runningSessionIds', 'awaitingInputSessionIds', 'subagentsActiveSessionIds')):
        return False
    reply = call(sid, {'type': 'watchdog_wake', 'batchId': digest})
    result = reply.get('data')
    if reply.get('success') is True and isinstance(result, dict) and result.get('batchId') == digest:
        return result.get('status')
    return None


def tick(folder, config, observe=sample, post=deliver):
    if (folder/'PAUSED').exists():
        return 'paused'
    path = folder/'state.json'
    # Changing the watched job is an explicit new subscription, not a silent
    # reset of completion evidence, failed attempts or the in-flight batch.
    fingerprint = hashlib.sha256(encode(config)).hexdigest()
    state = json.loads(path.read_bytes()) if path.exists() else dict(
        config=fingerprint, memory={}, queue=[], ack=[], inflight=None)
    if state['config'] != fingerprint:
        raise ValueError('subscription changed')
    if state['memory'].get('complete') and not state['queue'] and not state['inflight']:
        return 'complete'
    snapshot = None if state['memory'].get('complete') else observe(config)
    now = time.time()
    events = evaluate(config, snapshot, state['memory'], now)
    state['last_poll'] = now
    if snapshot is not None:
        state['last_contact'] = now
    state['queue'].extend(events)
    if not state['inflight'] and state['queue']:
        state['inflight'] = {'events': state['queue'][:32], 'attempts': 0}
        del state['queue'][:32]
    # Persist event counters and pending delivery together, before any POST.
    atomic(path, encode(state))
    current = state['inflight']
    if not current:
        return 'quiet' if snapshot is not None else 'source-unavailable'
    ticket = {k: config[k] for k in ('session', 'role', 'workspace', 'source', 'run')}
    ticket.update(version=1, events=current['events'])
    data = encode(ticket)
    digest = hashlib.sha256(data).hexdigest()
    if current.get('batch', digest) != digest:
        raise ValueError('in-flight batch changed')
    pending = folder/'pending.json'
    current.update(batch=digest, attempts=current['attempts'] + 1, last_attempt=now)
    atomic(path, encode(state))
    atomic(pending, data)
    if (folder/'PAUSED').exists():
        return 'paused'
    # A sleeping or unavailable Pi Web, a long-running task, or an SSH
    # extension dialog must not leave an urgent alert invisible indefinitely.
    if current['attempts'] == 11 and 'recorded' not in current:
        notify('监控通知仍在等待会话接收，请检查 Pi Web 和远端连接')
    if ('recorded' in current and now - current['recorded'] >= 600 and not current.get('warned')):
        notify('监控通知已送达但尚未获得回复，请检查原会话和后续告警')
        current['warned'] = True
        atomic(path, encode(state))
    if any(e['kind'] in ('stopped', 'heartbeat_lost', 'audit_missing', 'source_lost') for e in events) and state['queue']:
        notify('新的监控告警正在等待上一批处理，请检查原会话')
    status = post(config['role'], config['session'], digest)
    if status == 'recorded':
        current.setdefault('recorded', time.time())
        atomic(path, encode(state))
        return 'recorded'
    if status not in ('answered', 'review'):
        return 'deferred'
    state['ack'].append(dict(current, outcome=status, settled=time.time()))
    state['inflight'] = None
    atomic(path, encode(state))
    pending.unlink(missing_ok=True)
    return status + ':' + ','.join(e['kind'] for e in current['events'])


def notify(message):
    try:
        subprocess.run(['/usr/bin/osascript', '-e',
                        'display notification "' + message + '" with title "Pi Web"'],
                       capture_output=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        print('desktop alert unavailable', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('role', choices=PORTS)
    parser.add_argument('session')
    parser.add_argument('--probe', action='store_true', help='sample and print counters only; never persist or wake')
    args = parser.parse_args()
    if not re.fullmatch(r'[a-f0-9-]{36}', args.session):
        raise ValueError('invalid session id')
    folder = HOME/'.piweb'/'watchdog'/args.role/args.session
    if folder.is_symlink() or folder.stat().st_uid != os.getuid() or folder.stat().st_mode & 0o077:
        raise PermissionError('private directory required')
    config = json.loads((folder/'config.json').read_text())
    if config['session'] != args.session or config['role'] != args.role:
        raise ValueError('subscription mismatch')
    if args.probe:
        snapshot = sample(config)
        if not snapshot:
            raise RuntimeError('probe unavailable')
        now = snapshot['observed']
        print('ages', {k: round(now - v['time']) for k, v in snapshot['lanes'].items()},
              'dashboard', round(now - snapshot['dashboard_time']),
              'events', [e['kind'] for e in evaluate(config, snapshot, {}, now)])
        return
    with (folder/'lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        outcome = tick(folder, config)
        if outcome.startswith('review:'):
            # A Stop, error or restart after persistence needs human review.
            # Never replay an agent's possibly committed tools to get an answer.
            notify('监控事件未获完整回复，请检查原会话')
        if outcome not in ('quiet', 'complete', 'paused'):
            print(time.strftime('%F %T'), outcome, flush=True)


if __name__ == '__main__':
    os.umask(0o077)
    try:
        main()
    except Exception as exc:
        # Never log authentication headers, paths, remote stderr or model content.
        print(time.strftime('%F %T'), 'poll failed:', type(exc).__name__, flush=True)
        raise SystemExit(1)
