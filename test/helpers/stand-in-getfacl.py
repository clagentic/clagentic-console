#!/usr/bin/python3 -I
# Stands in for getfacl where the host has none: prints the access entries of
# each path as `getfacl --numeric --omit-header` does.
import os
import struct
import sys

USER_OBJ, USER, GROUP_OBJ, GROUP, MASK, OTHER = 1, 2, 4, 8, 16, 32
KINDS = {USER_OBJ: 'user', USER: 'user', GROUP_OBJ: 'group', GROUP: 'group', MASK: 'mask', OTHER: 'other'}


def read(path, key):
    try:
        raw = os.getxattr(path, key)
    except OSError:
        return None
    return [struct.unpack_from('<HHI', raw, at) for at in range(4, len(raw), 8)]


def text(perms):
    return ('r' if perms & 4 else '-') + ('w' if perms & 2 else '-') + ('x' if perms & 1 else '-')


def show(entries, prefix):
    mask = next((p for t, p, i in entries if t == MASK), 7)
    for tag, perms, who in entries:
        line = '%s%s:%s:%s' % (prefix, KINDS[tag], who if tag in (USER, GROUP) else '', text(perms))
        if tag in (USER, GROUP, GROUP_OBJ) and perms & mask != perms:
            line += '\t\t\t#effective:' + text(perms & mask)
        print(line)


for path in (a for a in sys.argv[1:] if not a.startswith('-')):
    mode = os.stat(path).st_mode
    show(read(path, 'system.posix_acl_access')
         or [(USER_OBJ, mode >> 6 & 7, 0), (GROUP_OBJ, mode >> 3 & 7, 0), (OTHER, mode & 7, 0)], '')
    show(read(path, 'system.posix_acl_default') or [], 'default:')
    print()
