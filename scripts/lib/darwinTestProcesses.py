"""Structured, same-user process metadata; stdout is a private pipe, never a log."""
import ctypes
import errno
import json
import os
import struct
import sys


PROC_PIDTBSDINFO = 3
PROC_PIDT_SHORTBSDINFO = 13
BSDINFO_LAYOUT = struct.Struct('=12I16s32s6I2Q')
SHORT_BSDINFO_LAYOUT = struct.Struct('=4I16s8I')
OWNERSHIP_ENV_KEYS = frozenset((b'PORTOS_TEST_TEMP_ROOT', b'TMPDIR', b'VITEST', b'NODE_ENV'))
INITIAL_PROCARGS_BUF_SIZE = 65536
MAX_PROCARGS_BUF_SIZE = 4 * 1024 * 1024
_UNSET = object()


def _is_positive_pid(value):
    return isinstance(value, int) and not isinstance(value, bool) and value > 1


def _parse_scope(requested):
    caller_pid = requested.get('callerPid')
    if not _is_positive_pid(caller_pid):
        raise ValueError('invalid callerPid')
    owner_pid = requested.get('ownerPid')
    if owner_pid is not None and not _is_positive_pid(owner_pid):
        raise ValueError('invalid ownerPid')
    min_start_sec = requested.get('minStartSec')
    if min_start_sec is not None and (
        not isinstance(min_start_sec, int) or isinstance(min_start_sec, bool) or min_start_sec < 0
    ):
        raise ValueError('invalid minStartSec')
    raw_needles = requested.get('matchSubstrings')
    if raw_needles is None:
        needles = ()
    elif isinstance(raw_needles, list) and all(isinstance(item, str) and item for item in raw_needles):
        needles = tuple(item.encode('utf-8') for item in raw_needles)
    else:
        raise ValueError('invalid matchSubstrings')
    return caller_pid, owner_pid, min_start_sec, needles


def _parse_procargs(data):
    argc = struct.unpack_from('i', data)[0]
    if not 0 < argc < 65536:
        raise ValueError('invalid argument count')
    pos = data.index(b'\0', 4) + 1
    while data[pos] == 0:
        pos += 1
    args = []
    for _ in range(argc):
        end = data.index(b'\0', pos)
        args.append(data[pos:end].decode('utf-8', errors='strict'))
        pos = end + 1
    env = {}
    for entry in data[pos:].split(b'\0'):
        if not entry:
            continue
        eq = entry.find(b'=')
        if eq > 0:
            key = entry[:eq]
            if key in OWNERSHIP_ENV_KEYS:
                name = key.decode()
                if name in env:
                    raise ValueError('duplicate ownership field')
                env[name] = entry[eq + 1:].decode('utf-8', errors='strict')
    return args, env


def _list_all_pids(libproc):
    size = libproc.proc_listpids(1, 0, None, 0)
    if size <= 0 or size > 16 * 1024 * 1024:
        raise ValueError('process inventory unavailable')
    pids = (ctypes.c_int * (size // 4 + 256))()
    count = libproc.proc_listpids(1, 0, pids, ctypes.sizeof(pids))
    if count <= 0 or count >= ctypes.sizeof(pids):
        raise ValueError('incomplete process inventory')
    return list(pids[:count // 4])


def snapshot(
    requested=_UNSET,
    *,
    libc=None,
    libproc=None,
    get_errno=ctypes.get_errno,
    set_errno=ctypes.set_errno,
    getuid=os.getuid,
    getpid=os.getpid,
    kill=os.kill,
):
    if libc is None:
        libc = ctypes.CDLL(None, use_errno=True)
    if libproc is None:
        libproc = ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)
    uid = getuid()
    self_pid = getpid()
    bsd_buf = ctypes.create_string_buffer(BSDINFO_LAYOUT.size)
    short_buf = ctypes.create_string_buffer(SHORT_BSDINFO_LAYOUT.size)
    mib = (ctypes.c_int * 3)(1, 49, 0)  # CTL_KERN / KERN_PROCARGS2
    arg_length = ctypes.c_size_t()
    arg_buf_size = INITIAL_PROCARGS_BUF_SIZE
    arg_buf = ctypes.create_string_buffer(arg_buf_size)

    def identity_detail(pid):
        # arg=1 includes zombies. A signalled child stays one until its parent
        # reaps it, and only its birth identity proves that the signal landed.
        set_errno(0)
        rc = libproc.proc_pidinfo(pid, PROC_PIDTBSDINFO, ctypes.c_uint64(1), bsd_buf, BSDINFO_LAYOUT.size)
        if rc != BSDINFO_LAYOUT.size:
            if rc <= 0 and get_errno() == errno.EPERM:
                # Setuid processes (e.g. /usr/bin/login with ruid=user, euid=0)
                # deny PROC_PIDTBSDINFO with EPERM even though os.kill(pid, 0)
                # succeeds. PROC_PIDT_SHORTBSDINFO exposes pbsi_uid so foreign-euid
                # rows are excluded without relaxing fail-closed handling for
                # unreadable same-euid processes.
                short_rc = libproc.proc_pidinfo(
                    pid, PROC_PIDT_SHORTBSDINFO, ctypes.c_uint64(1), short_buf, SHORT_BSDINFO_LAYOUT.size
                )
                if short_rc == SHORT_BSDINFO_LAYOUT.size:
                    short_values = SHORT_BSDINFO_LAYOUT.unpack(short_buf.raw)
                    if short_values[0] == pid and short_values[6] != uid:
                        return False
            return None
        values = BSDINFO_LAYOUT.unpack(bsd_buf.raw)
        if values[3] != pid:
            return None
        if values[5] != uid:
            return False
        record = {'pid': pid, 'ppid': values[4], 'start': f'{values[-2]}:{values[-1]}', 'terminal': values[1] == 5}
        return record, values[15], values[-2]

    def identity(pid):
        detail = identity_detail(pid)
        return detail[0] if isinstance(detail, tuple) else detail

    def read_procargs(pid):
        nonlocal arg_buf_size, arg_buf
        mib[2] = pid
        arg_length.value = arg_buf_size
        set_errno(0)
        if libc.sysctl(mib, 3, arg_buf, ctypes.byref(arg_length), None, 0) != 0:
            if get_errno() != errno.ENOMEM:
                raise ValueError('arguments unavailable')
            if libc.sysctl(mib, 3, None, ctypes.byref(arg_length), None, 0) != 0:
                raise ValueError('arguments unavailable')
            if arg_length.value < 4 or arg_length.value > MAX_PROCARGS_BUF_SIZE:
                raise ValueError('invalid argument length')
            arg_buf_size = min(MAX_PROCARGS_BUF_SIZE, max(arg_length.value, arg_buf_size * 2))
            arg_buf = ctypes.create_string_buffer(arg_buf_size)
            arg_length.value = arg_buf_size
            if libc.sysctl(mib, 3, arg_buf, ctypes.byref(arg_length), None, 0) != 0:
                raise ValueError('arguments unavailable')
        if arg_length.value < 4 or arg_length.value > MAX_PROCARGS_BUF_SIZE:
            raise ValueError('invalid argument length')
        return ctypes.string_at(arg_buf, arg_length.value)

    if requested is _UNSET:
        requested = json.load(sys.stdin)

    if isinstance(requested, dict):
        caller_pid, owner_pid, min_start_sec, needles = _parse_scope(requested)
        same_uid = {}
        pgids = {}
        start_secs = {}
        incomplete = []
        seen_incomplete = set()
        for pid in _list_all_pids(libproc):
            if not _is_positive_pid(pid) or (pid == self_pid and pid != caller_pid):
                continue
            detail = identity_detail(pid)
            if detail is False:
                continue
            if detail is None:
                if pid in seen_incomplete:
                    continue
                try:
                    kill(pid, 0)
                except OSError as error:
                    if error.errno in (errno.ESRCH, errno.EPERM):
                        continue
                seen_incomplete.add(pid)
                incomplete.append({'pid': pid, 'ownershipComplete': False})
                continue
            record, pgid, start_sec = detail
            same_uid[pid] = record
            pgids[pid] = pgid
            start_secs[pid] = start_sec

        ancestors = set()
        ancestor_order = []
        for start_pid in (caller_pid, owner_pid):
            cur = start_pid
            while cur and cur > 1 and cur not in ancestors and cur in same_uid:
                ancestors.add(cur)
                ancestor_order.append(cur)
                cur = same_uid[cur]['ppid']

        children = {}
        for pid, rec in same_uid.items():
            children.setdefault(rec['ppid'], []).append(pid)
        descendants = set()
        stack = [p for p in (caller_pid, owner_pid) if p and p in same_uid]
        while stack:
            cur = stack.pop()
            for child in children.get(cur, ()):
                if child not in descendants and child not in ancestors:
                    descendants.add(child)
                    stack.append(child)

        tracked = set(descendants)
        if caller_pid in same_uid:
            tracked.add(caller_pid)
        if owner_pid and owner_pid in same_uid:
            tracked.add(owner_pid)
        owner_pgids = {pgids[p] for p in tracked if pgids.get(p, 0) > 1}

        candidates = [
            pid for pid, rec in same_uid.items()
            if pid not in ancestors and not rec['terminal'] and (
                pid in descendants
                or pgids[pid] in owner_pgids
                or min_start_sec is None
                or start_secs[pid] >= min_start_sec
            )
        ]

        metadata_reads = 0
        # Always verify KERN_PROCARGS2 works on this host even when no candidate
        # exists, so a broken sysctl still fails closed.
        if caller_pid in same_uid and not same_uid[caller_pid]['terminal']:
            try:
                _parse_procargs(read_procargs(caller_pid))
                metadata_reads += 1
            except (ValueError, IndexError, UnicodeError):
                pass

        matched = []
        for pid in candidates:
            before = same_uid[pid]
            record = dict(before)
            include = True
            try:
                data = read_procargs(pid)
                if needles and not any(needle in data for needle in needles):
                    argc = struct.unpack_from('i', data)[0]
                    if not 0 < argc < 65536:
                        raise ValueError('invalid argument count')
                    metadata_reads += 1
                    include = False
                else:
                    args, env = _parse_procargs(data)
                    record.update(args=args, env=env)
                    metadata_reads += 1
            except (ValueError, IndexError, UnicodeError):
                pass
            if include and identity(pid) == before:
                matched.append(record)

        if metadata_reads == 0:
            raise ValueError('structured metadata unavailable')
        return [dict(same_uid[pid]) for pid in ancestor_order] + matched + incomplete

    inventory = requested is None
    if inventory:
        requested = _list_all_pids(libproc)
    elif not isinstance(requested, list):
        raise ValueError('invalid process request')

    result = []
    metadata_reads = 0
    for pid in requested:
        if not _is_positive_pid(pid) or (inventory and pid == self_pid):
            continue
        before = identity(pid)
        if before is False:
            continue
        if before is None:
            try:
                kill(pid, 0)
            except OSError as error:
                if error.errno in (errno.ESRCH, errno.EPERM):
                    continue
            result.append({'pid': pid, 'ownershipComplete': False})
            continue
        # Keep ancestry even when arguments are unavailable. Missing ownership
        # evidence must never become permission to signal a process.
        record = dict(before)
        try:
            args, env = _parse_procargs(read_procargs(pid))
            record.update(args=args, env=env)
            metadata_reads += 1
        except (ValueError, IndexError, UnicodeError):
            pass
        if identity(pid) == before:
            result.append(record)
    # An inventory without any ownership metadata must not pass for one that
    # found no owned process. Zombies carry none, so targeted reads are exempt.
    if inventory and metadata_reads == 0:
        raise ValueError('structured metadata unavailable')
    return result


if __name__ == '__main__':
    try:
        print(json.dumps(snapshot()))
    except Exception:
        # No argv, environment, or OS error payload may escape through diagnostics.
        sys.exit(1)
