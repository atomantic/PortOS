"""Bounded Darwin process descriptor counts from libproc, never open-file details."""
import ctypes
import json
import re
import struct
import time

MAX_PROCESSES = 4096
MAX_ROWS = 10
BUDGET_SECONDS = 1.1
PROC_PIDLISTFDS = 1
PROC_PIDTBSDINFO = 3
FD_INFO_SIZE = 8  # struct proc_fdinfo: fd number and type only
MAX_FD_BYTES = 100_000 * FD_INFO_SIZE
# SDK sys/proc_info.h: 12 uint32, comm[16], name[32], nfiles and five
# more uint32 slots, then two uint64 birth-time fields. pbi_nfiles is
# allocated table capacity, not the number actually open.
BSD_INFO = struct.Struct("=12I16s32s6I2Q")


def census(libproc=None, clock=time.monotonic):
    """Return the top observed process counts, with explicit incomplete coverage."""
    if libproc is None:
        libproc = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
        libproc.proc_listallpids.argtypes = [ctypes.c_void_p, ctypes.c_int]
        libproc.proc_listallpids.restype = ctypes.c_int
        libproc.proc_pidinfo.argtypes = [
            ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int
        ]
        libproc.proc_pidinfo.restype = ctypes.c_int
    deadline = clock() + BUDGET_SECONDS
    pids = (ctypes.c_int * MAX_PROCESSES)()
    total = libproc.proc_listallpids(pids, ctypes.sizeof(pids))
    if total <= 0:
        raise RuntimeError("process inventory unavailable")
    partial = total >= MAX_PROCESSES
    scanned, skipped = 0, 0
    rows = []
    info = ctypes.create_string_buffer(BSD_INFO.size)
    for pid in pids[:min(total, MAX_PROCESSES)]:
        if clock() >= deadline:
            partial = True
            break
        if pid <= 0:
            continue
        # Read only the fixed-size short process metadata, never arguments.
        if libproc.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, info, BSD_INFO.size) != BSD_INFO.size:
            skipped += 1
            partial = True
            continue
        values = BSD_INFO.unpack(info.raw)
        if values[3] != pid:
            skipped += 1
            partial = True
            continue
        name = values[12].split(b"\0", 1)[0].decode("utf-8", "replace")
        label = re.sub(r"[^a-zA-Z0-9 ._+-]", "?", name).strip()[:32] or "Unknown"
        # PROC_PIDLISTFDS returns fixed-size number/type records only. The
        # size-query and pbi_nfiles report capacity, not actual open count.
        # Count returned records without inspecting or retaining a single fd.
        size = libproc.proc_pidinfo(pid, PROC_PIDLISTFDS, 0, None, 0)
        if size <= 0 or size % FD_INFO_SIZE or size + FD_INFO_SIZE > MAX_FD_BYTES:
            skipped += 1
            partial = True
            continue
        fd_list = ctypes.create_string_buffer(size + FD_INFO_SIZE)
        ctypes.set_errno(0)
        result = libproc.proc_pidinfo(pid, PROC_PIDLISTFDS, 0, fd_list, len(fd_list))
        if result < 0 or (result == 0 and ctypes.get_errno()) or result % FD_INFO_SIZE or result >= len(fd_list):
            skipped += 1
            partial = True
            continue
        scanned += 1
        rows.append({"pid": pid, "name": label, "count": result // FD_INFO_SIZE})
        rows.sort(key=lambda row: (-row["count"], row["pid"]))
        del rows[MAX_ROWS:]
    return {"rows": rows, "scanned": scanned, "skipped": skipped, "partial": partial}


if __name__ == "__main__":
    try:
        print(json.dumps(census(), separators=(",", ":")))
    except (OSError, RuntimeError, ValueError):
        raise SystemExit(1)
