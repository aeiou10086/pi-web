#!/usr/bin/env python3
"""Publish only the tree of a healthy pi-web build. Never push worktree history."""
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import tempfile

HOME = Path(os.environ.get('PIWEB_HOME', Path.home() / '.piweb'))
QUEUE = HOME / 'github.git'
STAMP = '.next/PIWEB_RELEASE'
MAIN = 'refs/heads/main'
TIP = 'refs/heads/releases'
SENT = 'refs/heads/published'


def require(ok, message):
    if not ok:
        raise ValueError(message)


def git(cwd, *args, data=None, binary=False):
    # No inherited index/worktree overrides or interactive auth prompts. Do not
    # copy URL/credential helper diagnostics into the controller's logs.
    env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
    env.update(GIT_TERMINAL_PROMPT='0', GCM_INTERACTIVE='never')
    result = subprocess.run(['git', '-C', str(cwd), *args], input=data, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, env=env, timeout=60)
    if result.returncode:
        raise RuntimeError(f'git {args[0]} failed ({result.returncode})')
    return result.stdout if binary else result.stdout.decode().strip()


def oid(value):
    require(re.fullmatch('[a-f0-9]{40}', value), 'invalid Git object id')
    return value


def binding(source):
    return str(Path(git(source, 'rev-parse', '--path-format=absolute', '--git-common-dir')).resolve())


def fork(source, repo):
    require(re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', repo), 'expected OWNER/REPO')
    url = git(source, 'remote', 'get-url', '--push', '--all', 'fork')
    require(url.removesuffix('.git') == 'https://github.com/' + repo, 'fork is not the approved GitHub repository')
    return url


def setup(source, repo, base):
    """One-time opt-in. Start at a human-verified public tip, not local HEAD."""
    url = fork(source, repo)
    oid(base)
    require(not QUEUE.exists(), 'already configured')
    with tempfile.TemporaryDirectory(dir=HOME) as work:
        bare = Path(work) / 'mirror.git'
        git(work, 'init', '--bare', str(bare))
        git(bare, 'remote', 'add', 'fork', url)
        git(bare, 'fetch', '--depth=1', '--no-tags', 'fork', MAIN)
        require(git(bare, 'rev-parse', 'FETCH_HEAD') == base, 'GitHub main changed; inspect it first')
        git(bare, 'config', 'piweb.source', binding(source))
        git(bare, 'config', 'piweb.repository', repo)
        for key in ('user.name', 'user.email'):
            git(bare, 'config', key, git(source, 'config', '--get', key))
        for ref in (TIP, SENT):
            git(bare, 'update-ref', ref, base)
        bare.rename(QUEUE)


def revision(source):
    require(binding(source) == git(QUEUE, 'config', '--get', 'piweb.source'), 'wrong repository')
    require(Path(git(source, 'rev-parse', '--show-toplevel')).resolve() == source.resolve(), 'wrong worktree')
    require(not git(source, 'status', '--porcelain', '--untracked-files=all'),
            'staging has uncommitted changes; review and commit before building')
    return oid(git(source, 'rev-parse', 'HEAD'))


def build_id(source):
    return (source / '.next/BUILD_ID').read_text().strip()


def stamp(source, commit):
    require(revision(source) == commit, 'commit changed during build')
    (source / STAMP).write_text(commit + '\n' + build_id(source) + '\n')


def check(source):
    commit = revision(source)
    marker = source / STAMP
    require(marker.is_file() and marker.read_text().splitlines() == [commit, build_id(source)],
            'stale staging build; run staging build again')
    return commit


def queue(source, commit):
    # Copy only blobs and trees reachable from this root. No commit objects,
    # local branch names, WIP messages, or deleted files from private history.
    require(binding(source) == git(QUEUE, 'config', '--get', 'piweb.source'), 'wrong repository')
    tree = oid(git(source, 'rev-parse', oid(commit) + '^{tree}'))
    parent = oid(git(QUEUE, 'rev-parse', TIP))
    if git(QUEUE, 'rev-parse', TIP + '^{tree}') == tree:
        return
    pack = git(source, 'pack-objects', '--stdout', '--revs', data=(tree + '\n').encode(), binary=True)
    git(QUEUE, 'index-pack', '--stdin', data=pack)
    release = oid(git(QUEUE, 'commit-tree', tree, '-p', parent, '-m', 'release: pi-web ' + commit[:12]))
    git(QUEUE, 'update-ref', TIP, release, parent)
    print(f'queued source={commit} release={release} tree={tree}', flush=True)


def remember(source, commit):
    # A packing failure must not lose a release. No server content or credentials.
    with tempfile.NamedTemporaryFile(dir=QUEUE, mode='w', delete=False) as f:
        json.dump([str(source.resolve()), oid(commit)], f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, QUEUE / f'pending-{time.time_ns()}.json')


def remote_head():
    # Resolve the same push URL we will use, not upstream origin or a fetch-only URL.
    fork(QUEUE, git(QUEUE, 'config', '--get', 'piweb.repository'))
    url = git(QUEUE, 'remote', 'get-url', '--push', 'fork')
    require(git(QUEUE, 'remote', 'get-url', '--all', 'fork') == url, 'remote URL mismatch')
    line = git(QUEUE, 'ls-remote', '--exit-code', 'fork', MAIN)
    require(line.endswith('\t' + MAIN), 'GitHub main unavailable')
    return oid(line.split('\t')[0])


def publish():
    tip, sent = [oid(git(QUEUE, 'rev-parse', ref)) for ref in (TIP, SENT)]
    for delay in (0, 3, 12):
        time.sleep(delay)
        try:
            remote = remote_head()
            if remote != tip:
                # Recover an ambiguous prior push, but never rewrite a remote
                # change, recreate a deleted branch or merge unreviewed code.
                git(QUEUE, 'merge-base', '--is-ancestor', sent, remote)
                git(QUEUE, 'merge-base', '--is-ancestor', remote, tip)
                git(QUEUE, 'push', '--no-force', '--no-follow-tags', '--recurse-submodules=no',
                    'fork', tip + ':' + MAIN)
                require(remote_head() == tip, 'unexpected GitHub main after push')
            git(QUEUE, 'update-ref', SENT, tip, sent)
            print('verified GitHub main=' + tip, flush=True)
            return
        except (RuntimeError, subprocess.TimeoutExpired):
            if delay == 12:
                raise


def run(args):
    os.umask(0o077)
    action, *params = args
    if action == 'setup':
        return setup(Path(params[0]), *params[1:])
    require(QUEUE.is_dir(), 'github sync not configured')
    if action in ('revision', 'check', 'stamp'):
        source = Path(params[0])
        if action == 'stamp':
            return stamp(source, params[1])
        print(check(source) if action == 'check' else revision(source))
        return
    if action == 'status':
        tip, sent = [git(QUEUE, 'rev-parse', ref) for ref in (TIP, SENT)]
        print('GitHub:', git(QUEUE, 'config', '--get', 'piweb.repository'),
              'main', 'synced' if sent == tip and not any(QUEUE.glob('pending-*.json')) else 'PENDING',
              'last_verified=' + sent, 'queued=' + tip)
        return
    require(action in ('release', 'retry'), 'unknown command')
    if action == 'release':
        remember(Path(params[0]), params[1])
    with (QUEUE / 'publish.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        for record in sorted(QUEUE.glob('pending-*.json')):
            path, commit = json.loads(record.read_text())
            queue(Path(path), commit)
            record.unlink()
        publish()


if __name__ == '__main__':
    try:
        run(sys.argv[1:])
    except Exception as error:
        print('github-sync:', error if isinstance(error, (ValueError, RuntimeError)) else type(error).__name__, file=sys.stderr)
        sys.exit(1)
