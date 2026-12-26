#!/usr/bin/python3 -I
# Stands in for setfacl where the host has none: sets the kernel's own access
# entries, as whoever runs it, so the kernel refuses what it would refuse.
# Knows -R, -d, -m, -n and -x, with names taken from names.json beside it.
import json
import os
import struct
import sys

USER_OBJ, USER, GROUP_OBJ, GROUP, MASK, OTHER = 1, 2, 4, 8, 16, 32
ACCESS, DEFAULT = 'system.posix_acl_access', 'system.posix_acl_default'
NONE = 0xffffffff
NAMES = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'names.json')))
TAGS = {'u': USER, 'user': USER, 'g': GROUP, 'group': GROUP, 'm': MASK, 'mask': MASK}


def read(path, key):
    try:
        raw = os.getxattr(path, key)
    except OSError:
        return None
    return {(t, i): p for t, p, i in (struct.unpack_from('<HHI', raw, at) for at in range(4, len(raw), 8))}


def from_mode(path):
    mode = os.lstat(path).st_mode
    return {(USER_OBJ, NONE): mode >> 6 & 7, (GROUP_OBJ, NONE): mode >> 3 & 7, (OTHER, NONE): mode & 7}


def write(path, key, acl):
    raw = struct.pack('<I', 2) + b''.join(struct.pack('<HHI', t, p, i) for (t, i), p in sorted(acl.items()))
    os.setxattr(path, key, raw)


def bits(text, path):
    execute = os.path.isdir(path) or os.lstat(path).st_mode & 0o111
    return (4 if 'r' in text else 0) | (2 if 'w' in text else 0) | (1 if 'x' in text or ('X' in text and execute) else 0)


def change(path, key, entries, remove, keep_mask):
    acl = read(path, key)
    if acl is None:
        if remove and key == DEFAULT:
            return
        acl = read(path, ACCESS) or from_mode(path)
        if key == DEFAULT:
            acl = {k: v for k, v in acl.items() if k[0] in (USER_OBJ, GROUP_OBJ, OTHER)}
    given_mask = False
    for tag, name, perms in entries:
        at = (tag, NONE if tag == MASK else NAMES[name])
        if remove:
            acl.pop(at, None)
        else:
            acl[at] = bits(perms, path)
            given_mask = given_mask or tag == MASK
    if not keep_mask and ((MASK, NONE) in acl or any(t in (USER, GROUP) for t, i in acl)):
        if not given_mask:
            mask = 0
            for (t, i), p in acl.items():
                if t in (USER, GROUP, GROUP_OBJ):
                    mask |= p
            acl[(MASK, NONE)] = mask
    write(path, key, acl)


def main(argv):
    recursive = default = keep_mask = False
    spec, remove, path = None, False, None
    args = iter(argv)
    for arg in args:
        if arg == '-R':
            recursive = True
        elif arg == '-d':
            default = True
        elif arg == '-n':
            keep_mask = True
        elif arg in ('-m', '-x'):
            remove, spec = arg == '-x', next(args)
        elif arg != '--':
            path = arg
    access, inherited = [], []
    for item in spec.split(','):
        parts = item.split(':')
        into = inherited if default or parts[0] in ('d', 'default') else access
        if parts[0] in ('d', 'default'):
            parts = parts[1:]
        into.append((TAGS[parts[0]], parts[1], parts[2] if len(parts) > 2 else ''))

    failed = [False]

    def say(where, error):
        sys.stderr.write('setfacl: %s: %s\n' % (where, error.strerror))
        failed[0] = True

    def one(where):
        if os.path.islink(where):
            return
        try:
            if access:
                change(where, ACCESS, access, remove, keep_mask)
            if inherited and os.path.isdir(where):
                change(where, DEFAULT, inherited, remove, keep_mask)
        except OSError as error:
            say(where, error)

    def walk(where):
        one(where)
        if not recursive or os.path.islink(where) or not os.path.isdir(where):
            return
        try:
            names = sorted(os.listdir(where))
        except OSError as error:
            say(where, error)
            return
        for name in names:
            walk(os.path.join(where, name))

    walk(path)
    return 1 if failed[0] else 0


sys.exit(main(sys.argv[1:]))
